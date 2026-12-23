-- pgTAP tests for T144 (#304): internal helpers moved out of `public` into
-- `internal`, and column-level SELECT grants on `public.projects` for `anon`.
--
-- Runs against real Postgres roles with PostgREST-style `request.jwt.claims`,
-- creates its own synthetic users and rows (no dependency on supabase/seed.sql),
-- and rolls everything back at the end of the file.

begin;

select plan(65);

-- ---------------------------------------------------------------------------
-- Fixtures (created as postgres, bypassing RLS and write triggers)
-- ---------------------------------------------------------------------------

insert into auth.users (
  id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at
)
values
  ('10000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000000', 'authenticated', 'authenticated', 'internal-owner@example.com',  now(), now(), now()),
  ('10000000-0000-4000-8000-000000000202', '00000000-0000-4000-8000-000000000000', 'authenticated', 'authenticated', 'internal-banned@example.com', now(), now(), now());

insert into public.banned_users (id)
values ('10000000-0000-4000-8000-000000000202');

insert into public.projects (
  id, owner_id, name, recording_title, video_id, duration,
  markers, movements, visibility, publication_status, updated_at
)
values
  ('20000000-0000-4000-8000-000000000201', '10000000-0000-4000-8000-000000000201', 'Internal pub',    'Recording I1', 'vid00000201', 120, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000202', '10000000-0000-4000-8000-000000000202', 'Internal banned', 'Recording I2', 'vid00000202', 120, '[]'::jsonb, '[]'::jsonb, 'public',  'published', now() - interval '1 hour'),
  ('20000000-0000-4000-8000-000000000203', '10000000-0000-4000-8000-000000000201', 'Internal priv',   'Recording I3', 'vid00000203', 120, '[]'::jsonb, '[]'::jsonb, 'private', 'pending',   now() - interval '1 hour');

-- ---------------------------------------------------------------------------
-- 1. Schema exists and USAGE / CREATE privileges are explicit by role
-- ---------------------------------------------------------------------------

select ok(
  exists (select 1 from pg_namespace where nspname = 'internal'),
  'internal schema exists'
);
select ok(
  has_schema_privilege('anon', 'internal', 'USAGE'),
  'anon has USAGE on internal schema'
);
select ok(
  has_schema_privilege('authenticated', 'internal', 'USAGE'),
  'authenticated has USAGE on internal schema'
);
select ok(
  has_schema_privilege('service_role', 'internal', 'USAGE'),
  'service_role has USAGE on internal schema'
);
select ok(
  not has_schema_privilege('anon', 'internal', 'CREATE'),
  'anon lacks CREATE on internal schema'
);
select ok(
  not has_schema_privilege('authenticated', 'internal', 'CREATE'),
  'authenticated lacks CREATE on internal schema'
);
select ok(
  not has_schema_privilege('service_role', 'internal', 'CREATE'),
  'service_role lacks CREATE on internal schema'
);

-- ---------------------------------------------------------------------------
-- 2. Internal helpers are gone from `public`
-- ---------------------------------------------------------------------------

select is(to_regprocedure('public.user_banned(uuid)'), null::regprocedure, 'public.user_banned is gone');
select is(to_regprocedure('public.user_is_trusted(uuid)'), null::regprocedure, 'public.user_is_trusted is gone');
select is(to_regprocedure('public.project_js_trim(text)'), null::regprocedure, 'public.project_js_trim is gone');
select is(to_regprocedure('public.valid_project_markers(jsonb)'), null::regprocedure, 'public.valid_project_markers is gone');
select is(to_regprocedure('public.valid_project_movements(jsonb)'), null::regprocedure, 'public.valid_project_movements is gone');
select is(to_regprocedure('public.is_duration_edit(double precision, double precision)'), null::regprocedure, 'public.is_duration_edit is gone');

-- ---------------------------------------------------------------------------
-- 3. Internal helpers exist in `internal` with pinned attributes
-- ---------------------------------------------------------------------------

select ok(to_regprocedure('internal.user_banned(uuid)') is not null, 'internal.user_banned exists');
select ok(to_regprocedure('internal.user_is_trusted(uuid)') is not null, 'internal.user_is_trusted exists');
select ok(to_regprocedure('internal.project_js_trim(text)') is not null, 'internal.project_js_trim exists');
select ok(to_regprocedure('internal.valid_project_markers(jsonb)') is not null, 'internal.valid_project_markers exists');
select ok(to_regprocedure('internal.valid_project_movements(jsonb)') is not null, 'internal.valid_project_movements exists');
select ok(to_regprocedure('internal.is_duration_edit(double precision, double precision)') is not null, 'internal.is_duration_edit exists');

select ok(
  (select prosecdef from pg_proc where oid = to_regprocedure('internal.user_banned(uuid)')),
  'internal.user_banned is SECURITY DEFINER'
);
select ok(
  (select prosecdef from pg_proc where oid = to_regprocedure('internal.user_is_trusted(uuid)')),
  'internal.user_is_trusted is SECURITY DEFINER'
);
select is(
  (select proconfig from pg_proc where oid = to_regprocedure('internal.user_banned(uuid)')),
  array['search_path=public'],
  'internal.user_banned pins search_path'
);
select is(
  (select proconfig from pg_proc where oid = to_regprocedure('internal.user_is_trusted(uuid)')),
  array['search_path=public'],
  'internal.user_is_trusted pins search_path'
);
select is(
  (select proconfig from pg_proc where oid = to_regprocedure('internal.project_js_trim(text)')),
  array['search_path=public'],
  'internal.project_js_trim pins search_path'
);
select is(
  (select proconfig from pg_proc where oid = to_regprocedure('internal.valid_project_markers(jsonb)')),
  array['search_path=public'],
  'internal.valid_project_markers pins search_path'
);
select is(
  (select proconfig from pg_proc where oid = to_regprocedure('internal.valid_project_movements(jsonb)')),
  array['search_path=public'],
  'internal.valid_project_movements pins search_path'
);
select is(
  (select proconfig from pg_proc where oid = to_regprocedure('internal.is_duration_edit(double precision, double precision)')),
  array['search_path=public'],
  'internal.is_duration_edit pins search_path'
);

-- ---------------------------------------------------------------------------
-- 4. Explicit EXECUTE grants on internal helpers by role
-- ---------------------------------------------------------------------------

select ok(has_function_privilege('anon', 'internal.user_banned(uuid)', 'EXECUTE'), 'anon has EXECUTE on internal.user_banned');
select ok(has_function_privilege('authenticated', 'internal.user_banned(uuid)', 'EXECUTE'), 'authenticated has EXECUTE on internal.user_banned');
select ok(not has_function_privilege('service_role', 'internal.user_banned(uuid)', 'EXECUTE'), 'service_role lacks EXECUTE on internal.user_banned');

select ok(not has_function_privilege('anon', 'internal.user_is_trusted(uuid)', 'EXECUTE'), 'anon lacks EXECUTE on internal.user_is_trusted');
select ok(has_function_privilege('authenticated', 'internal.user_is_trusted(uuid)', 'EXECUTE'), 'authenticated has EXECUTE on internal.user_is_trusted');
select ok(not has_function_privilege('service_role', 'internal.user_is_trusted(uuid)', 'EXECUTE'), 'service_role lacks EXECUTE on internal.user_is_trusted');

select ok(not has_function_privilege('anon', 'internal.project_js_trim(text)', 'EXECUTE'), 'anon lacks EXECUTE on internal.project_js_trim');
select ok(has_function_privilege('authenticated', 'internal.project_js_trim(text)', 'EXECUTE'), 'authenticated has EXECUTE on internal.project_js_trim');
select ok(has_function_privilege('service_role', 'internal.project_js_trim(text)', 'EXECUTE'), 'service_role has EXECUTE on internal.project_js_trim');

select ok(not has_function_privilege('anon', 'internal.valid_project_markers(jsonb)', 'EXECUTE'), 'anon lacks EXECUTE on internal.valid_project_markers');
select ok(has_function_privilege('authenticated', 'internal.valid_project_markers(jsonb)', 'EXECUTE'), 'authenticated has EXECUTE on internal.valid_project_markers');
select ok(has_function_privilege('service_role', 'internal.valid_project_markers(jsonb)', 'EXECUTE'), 'service_role has EXECUTE on internal.valid_project_markers');

select ok(not has_function_privilege('anon', 'internal.valid_project_movements(jsonb)', 'EXECUTE'), 'anon lacks EXECUTE on internal.valid_project_movements');
select ok(has_function_privilege('authenticated', 'internal.valid_project_movements(jsonb)', 'EXECUTE'), 'authenticated has EXECUTE on internal.valid_project_movements');
select ok(has_function_privilege('service_role', 'internal.valid_project_movements(jsonb)', 'EXECUTE'), 'service_role has EXECUTE on internal.valid_project_movements');

select ok(not has_function_privilege('anon', 'internal.is_duration_edit(double precision, double precision)', 'EXECUTE'), 'anon lacks EXECUTE on internal.is_duration_edit');
select ok(has_function_privilege('authenticated', 'internal.is_duration_edit(double precision, double precision)', 'EXECUTE'), 'authenticated has EXECUTE on internal.is_duration_edit');
select ok(has_function_privilege('service_role', 'internal.is_duration_edit(double precision, double precision)', 'EXECUTE'), 'service_role has EXECUTE on internal.is_duration_edit');

-- ---------------------------------------------------------------------------
-- 5. Documented client and maintainer functions stay in `public`
-- ---------------------------------------------------------------------------

select ok(has_function_privilege('anon', 'public.record_project_view(uuid)', 'EXECUTE'), 'anon keeps EXECUTE on public.record_project_view');
select ok(has_function_privilege('authenticated', 'public.record_project_view(uuid)', 'EXECUTE'), 'authenticated keeps EXECUTE on public.record_project_view');
select ok(not has_function_privilege('anon', 'public.delete_my_account()', 'EXECUTE'), 'anon lacks EXECUTE on public.delete_my_account');
select ok(has_function_privilege('authenticated', 'public.delete_my_account()', 'EXECUTE'), 'authenticated keeps EXECUTE on public.delete_my_account');
select ok(not has_function_privilege('anon', 'public.moderate_project(uuid, text, timestamptz)', 'EXECUTE'), 'anon lacks EXECUTE on public.moderate_project');
select ok(not has_function_privilege('authenticated', 'public.moderate_project(uuid, text, timestamptz)', 'EXECUTE'), 'authenticated lacks EXECUTE on public.moderate_project');
select ok(has_function_privilege('postgres', 'public.moderate_project(uuid, text, timestamptz)', 'EXECUTE'), 'postgres keeps EXECUTE on public.moderate_project');

-- ---------------------------------------------------------------------------
-- 6. Column-level SELECT on `public.projects` for `anon`
-- ---------------------------------------------------------------------------

select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select is(
  (select count(*) from (
    select id, name, recording_title, video_id, duration, created_at,
           view_count, markers, movements, naming, publication_status, visibility
    from public.projects
    where id = '20000000-0000-4000-8000-000000000201'
      and publication_status = 'published'
  ) t),
  1::bigint,
  'anon reads all granted columns on a published public project'
);

select is(
  (select count(*) from public.projects
   where id = '20000000-0000-4000-8000-000000000202'),
  0::bigint,
  'anon RLS still hides a banned owner row without a column grant on owner_id'
);

select throws_ok(
  $$select * from public.projects where id = '20000000-0000-4000-8000-000000000201'$$,
  '42501', null,
  'anon cannot select * from public.projects'
);
select throws_ok(
  $$select owner_id from public.projects where id = '20000000-0000-4000-8000-000000000201'$$,
  '42501', null,
  'anon cannot select owner_id'
);
select throws_ok(
  $$select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000201'$$,
  '42501', null,
  'anon cannot select updated_at'
);
select throws_ok(
  $$select moderation_hold from public.projects where id = '20000000-0000-4000-8000-000000000201'$$,
  '42501', null,
  'anon cannot select moderation_hold'
);

-- ---------------------------------------------------------------------------
-- 7. `authenticated` keeps full SELECT access on own and published rows
-- ---------------------------------------------------------------------------

reset role;
select set_config(
  'request.jwt.claims',
  json_build_object('sub', '10000000-0000-4000-8000-000000000201', 'role', 'authenticated', 'aud', 'authenticated')::text,
  true
);
set local role authenticated;

select is(
  (select count(*) from (
    select owner_id, updated_at, moderation_hold
    from public.projects
    where id = '20000000-0000-4000-8000-000000000203'
  ) t),
  1::bigint,
  'authenticated keeps select on owner_id, updated_at, and moderation_hold'
);

select is(
  (select count(*) from public.projects
   where id = '20000000-0000-4000-8000-000000000202'),
  0::bigint,
  'authenticated RLS still hides a banned owner''s published public project'
);

-- ---------------------------------------------------------------------------
-- 8. `service_role` still resolves CHECK constraints and stamp trigger WHEN
-- ---------------------------------------------------------------------------

reset role;
select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
set local role service_role;

select lives_ok(
  $$insert into public.projects (
      id, owner_id, name, recording_title, video_id, duration,
      markers, movements, visibility, publication_status
    )
    values (
      '20000000-0000-4000-8000-000000000204',
      '10000000-0000-4000-8000-000000000201',
      'Service row',
      'Recording S',
      'vid00000204',
      100,
      '[{"id":"m1","time":10,"aliases":["A"],"createdAt":1}]'::jsonb,
      '[{"id":"mv1","name":"I","start":0}]'::jsonb,
      'public',
      'pending'
    )$$,
  'service_role insert passes internal check constraints'
);

select throws_ok(
  $$insert into public.projects (
      owner_id, name, recording_title, video_id, duration,
      markers, movements, visibility, publication_status
    )
    values (
      '10000000-0000-4000-8000-000000000201',
      U&'\00A0',
      'Recording S',
      'vid00000205',
      100,
      '[]'::jsonb,
      '[]'::jsonb,
      'public',
      'pending'
    )$$,
  '23514', null,
  'service_role insert with JS-blank name is rejected by internal.project_js_trim check'
);

reset role;
update public.projects
set updated_at = now() - interval '1 hour'
where id = '20000000-0000-4000-8000-000000000204';

select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
set local role service_role;

select lives_ok(
  $$update public.projects
    set duration = 101
    where id = '20000000-0000-4000-8000-000000000204'$$,
  'service_role duration correction runs stamp trigger using internal.is_duration_edit'
);

reset role;
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000204'),
  now() - interval '1 hour',
  'service_role duration correction does not advance updated_at'
);

select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
set local role service_role;
update public.projects
set duration = 200
where id = '20000000-0000-4000-8000-000000000204';

reset role;
select is(
  (select updated_at from public.projects where id = '20000000-0000-4000-8000-000000000204'),
  now(),
  'service_role non-correction duration change advances updated_at'
);

select * from finish();

rollback;
