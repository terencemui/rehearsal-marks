-- pgTAP tests for the per-owner project cap (T145).
--
-- Runs as real Postgres roles, creates its own synthetic users and rows, and
-- rolls everything back at the end of the file.

begin;

select plan(9);

insert into auth.users (
  id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at
)
select id::uuid, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
       email, now(), now(), now()
from (values
  ('10000000-0000-4000-8000-000000000201', 'cap-full@example.com'),
  ('10000000-0000-4000-8000-000000000202', 'cap-other@example.com')
) as u(id, email);

create function pg_temp.act_as(p_id text) returns void language sql as $$
  select set_config(
    'request.jwt.claims',
    json_build_object('sub', p_id, 'role', 'authenticated', 'aud', 'authenticated')::text,
    true
  );
$$;

-- 198 existing projects in mixed visibilities and statuses.
insert into public.projects (
  owner_id, name, recording_title, video_id, duration, markers, movements,
  visibility, publication_status
)
select '10000000-0000-4000-8000-000000000201', 'Project ' || n, 'Recording', 'cap00000001', 60,
       '[]', '[]',
       case when n % 2 = 0 then 'public' else 'private' end,
       case when n % 4 = 0 then 'rejected' else 'pending' end
from generate_series(1, 198) as n;

select pg_temp.act_as('10000000-0000-4000-8000-000000000201');
set local role authenticated;

prepare create_one as
  insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
  values ('One more', 'Recording', 'cap00000001', 60, '[]', '[]', 'private');
prepare create_public as
  insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
  values ('One more', 'Recording', 'cap00000001', 60, '[]', '[]', 'public');
prepare create_three as
  insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
  select 'Bulk ' || n, 'Recording', 'cap00000001', 60, '[]', '[]', 'private'
  from generate_series(1, 3) as n;

select throws_ok(
  'create_three', 'P0001', 'PROJECT_LIMIT: An account can hold at most 200 projects.',
  'a bulk insert cannot cross the cap in one statement'
);
select lives_ok('create_one', 'the 199th project is created');
select lives_ok('create_public', 'the 200th project is created');
select throws_ok(
  'create_one', 'P0001', 'PROJECT_LIMIT: An account can hold at most 200 projects.',
  'the 201st private project is refused'
);
select throws_ok(
  'create_public', 'P0001', 'PROJECT_LIMIT: An account can hold at most 200 projects.',
  'the 201st public project is refused'
);
select lives_ok(
  $$update public.projects set name = 'Renamed' where name = 'Project 1'$$,
  'an account at the cap can still edit'
);

delete from public.projects where name = 'Project 2';
select lives_ok('create_one', 'deleting a project makes room for another');

select pg_temp.act_as('10000000-0000-4000-8000-000000000202');
select lives_ok('create_one', 'another account at zero is unaffected');

reset role;
select lives_ok(
  $$insert into public.projects (
      owner_id, name, recording_title, video_id, duration, markers, movements,
      visibility, publication_status
    ) values (
      '10000000-0000-4000-8000-000000000201', 'Maintainer', 'Recording', 'cap00000001', 60,
      '[]', '[]', 'private', 'pending'
    )$$,
  'a maintainer insert is exempt'
);

select * from finish();
rollback;
