-- pgTAP access tests for public.projects, public.banned_users, and RPCs.
--
-- Runs as real Postgres roles with PostgREST-style `request.jwt.claims`,
-- creates its own synthetic users and rows (no dependency on supabase/seed.sql),
-- and rolls everything back at the end of the file.
--
-- Area numbers match issue #300 (T140). Whether a `naming` change returns a
-- published project to review is intentionally omitted pending maintainer
-- decision.

begin;

select plan(177);

-- ---------------------------------------------------------------------------
-- Fixtures (created as postgres, bypassing RLS and write triggers)
-- ---------------------------------------------------------------------------

insert into auth.users (
  id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at
)
values
  ('10000000-0000-4000-8000-000000000001', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'alice@example.com',   now(), now(), now()),
  ('10000000-0000-4000-8000-000000000002', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'bob@example.com',     now(), now(), now()),
  ('10000000-0000-4000-8000-000000000003', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'trusted@example.com', now(), now(), now()),
  ('10000000-0000-4000-8000-000000000004', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'almost@example.com',  now(), now(), now()),
  ('10000000-0000-4000-8000-000000000005', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'banned@example.com',  now(), now(), now()),
  ('10000000-0000-4000-8000-000000000006', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'doomed@example.com',  now(), now(), now());

insert into public.banned_users (id)
values ('10000000-0000-4000-8000-000000000005');

insert into public.projects (
  id, owner_id, name, recording_title, video_id, duration,
  markers, movements, visibility, publication_status, updated_at
)
values
  -- Alice (untrusted: keep at most 1 published public project)
  ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'Alice published',   'Recording A', 'vid00000001', 100, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000001', 'Alice pending',     'Recording A', 'vid00000002', 100, '[]'::jsonb, '[]'::jsonb, 'public',  'pending',   now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000001', 'Alice rejected',    'Recording A', 'vid00000003', 100, '[]'::jsonb, '[]'::jsonb, 'public',  'rejected',  now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000004', '10000000-0000-4000-8000-000000000001', 'Alice private pub', 'Recording A', 'vid00000004', 100, '[]'::jsonb, '[]'::jsonb, 'private', 'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000005', '10000000-0000-4000-8000-000000000001', 'Alice deletable',   'Recording A', 'vid00000005', 100, '[]'::jsonb, '[]'::jsonb, 'private', 'pending',   now() - interval '1 hour'),

  -- Bob (untrusted)
  ('20000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000002', 'Bob published',     'Recording B', 'vid00000011', 200, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000012', '10000000-0000-4000-8000-000000000002', 'Bob pending',       'Recording B', 'vid00000012', 200, '[]'::jsonb, '[]'::jsonb, 'public',  'pending',   now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000013', '10000000-0000-4000-8000-000000000002', 'Bob rejected',      'Recording B', 'vid00000013', 200, '[]'::jsonb, '[]'::jsonb, 'public',  'rejected',  now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000014', '10000000-0000-4000-8000-000000000002', 'Bob private',       'Recording B', 'vid00000014', 200, '[]'::jsonb, '[]'::jsonb, 'private', 'pending',   now() - interval '1 hour'),

  -- Trusted user (3 published public projects)
  ('20000000-0000-4000-8000-000000000021', '10000000-0000-4000-8000-000000000003', 'Trusted 1',         'Recording T', 'vid00000021', 300, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000022', '10000000-0000-4000-8000-000000000003', 'Trusted 2',         'Recording T', 'vid00000022', 300, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000023', '10000000-0000-4000-8000-000000000003', 'Trusted 3',         'Recording T', 'vid00000023', 300, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),

  -- Almost trusted user (2 published public projects — below threshold of 3)
  ('20000000-0000-4000-8000-000000000031', '10000000-0000-4000-8000-000000000004', 'Almost 1',          'Recording M', 'vid00000031', 150, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000032', '10000000-0000-4000-8000-000000000004', 'Almost 2',          'Recording M', 'vid00000032', 150, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),

  -- Banned user
  ('20000000-0000-4000-8000-000000000041', '10000000-0000-4000-8000-000000000005', 'Banned published',  'Recording X', 'vid00000041', 120, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000042', '10000000-0000-4000-8000-000000000005', 'Banned private',    'Recording X', 'vid00000042', 120, '[]'::jsonb, '[]'::jsonb, 'private', 'pending',   now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000043', '10000000-0000-4000-8000-000000000005', 'Banned to private', 'Recording X', 'vid00000043', 120, '[]'::jsonb, '[]'::jsonb, 'public',  'pending',   now() - interval '1 hour'),

  -- Doomed user (for delete_my_account)
  ('20000000-0000-4000-8000-000000000051', '10000000-0000-4000-8000-000000000006', 'Doomed public',     'Recording D', 'vid00000051', 180, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000052', '10000000-0000-4000-8000-000000000006', 'Doomed private',    'Recording D', 'vid00000052', 180, '[]'::jsonb, '[]'::jsonb, 'private', 'pending',   now() - interval '1 hour'),

  -- Dedicated row for moderation transitions (area 7)
  ('20000000-0000-4000-8000-000000000061', '10000000-0000-4000-8000-000000000002', 'Moderate target',   'Recording Q', 'vid00000061', 210, '[]'::jsonb, '[]'::jsonb, 'public',  'pending',   now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000062', '10000000-0000-4000-8000-000000000002', 'Moderate private',  'Recording Q', 'vid00000062', 210, '[]'::jsonb, '[]'::jsonb, 'private', 'pending',   now() - interval '1 hour'),

  -- Dedicated rows for unpublish hold and versioned publish (area 10)
  ('20000000-0000-4000-8000-000000000081', '10000000-0000-4000-8000-000000000001', 'Alice hold target',   'Recording H', 'vid00000081', 180, '[]'::jsonb, '[]'::jsonb, 'public', 'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000082', '10000000-0000-4000-8000-000000000003', 'Trusted hold target', 'Recording H', 'vid00000082', 180, '[]'::jsonb, '[]'::jsonb, 'public', 'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000083', '10000000-0000-4000-8000-000000000001', 'Version target',      'Recording V', 'vid00000083', 180, '[]'::jsonb, '[]'::jsonb, 'public', 'pending',   '2026-12-01 12:00:00.123456+00'::timestamptz),
  ('20000000-0000-4000-8000-000000000084', '10000000-0000-4000-8000-000000000003', 'Trusted rejected',    'Recording T', 'vid00000084', 180, '[]'::jsonb, '[]'::jsonb, 'public', 'rejected',  now() - interval '1 hour');

-- ---------------------------------------------------------------------------
-- 1. anon reads published public projects and nothing else; banned rows hidden
-- ---------------------------------------------------------------------------

select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select is(
  (select count(*) from public.projects where id = '20000000-0000-4000-8000-000000000001'),
  1::bigint,
  'anon reads a published public project'
);
select is(
  (select count(*) from public.projects where id = '20000000-0000-4000-8000-000000000002'),
  0::bigint,
  'anon does not read a pending public project'
);
select is(
  (select count(*) from public.projects where id = '20000000-0000-4000-8000-000000000003'),
  0::bigint,
  'anon does not read a rejected public project'
);
select is(
  (select count(*) from public.projects where id = '20000000-0000-4000-8000-000000000004'),
  0::bigint,
  'anon does not read a private project even if status is published'
);
select is(
  (select count(*) from public.projects where id = '20000000-0000-4000-8000-000000000041'),
  0::bigint,
  'anon does not read a banned owner''s published public project'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Anon row', 'Recording Z', 'vid99999901', 10, '[]'::jsonb, '[]'::jsonb, 'public')$$,
  '42501',
  null,
  'anon cannot insert into projects'
);
select throws_ok(
  $$select id from public.banned_users$$,
  '42501',
  null,
  'anon cannot read banned_users'
);

-- ---------------------------------------------------------------------------
-- 2. Signed-in User reads own rows in every status + published public ones;
--    cannot update or delete another User's
-- ---------------------------------------------------------------------------

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$select id from public.projects
    where id in (
      '20000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '20000000-0000-4000-8000-000000000003',
      '20000000-0000-4000-8000-000000000004',
      '20000000-0000-4000-8000-000000000011',
      '20000000-0000-4000-8000-000000000012',
      '20000000-0000-4000-8000-000000000013',
      '20000000-0000-4000-8000-000000000014',
      '20000000-0000-4000-8000-000000000041'
    )
    order by id$$,
  $$values
    ('20000000-0000-4000-8000-000000000001'::uuid),
    ('20000000-0000-4000-8000-000000000002'::uuid),
    ('20000000-0000-4000-8000-000000000003'::uuid),
    ('20000000-0000-4000-8000-000000000004'::uuid),
    ('20000000-0000-4000-8000-000000000011'::uuid)$$,
  'User reads own rows in every status plus unbanned published public rows only'
);

select results_eq(
  $$update public.projects set name = 'Alice pending renamed'
    where id = '20000000-0000-4000-8000-000000000002'
    returning name$$,
  $$values ('Alice pending renamed'::text)$$,
  'User can update their own project'
);

select is_empty(
  $$update public.projects set name = 'Hijacked'
    where id = '20000000-0000-4000-8000-000000000011'
    returning id$$,
  'User updating another User''s project affects no rows'
);

select is_empty(
  $$delete from public.projects
    where id = '20000000-0000-4000-8000-000000000011'
    returning id$$,
  'User deleting another User''s project affects no rows'
);

select results_eq(
  $$delete from public.projects
    where id = '20000000-0000-4000-8000-000000000005'
    returning id$$,
  $$values ('20000000-0000-4000-8000-000000000005'::uuid)$$,
  'User can delete their own project'
);

select throws_ok(
  $$select id from public.banned_users$$,
  '42501',
  null,
  'authenticated cannot read banned_users'
);

reset role;
select is(
  (select name from public.projects where id = '20000000-0000-4000-8000-000000000011'),
  'Bob published',
  'other User''s project name is unchanged after refused update'
);
select is(
  (select count(*) from public.projects where id = '20000000-0000-4000-8000-000000000011'),
  1::bigint,
  'other User''s project still exists after refused delete'
);

-- ---------------------------------------------------------------------------
-- 3. Client cannot set owner_id, publication_status, view_count,
--    recording_title, or video_id
-- ---------------------------------------------------------------------------

select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select throws_ok(
  $$insert into public.projects (owner_id, name, recording_title, video_id, duration, markers, movements, visibility)
    values ('10000000-0000-4000-8000-000000000002', 'Spoofed', 'Rec', 'vid99999902', 10, '[]'::jsonb, '[]'::jsonb, 'public')$$,
  '42501',
  null,
  'client cannot set owner_id on insert'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility, publication_status)
    values ('Self pub', 'Rec', 'vid99999903', 10, '[]'::jsonb, '[]'::jsonb, 'public', 'published')$$,
  '42501',
  null,
  'client cannot set publication_status on insert'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility, view_count)
    values ('Inflated', 'Rec', 'vid99999904', 10, '[]'::jsonb, '[]'::jsonb, 'public', 999)$$,
  '42501',
  null,
  'client cannot set view_count on insert'
);

select results_eq(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Alice created', 'Rec New', 'vid99999905', 0, '[]'::jsonb, '[]'::jsonb, 'public')
    returning owner_id, publication_status, view_count$$,
  $$values ('10000000-0000-4000-8000-000000000001'::uuid, 'pending'::text, 0)$$,
  'insert defaults owner_id to auth.uid(), publication_status to pending, view_count to 0'
);

select throws_ok(
  $$update public.projects set owner_id = '10000000-0000-4000-8000-000000000002'
    where id = '20000000-0000-4000-8000-000000000002'$$,
  '42501',
  null,
  'client cannot update owner_id'
);
select throws_ok(
  $$update public.projects set publication_status = 'published'
    where id = '20000000-0000-4000-8000-000000000002'$$,
  '42501',
  null,
  'client cannot update publication_status'
);
select throws_ok(
  $$update public.projects set view_count = 42
    where id = '20000000-0000-4000-8000-000000000002'$$,
  '42501',
  null,
  'client cannot update view_count'
);
select throws_ok(
  $$update public.projects set recording_title = 'Changed title'
    where id = '20000000-0000-4000-8000-000000000002'$$,
  '42501',
  null,
  'client cannot update recording_title'
);
select throws_ok(
  $$update public.projects set video_id = 'vid99999999'
    where id = '20000000-0000-4000-8000-000000000002'$$,
  '42501',
  null,
  'client cannot update video_id'
);

select results_eq(
  $$update public.projects
    set name = 'Alice editable',
        markers = '[{"id":"m1","time":12,"aliases":[],"createdAt":1}]'::jsonb,
        movements = '[{"id":"mv1","name":"I","start":0}]'::jsonb,
        visibility = 'public',
        naming = 'numbers',
        duration = 123.5
    where id = '20000000-0000-4000-8000-000000000002'
    returning naming, duration$$,
  $$values ('numbers'::text, 123.5::double precision)$$,
  'client can update name, markers, movements, visibility, naming, and duration'
);

-- ---------------------------------------------------------------------------
-- 4. New public projects start pending, or published for a trusted User;
--    private ones never enter review
-- ---------------------------------------------------------------------------

-- Alice (0 published)
select results_eq(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Alice new public', 'Rec', 'vid99999906', 10, '[]'::jsonb, '[]'::jsonb, 'public')
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'new public project from untrusted User starts pending'
);

-- Almost trusted (2 published — below threshold of 3)
reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000004', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Almost new public', 'Rec', 'vid99999907', 10, '[]'::jsonb, '[]'::jsonb, 'public')
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'User with 2 published public projects is not yet trusted'
);

-- Trusted (3 published)
reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000003', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Trusted new public', 'Rec', 'vid99999908', 10, '[]'::jsonb, '[]'::jsonb, 'public')
    returning publication_status$$,
  $$values ('published'::text)$$,
  'new public project from trusted User starts published'
);

select results_eq(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Trusted new private', 'Rec', 'vid99999909', 10, '[]'::jsonb, '[]'::jsonb, 'private')
    returning visibility, publication_status$$,
  $$values ('private'::text, 'pending'::text)$$,
  'trusted User''s new private project is not auto-published'
);

reset role;
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select is(
  (select count(*) from public.projects where video_id = 'vid99999909'),
  0::bigint,
  'anon cannot see trusted User''s new private project'
);

-- ---------------------------------------------------------------------------
-- 5. Content edits on published projects return to pending unless trusted;
--    duration-only corrections do not, and do not move updated_at
-- ---------------------------------------------------------------------------

reset role;
update public.projects
set publication_status = 'published', updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000001';

select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

-- Duration-only correction
select results_eq(
  $$update public.projects set duration = 101.2
    where id = '20000000-0000-4000-8000-000000000001'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'duration-only correction keeps a published project published'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000001'),
  now() - interval '1 hour',
  'duration-only correction does not move updated_at'
);

-- Name edit
select results_eq(
  $$update public.projects set name = 'Alice renamed'
    where id = '20000000-0000-4000-8000-000000000001'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'editing name on a published project returns it to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000001'),
  now(),
  'editing name advances updated_at'
);

-- Reset and test markers edit
reset role;
update public.projects
set publication_status = 'published', updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000001';
set local role authenticated;

select results_eq(
  $$update public.projects set markers = '[{"id":"m1","time":5,"aliases":[],"createdAt":1}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000001'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'editing markers on a published project returns it to pending'
);

-- Reset and test movements edit
reset role;
update public.projects
set publication_status = 'published', updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000001';
set local role authenticated;

select results_eq(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":0}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000001'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'editing movements on a published project returns it to pending'
);

-- Restore Alice's published row for later tests
reset role;
update public.projects
set publication_status = 'published', updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000001';

-- Trusted owner edits name, markers, movements
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000003', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$update public.projects
    set name = 'Trusted edited',
        markers = '[{"id":"m1","time":5,"aliases":[],"createdAt":1}]'::jsonb,
        movements = '[{"id":"mv1","name":"I","start":0}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000021'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'trusted User editing name, markers, and movements stays published'
);

-- The other two ways into review: a private project made public, whatever
-- status the row carried while it was private, and an edit to a rejected one.
reset role;
insert into public.projects (
  id, owner_id, name, recording_title, video_id, duration,
  markers, movements, visibility, publication_status
)
values
  ('20000000-0000-4000-8000-000000000071', '10000000-0000-4000-8000-000000000001', 'Alice flips',     'Recording A', 'vid00000071', 200, '[]'::jsonb, '[]'::jsonb, 'private', 'published'),
  ('20000000-0000-4000-8000-000000000072', '10000000-0000-4000-8000-000000000003', 'Trusted flips', 'Recording T', 'vid00000072', 300, '[]'::jsonb, '[]'::jsonb, 'private', 'pending');

select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$update public.projects set visibility = 'public'
    where id = '20000000-0000-4000-8000-000000000071'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'private project made public enters review'
);
select results_eq(
  $$update public.projects set duration = 101
    where id = '20000000-0000-4000-8000-000000000003'
    returning publication_status$$,
  $$values ('rejected'::text)$$,
  'duration-only correction does not resubmit a rejected project'
);
select results_eq(
  $$update public.projects set name = 'Alice resubmitted'
    where id = '20000000-0000-4000-8000-000000000003'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'editing a rejected project resubmits it for review'
);

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000003', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$update public.projects set visibility = 'public'
    where id = '20000000-0000-4000-8000-000000000072'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'trusted User''s private project made public is published'
);

-- ---------------------------------------------------------------------------
-- 6. Banned owner's public writes are refused and private ones succeed
-- ---------------------------------------------------------------------------

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000005', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select throws_matching(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Banned insert', 'Rec', 'vid99999910', 10, '[]'::jsonb, '[]'::jsonb, 'public')$$,
  '^BANNED:',
  'banned owner cannot insert a public project'
);
select throws_matching(
  $$update public.projects set name = 'Banned edit'
    where id = '20000000-0000-4000-8000-000000000041'$$,
  '^BANNED:',
  'banned owner cannot update a public project'
);
select throws_matching(
  $$update public.projects set visibility = 'public'
    where id = '20000000-0000-4000-8000-000000000042'$$,
  '^BANNED:',
  'banned owner cannot flip a private project to public'
);

select results_eq(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Banned private insert', 'Rec', 'vid99999911', 10, '[]'::jsonb, '[]'::jsonb, 'private')
    returning visibility$$,
  $$values ('private'::text)$$,
  'banned owner can insert a private project'
);
select results_eq(
  $$update public.projects set name = 'Banned private edit'
    where id = '20000000-0000-4000-8000-000000000042'
    returning name$$,
  $$values ('Banned private edit'::text)$$,
  'banned owner can update a private project'
);
select results_eq(
  $$update public.projects set visibility = 'private'
    where id = '20000000-0000-4000-8000-000000000043'
    returning visibility$$,
  $$values ('private'::text)$$,
  'banned owner can make their public project private'
);

-- ---------------------------------------------------------------------------
-- 7. moderate_project performs only documented transitions; client roles cannot call it
-- ---------------------------------------------------------------------------

reset role;
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000061', 'publish')$$,
  '42501',
  null,
  'anon cannot call moderate_project'
);

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000061', 'publish')$$,
  '42501',
  null,
  'authenticated cannot call moderate_project'
);

reset role;
select is(
  (public.moderate_project(
    '20000000-0000-4000-8000-000000000061',
    'publish',
    (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000061')
  )).publication_status,
  'published',
  'moderate_project publishes a pending public project'
);
select is(
  (public.moderate_project('20000000-0000-4000-8000-000000000061', 'unpublish')).publication_status,
  'pending',
  'moderate_project unpublishes a published public project'
);
select is(
  (public.moderate_project('20000000-0000-4000-8000-000000000061', 'reject')).publication_status,
  'rejected',
  'moderate_project rejects a pending public project'
);
select is(
  (public.moderate_project(
    '20000000-0000-4000-8000-000000000061',
    'publish',
    (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000061')
  )).publication_status,
  'published',
  'moderate_project publishes a rejected public project'
);

-- Refused transitions (currently published)
select throws_ok(
  $$select public.moderate_project(
    '20000000-0000-4000-8000-000000000061',
    'publish',
    (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000061')
  )$$,
  'P0001',
  null,
  'moderate_project refuses publish on an already published project'
);
select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000061', 'reject')$$,
  'P0001',
  null,
  'moderate_project refuses reject on a published project'
);

-- Move to pending, then rejected, and test refused transitions
select public.moderate_project('20000000-0000-4000-8000-000000000061', 'unpublish');
select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000061', 'unpublish')$$,
  'P0001',
  null,
  'moderate_project refuses unpublish on a pending project'
);
select public.moderate_project('20000000-0000-4000-8000-000000000061', 'reject');
select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000061', 'reject')$$,
  'P0001',
  null,
  'moderate_project refuses reject on an already rejected project'
);
select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000061', 'unpublish')$$,
  'P0001',
  null,
  'moderate_project refuses unpublish on a rejected project'
);

-- Private projects never enter review
select throws_ok(
  $$select public.moderate_project(
    '20000000-0000-4000-8000-000000000062',
    'publish',
    (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000062')
  )$$,
  'P0001',
  null,
  'moderate_project refuses publish on a private project'
);
select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000062', 'reject')$$,
  'P0001',
  null,
  'moderate_project refuses reject on a private project'
);
select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000062', 'unpublish')$$,
  'P0001',
  null,
  'moderate_project refuses unpublish on a private project'
);

-- Unknown action
select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000061', 'archive')$$,
  'P0001',
  null,
  'moderate_project refuses an unknown action'
);

-- ---------------------------------------------------------------------------
-- 8. record_project_view counts only published public projects and changes
--    neither updated_at nor publication_status
-- ---------------------------------------------------------------------------

update public.projects
set view_count = 0, updated_at = now() - interval '1 hour'
where id in (
  '20000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000002',
  '20000000-0000-4000-8000-000000000003',
  '20000000-0000-4000-8000-000000000004'
);

select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select public.record_project_view('20000000-0000-4000-8000-000000000001');
reset role;

select is(
  (select view_count from public.projects where id = '20000000-0000-4000-8000-000000000001'),
  1,
  'anon record_project_view increments view_count on a published public project'
);
select results_eq(
  $$select publication_status, updated_at from public.projects
    where id = '20000000-0000-4000-8000-000000000001'$$,
  $$values ('published'::text, now() - interval '1 hour')$$,
  'anon record_project_view leaves publication_status and updated_at unchanged'
);

select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select public.record_project_view('20000000-0000-4000-8000-000000000001');
reset role;

select is(
  (select view_count from public.projects where id = '20000000-0000-4000-8000-000000000001'),
  2,
  'authenticated record_project_view increments view_count on a published public project'
);
select results_eq(
  $$select publication_status, updated_at from public.projects
    where id = '20000000-0000-4000-8000-000000000001'$$,
  $$values ('published'::text, now() - interval '1 hour')$$,
  'authenticated record_project_view leaves publication_status and updated_at unchanged'
);

select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select public.record_project_view('20000000-0000-4000-8000-000000000002');
select public.record_project_view('20000000-0000-4000-8000-000000000003');
select public.record_project_view('20000000-0000-4000-8000-000000000004');
select lives_ok(
  $$select public.record_project_view('20000000-0000-4000-8000-999999999999')$$,
  'record_project_view on a nonexistent project is a silent no-op'
);

reset role;
select results_eq(
  $$select view_count, updated_at from public.projects
    where id = '20000000-0000-4000-8000-000000000002'$$,
  $$values (0, now() - interval '1 hour')$$,
  'record_project_view does not count or stamp a pending public project'
);
select results_eq(
  $$select view_count, updated_at from public.projects
    where id = '20000000-0000-4000-8000-000000000003'$$,
  $$values (0, now() - interval '1 hour')$$,
  'record_project_view does not count or stamp a rejected public project'
);
select results_eq(
  $$select view_count, updated_at from public.projects
    where id = '20000000-0000-4000-8000-000000000004'$$,
  $$values (0, now() - interval '1 hour')$$,
  'record_project_view does not count or stamp a private project even if status is published'
);

-- ---------------------------------------------------------------------------
-- 9. delete_my_account removes the caller and their projects only
-- ---------------------------------------------------------------------------

select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select throws_ok(
  $$select public.delete_my_account()$$,
  '42501',
  null,
  'anon cannot call delete_my_account'
);

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000006', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select public.delete_my_account();

reset role;
select is(
  (select count(*) from auth.users where id = '10000000-0000-4000-8000-000000000006'),
  0::bigint,
  'delete_my_account removes the caller from auth.users'
);
select is(
  (select count(*) from public.projects where owner_id = '10000000-0000-4000-8000-000000000006'),
  0::bigint,
  'delete_my_account cascades to the caller''s public and private projects'
);
select is(
  (select count(*) from auth.users where id = '10000000-0000-4000-8000-000000000002'),
  1::bigint,
  'delete_my_account leaves another User in auth.users'
);
select is(
  (select count(*) from public.projects where owner_id = '10000000-0000-4000-8000-000000000002'),
  6::bigint,
  'delete_my_account leaves another User''s projects untouched'
);

-- ---------------------------------------------------------------------------
-- 10. Unpublish hold and versioned publish (T142, #302)
-- ---------------------------------------------------------------------------

-- 10a. Old two-argument signature is gone; new signature preserves role access
select is(
  to_regprocedure('public.moderate_project(uuid, text)'),
  null::regprocedure,
  'two-argument moderate_project(uuid, text) no longer exists'
);
select ok(
  to_regprocedure('public.moderate_project(uuid, text, timestamp with time zone)') is not null,
  'three-argument moderate_project(uuid, text, timestamptz) exists'
);
select ok(
  has_function_privilege('postgres', 'public.moderate_project(uuid, text, timestamptz)', 'EXECUTE'),
  'postgres can execute three-argument moderate_project'
);
select ok(
  not has_function_privilege('anon', 'public.moderate_project(uuid, text, timestamptz)', 'EXECUTE'),
  'anon lacks EXECUTE on three-argument moderate_project'
);
select ok(
  not has_function_privilege('authenticated', 'public.moderate_project(uuid, text, timestamptz)', 'EXECUTE'),
  'authenticated lacks EXECUTE on three-argument moderate_project'
);

select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish', '2026-12-01 12:00:00.123456+00'::timestamptz)$$,
  '42501',
  null,
  'anon cannot execute three-argument moderate_project'
);
select throws_ok(
  $$update public.projects set moderation_hold = false
    where id = '20000000-0000-4000-8000-000000000081'$$,
  '42501',
  null,
  'anon cannot update moderation_hold'
);

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select throws_ok(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish', '2026-12-01 12:00:00.123456+00'::timestamptz)$$,
  '42501',
  null,
  'authenticated cannot execute three-argument moderate_project'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility, moderation_hold)
    values ('Hold spoof', 'Rec', 'vid99999920', 10, '[]'::jsonb, '[]'::jsonb, 'public', false)$$,
  '42501',
  null,
  'authenticated cannot set moderation_hold on insert'
);
select throws_ok(
  $$update public.projects set moderation_hold = false
    where id = '20000000-0000-4000-8000-000000000081'$$,
  '42501',
  null,
  'authenticated cannot update moderation_hold'
);

-- 10b. Unpublish places a hold that resists every owner write (trusted and untrusted)
reset role;
select results_eq(
  $$select publication_status, moderation_hold
    from public.moderate_project('20000000-0000-4000-8000-000000000082', 'unpublish')$$,
  $$values ('pending'::text, true)$$,
  'unpublish sets pending and places moderation_hold on trusted owner''s project'
);
select results_eq(
  $$select publication_status, moderation_hold
    from public.moderate_project('20000000-0000-4000-8000-000000000081', 'unpublish')$$,
  $$values ('pending'::text, true)$$,
  'unpublish sets pending and places moderation_hold on untrusted owner''s project'
);

-- Trusted owner (still has >= 3 other published public projects)
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000003', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$update public.projects set name = 'Trusted hold rename'
    where id = '20000000-0000-4000-8000-000000000082'
    returning name, publication_status$$,
  $$values ('Trusted hold rename'::text, 'pending'::text)$$,
  'trusted owner editing name on held project saves and stays pending'
);
select results_eq(
  $$update public.projects set markers = '[{"id":"m1","time":5,"aliases":[],"createdAt":1}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'trusted owner editing markers on held project stays pending'
);
select results_eq(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":0}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'trusted owner editing movements on held project stays pending'
);
select results_eq(
  $$update public.projects set naming = 'numbers'
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'trusted owner changing naming on held project stays pending'
);
select results_eq(
  $$update public.projects set duration = 185
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'trusted owner updating duration on held project stays pending'
);
select results_eq(
  $$update public.projects set visibility = 'private'
    where id = '20000000-0000-4000-8000-000000000082'
    returning visibility, moderation_hold$$,
  $$values ('private'::text, true)$$,
  'making a held trusted project private keeps the hold'
);
select results_eq(
  $$update public.projects set visibility = 'public'
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'making a held trusted project public again stays pending'
);
update public.projects set visibility = 'private'
  where id = '20000000-0000-4000-8000-000000000082';
select results_eq(
  $$update public.projects
    set visibility = 'public',
        name = 'Trusted hold combo',
        markers = '[{"id":"m2","time":9,"aliases":[],"createdAt":2}]'::jsonb,
        movements = '[{"id":"mv2","name":"II","start":0}]'::jsonb,
        naming = 'measures',
        duration = 190
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'trusted owner combining private-to-public with content edits on held project stays pending'
);

-- unpublish -> reject -> edit does not publish for trusted owner
reset role;
select results_eq(
  $$select publication_status, moderation_hold
    from public.moderate_project('20000000-0000-4000-8000-000000000082', 'reject')$$,
  $$values ('rejected'::text, true)$$,
  'reject leaves moderation_hold set on trusted owner''s project'
);

set local role authenticated;
select results_eq(
  $$update public.projects set name = 'Trusted held rejected edit'
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'trusted owner editing a held rejected project leaves it pending'
);

-- Re-reject, flip private then public as trusted owner: still pending
reset role;
select public.moderate_project('20000000-0000-4000-8000-000000000082', 'reject');
set local role authenticated;
update public.projects set visibility = 'private'
  where id = '20000000-0000-4000-8000-000000000082';
select results_eq(
  $$update public.projects set visibility = 'public'
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'trusted owner flipping held rejected project private then public leaves it pending'
);

-- Publishing a non-held rejected project edit by trusted owner still auto-publishes
select results_eq(
  $$update public.projects set name = 'Trusted unheld rejected edit'
    where id = '20000000-0000-4000-8000-000000000084'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'trusted owner editing an unheld rejected project still publishes immediately'
);

-- Re-publish clears the hold and restores normal trusted-owner behavior
reset role;
select results_eq(
  $$select publication_status, moderation_hold
    from public.moderate_project(
      '20000000-0000-4000-8000-000000000082',
      'publish',
      (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000082')
    )$$,
  $$values ('published'::text, false)$$,
  'publish clears moderation_hold on trusted owner''s project'
);

set local role authenticated;
select results_eq(
  $$update public.projects set name = 'Trusted post-republish edit'
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'trusted owner editing after re-publish stays published'
);
update public.projects set visibility = 'private'
  where id = '20000000-0000-4000-8000-000000000082';
select results_eq(
  $$update public.projects set visibility = 'public'
    where id = '20000000-0000-4000-8000-000000000082'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'trusted owner flipping private then public after re-publish publishes again'
);

-- Untrusted owner (Alice) on held project
reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$update public.projects
    set name = 'Alice hold edit',
        markers = '[{"id":"a1","time":3,"aliases":[],"createdAt":1}]'::jsonb,
        movements = '[{"id":"amv1","name":"I","start":0}]'::jsonb,
        naming = 'numbers',
        duration = 182
    where id = '20000000-0000-4000-8000-000000000081'
    returning name, publication_status$$,
  $$values ('Alice hold edit'::text, 'pending'::text)$$,
  'untrusted owner editing held project saves and stays pending'
);
select results_eq(
  $$update public.projects set visibility = 'private'
    where id = '20000000-0000-4000-8000-000000000081'
    returning visibility, moderation_hold$$,
  $$values ('private'::text, true)$$,
  'making a held untrusted project private keeps the hold'
);
select results_eq(
  $$update public.projects
    set visibility = 'public',
        name = 'Alice hold combo',
        markers = '[{"id":"a2","time":7,"aliases":[],"createdAt":2}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000081'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner combining private-to-public with content edits on held project stays pending'
);

reset role;
select results_eq(
  $$select publication_status, moderation_hold
    from public.moderate_project('20000000-0000-4000-8000-000000000081', 'reject')$$,
  $$values ('rejected'::text, true)$$,
  'reject leaves moderation_hold set on untrusted owner''s project'
);

set local role authenticated;
select results_eq(
  $$update public.projects set name = 'Alice held rejected edit'
    where id = '20000000-0000-4000-8000-000000000081'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner editing a held rejected project leaves it pending'
);

reset role;
select results_eq(
  $$select publication_status, moderation_hold
    from public.moderate_project(
      '20000000-0000-4000-8000-000000000081',
      'publish',
      (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000081')
    )$$,
  $$values ('published'::text, false)$$,
  'publish clears moderation_hold on untrusted owner''s project'
);

set local role authenticated;
select results_eq(
  $$update public.projects set name = 'Alice post-republish edit'
    where id = '20000000-0000-4000-8000-000000000081'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner editing after re-publish returns to pending'
);

-- 10c. Publish requires exact updated_at at microsecond precision
reset role;
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish')$$,
  'p_expected_updated_at',
  'publish without a version is refused with a message explaining p_expected_updated_at'
);
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish', null)$$,
  'p_expected_updated_at',
  'publish with a null version is refused with a message explaining p_expected_updated_at'
);
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish', '2026-12-01 12:00:00.123000+00'::timestamptz)$$,
  'changed since it was reviewed',
  'publish refuses a millisecond-rounded updated_at'
);
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish', '2026-12-01 12:00:00.123455+00'::timestamptz)$$,
  'changed since it was reviewed',
  'publish refuses an updated_at off by one microsecond'
);
select results_eq(
  $$select publication_status, updated_at from public.projects
    where id = '20000000-0000-4000-8000-000000000083'$$,
  $$values ('pending'::text, '2026-12-01 12:00:00.123456+00'::timestamptz)$$,
  'refused publishes leave the row pending with its original updated_at'
);

-- Owner edit between review and publish invalidates the reviewed version
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;
update public.projects set name = 'Unreviewed edit'
  where id = '20000000-0000-4000-8000-000000000083';

reset role;
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish', '2026-12-01 12:00:00.123456+00'::timestamptz)$$,
  'changed since it was reviewed',
  'publish refuses a stale version after an owner edit'
);
select results_eq(
  $$select name, publication_status from public.projects
    where id = '20000000-0000-4000-8000-000000000083'$$,
  $$values ('Unreviewed edit'::text, 'pending'::text)$$,
  'stale publish leaves the edited row pending and unchanged'
);

-- Reset stamp to test naming edit invalidates version too
update public.projects set updated_at = '2026-12-01 12:00:01.654321+00'::timestamptz
  where id = '20000000-0000-4000-8000-000000000083';
set local role authenticated;
update public.projects set naming = 'measures'
  where id = '20000000-0000-4000-8000-000000000083';
reset role;
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000083', 'publish', '2026-12-01 12:00:01.654321+00'::timestamptz)$$,
  'changed since it was reviewed',
  'publish refuses a stale version after a naming change'
);

-- Publishing with the current exact version succeeds
select is(
  (public.moderate_project(
    '20000000-0000-4000-8000-000000000083',
    'publish',
    (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000083')
  )).publication_status,
  'published',
  'publish succeeds with the current exact updated_at'
);

-- unpublish and reject work without a version argument
select is(
  (public.moderate_project('20000000-0000-4000-8000-000000000083', 'unpublish')).publication_status,
  'pending',
  'unpublish succeeds without a version argument'
);
select is(
  (public.moderate_project('20000000-0000-4000-8000-000000000083', 'reject')).publication_status,
  'rejected',
  'reject succeeds without a version argument'
);

-- ---------------------------------------------------------------------------
-- 11. Duration bounds and correction vs edit rules (T143)
-- ---------------------------------------------------------------------------

reset role;
insert into public.projects (
  id, owner_id, name, recording_title, video_id, duration,
  markers, movements, visibility, publication_status, moderation_hold, updated_at
)
values
  ('20000000-0000-4000-8000-000000000091', '10000000-0000-4000-8000-000000000001', 'Alice duration pub',   'Recording D1', 'vid00000091', 0,   '[]'::jsonb, '[]'::jsonb, 'public',  'published', false, now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000092', '10000000-0000-4000-8000-000000000001', 'Alice duration rej',   'Recording D2', 'vid00000092', 372, '[]'::jsonb, '[]'::jsonb, 'public',  'rejected',  false, now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000093', '10000000-0000-4000-8000-000000000001', 'Alice duration pend',  'Recording D3', 'vid00000093', 372, '[]'::jsonb, '[]'::jsonb, 'public',  'pending',   false, '2026-12-02 10:00:00.123456+00'::timestamptz),
  ('20000000-0000-4000-8000-000000000094', '10000000-0000-4000-8000-000000000001', 'Alice duration priv',  'Recording D4', 'vid00000094', 372, '[]'::jsonb, '[]'::jsonb, 'private', 'pending',   false, now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000095', '10000000-0000-4000-8000-000000000003', 'Trusted dur held',     'Recording D5', 'vid00000095', 0,   '[]'::jsonb, '[]'::jsonb, 'public',  'pending',   true,  now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000096', '10000000-0000-4000-8000-000000000003', 'Trusted dur unheld',   'Recording D6', 'vid00000096', 372, '[]'::jsonb, '[]'::jsonb, 'public',  'published', false, now() - interval '1 hour');

-- 11a. Helper execute grants and anon view recording
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select throws_ok(
  $$select internal.is_duration_edit(372, 400)$$,
  '42501',
  null,
  'anon cannot execute is_duration_edit'
);
select lives_ok(
  $$select public.record_project_view('20000000-0000-4000-8000-000000000091')$$,
  'anon can still record a view after adding is_duration_edit to the stamp trigger'
);

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000001', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select is(
  internal.is_duration_edit(372, 400),
  true,
  'authenticated can execute is_duration_edit'
);

-- 11b. Duration bounds on insert
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('At max duration', 'Rec', 'vid99999931', 86400, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  'insert at exact 86400s upper bound succeeds'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Over max duration', 'Rec', 'vid99999932', 86400.01, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514',
  null,
  'insert over 86400s upper bound is refused'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Huge duration', 'Rec', 'vid99999933', 1e300, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514',
  null,
  'insert with 1e300 duration is refused'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('NaN duration', 'Rec', 'vid99999934', 'NaN'::float8, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514',
  null,
  'insert with NaN duration is refused'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Inf duration', 'Rec', 'vid99999935', 'Infinity'::float8, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514',
  null,
  'insert with Infinity duration is refused'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('NegInf duration', 'Rec', 'vid99999936', '-Infinity'::float8, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514',
  null,
  'insert with -Infinity duration is refused'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Neg duration', 'Rec', 'vid99999937', -1, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514',
  null,
  'insert with negative duration is refused'
);

-- 11c. Duration bounds on update
select throws_ok(
  $$update public.projects set duration = 1e300
    where id = '20000000-0000-4000-8000-000000000091'$$,
  '23514',
  null,
  'update 0 -> 1e300 is refused'
);
reset role;
update public.projects set duration = 372 where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select throws_ok(
  $$update public.projects set duration = 1e300
    where id = '20000000-0000-4000-8000-000000000091'$$,
  '23514',
  null,
  'update 372 -> 1e300 is refused'
);
select throws_ok(
  $$update public.projects set duration = 86400.01
    where id = '20000000-0000-4000-8000-000000000091'$$,
  '23514',
  null,
  'update 372 -> 86400.01 is refused'
);
select throws_ok(
  $$update public.projects set duration = 'NaN'::float8
    where id = '20000000-0000-4000-8000-000000000091'$$,
  '23514',
  null,
  'update 372 -> NaN is refused'
);
select throws_ok(
  $$update public.projects set duration = 'Infinity'::float8
    where id = '20000000-0000-4000-8000-000000000091'$$,
  '23514',
  null,
  'update 372 -> Infinity is refused'
);
select throws_ok(
  $$update public.projects set duration = '-Infinity'::float8
    where id = '20000000-0000-4000-8000-000000000091'$$,
  '23514',
  null,
  'update 372 -> -Infinity is refused'
);
select throws_ok(
  $$update public.projects set duration = -1
    where id = '20000000-0000-4000-8000-000000000091'$$,
  '23514',
  null,
  'update 372 -> -1 is refused'
);

-- 11d. Untrusted owner of a published project: corrections vs edits
-- 0 -> 372
reset role;
update public.projects set duration = 0, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 372
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'untrusted owner: 0 -> 372 keeps a published project published'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now() - interval '1 hour',
  'untrusted owner: 0 -> 372 leaves updated_at unchanged'
);

-- 0 -> 86400 (at upper bound)
reset role;
update public.projects set duration = 0, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 86400
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'untrusted owner: 0 -> 86400 keeps a published project published'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now() - interval '1 hour',
  'untrusted owner: 0 -> 86400 leaves updated_at unchanged'
);

-- 372 -> 372.7
reset role;
update public.projects set duration = 372, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 372.7
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'untrusted owner: 372 -> 372.7 keeps a published project published'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now() - interval '1 hour',
  'untrusted owner: 372 -> 372.7 leaves updated_at unchanged'
);

-- 372 -> 374 (exact +2s boundary)
reset role;
update public.projects set duration = 372, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 374
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'untrusted owner: 372 -> 374 (+2s) keeps a published project published'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now() - interval '1 hour',
  'untrusted owner: 372 -> 374 (+2s) leaves updated_at unchanged'
);

-- 372 -> 370 (exact -2s boundary)
reset role;
update public.projects set duration = 372, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 370
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'untrusted owner: 372 -> 370 (-2s) keeps a published project published'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now() - interval '1 hour',
  'untrusted owner: 372 -> 370 (-2s) leaves updated_at unchanged'
);

-- 372 -> 374.01 (just past +2s)
reset role;
update public.projects set duration = 372, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 374.01
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner: 372 -> 374.01 returns a published project to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now(),
  'untrusted owner: 372 -> 374.01 advances updated_at'
);

-- 372 -> 369.99 (just past -2s)
reset role;
update public.projects set duration = 372, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 369.99
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner: 372 -> 369.99 returns a published project to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now(),
  'untrusted owner: 372 -> 369.99 advances updated_at'
);

-- 372 -> 400
reset role;
update public.projects set duration = 372, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 400
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner: 372 -> 400 returns a published project to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now(),
  'untrusted owner: 372 -> 400 advances updated_at'
);

-- 372 -> 0 (resetting to 0 must count as an edit, not a free pass)
reset role;
update public.projects set duration = 372, publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 0
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner: 372 -> 0 returns a published project to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now(),
  'untrusted owner: 372 -> 0 advances updated_at'
);

-- Combined correction + rename: edit rules apply
reset role;
update public.projects set duration = 0, name = 'Alice duration pub', publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 372, name = 'Alice renamed with 0->372'
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner: 0 -> 372 combined with rename returns to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now(),
  'untrusted owner: 0 -> 372 combined with rename advances updated_at'
);

reset role;
update public.projects set duration = 372, name = 'Alice duration pub', publication_status = 'published'
where id = '20000000-0000-4000-8000-000000000091';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000091';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 372.7, name = 'Alice renamed with small corr'
    where id = '20000000-0000-4000-8000-000000000091'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'untrusted owner: 372 -> 372.7 combined with rename returns to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000091'),
  now(),
  'untrusted owner: 372 -> 372.7 combined with rename advances updated_at'
);

-- 11e. Untrusted owner of a rejected project
select results_eq(
  $$update public.projects set duration = 372.7
    where id = '20000000-0000-4000-8000-000000000092'
    returning publication_status$$,
  $$values ('rejected'::text)$$,
  'rejected project: small duration correction does not resubmit'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000092'),
  now() - interval '1 hour',
  'rejected project: small duration correction leaves updated_at unchanged'
);
select results_eq(
  $$update public.projects set duration = 400
    where id = '20000000-0000-4000-8000-000000000092'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'rejected project: large duration edit resubmits to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000092'),
  now(),
  'rejected project: large duration edit advances updated_at'
);
reset role;
update public.projects set duration = 372, publication_status = 'rejected'
where id = '20000000-0000-4000-8000-000000000092';
update public.projects set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000092';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 0
    where id = '20000000-0000-4000-8000-000000000092'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'rejected project: resetting duration 372 -> 0 resubmits to pending'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000092'),
  now(),
  'rejected project: resetting duration 372 -> 0 advances updated_at'
);

-- 11f. Large duration edit invalidates a maintainer's reviewed version
update public.projects set duration = 400
  where id = '20000000-0000-4000-8000-000000000093';
reset role;
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000093', 'publish', '2026-12-02 10:00:00.123456+00'::timestamptz)$$,
  'changed since it was reviewed',
  'publish refuses a stale version after a large duration edit'
);

update public.projects set duration = 372
where id = '20000000-0000-4000-8000-000000000093';
update public.projects set updated_at = '2026-12-02 10:00:01.123456+00'::timestamptz
where id = '20000000-0000-4000-8000-000000000093';
set local role authenticated;
update public.projects set duration = 0
  where id = '20000000-0000-4000-8000-000000000093';
reset role;
select throws_matching(
  $$select public.moderate_project('20000000-0000-4000-8000-000000000093', 'publish', '2026-12-02 10:00:01.123456+00'::timestamptz)$$,
  'changed since it was reviewed',
  'publish refuses a stale version after resetting duration to 0'
);

-- 11g. Private projects: stamp still follows correction vs edit
set local role authenticated;
update public.projects set duration = 372.7
  where id = '20000000-0000-4000-8000-000000000094';
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000094'),
  now() - interval '1 hour',
  'private project: small duration correction leaves updated_at unchanged'
);
update public.projects set duration = 400
  where id = '20000000-0000-4000-8000-000000000094';
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000094'),
  now(),
  'private project: large duration edit advances updated_at'
);

-- 11h. Held project never becomes published through any duration write (trusted owner)
reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000003', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select results_eq(
  $$update public.projects set duration = 372
    where id = '20000000-0000-4000-8000-000000000095'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'held pending project (trusted owner): 0 -> 372 stays pending'
);
select results_eq(
  $$update public.projects set duration = 372.7
    where id = '20000000-0000-4000-8000-000000000095'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'held pending project (trusted owner): 372 -> 372.7 stays pending'
);
select results_eq(
  $$update public.projects set duration = 400
    where id = '20000000-0000-4000-8000-000000000095'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'held pending project (trusted owner): 372 -> 400 stays pending'
);

reset role;
update public.projects set duration = 0, publication_status = 'published', moderation_hold = true
where id = '20000000-0000-4000-8000-000000000095';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 372
    where id = '20000000-0000-4000-8000-000000000095'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'held published project (trusted owner): 0 -> 372 returns to pending'
);

reset role;
update public.projects set duration = 372, publication_status = 'published', moderation_hold = true
where id = '20000000-0000-4000-8000-000000000095';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 372.7
    where id = '20000000-0000-4000-8000-000000000095'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'held published project (trusted owner): 372 -> 372.7 returns to pending'
);

reset role;
update public.projects set duration = 372, publication_status = 'rejected', moderation_hold = true
where id = '20000000-0000-4000-8000-000000000095';
set local role authenticated;
select results_eq(
  $$update public.projects set duration = 400
    where id = '20000000-0000-4000-8000-000000000095'
    returning publication_status$$,
  $$values ('pending'::text)$$,
  'held rejected project (trusted owner): 372 -> 400 moves to pending, not published'
);

-- Unheld trusted owner: large duration edit stays published and advances updated_at
select results_eq(
  $$update public.projects set duration = 400
    where id = '20000000-0000-4000-8000-000000000096'
    returning publication_status$$,
  $$values ('published'::text)$$,
  'unheld trusted owner: 372 -> 400 stays published'
);
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000096'),
  now(),
  'unheld trusted owner: 372 -> 400 advances updated_at'
);

select * from finish();
rollback;
