-- T144: Move internal helper functions out of `public` and narrow `anon` reads.
--
-- DEPLOYMENT ORDER: The client containing #283 (T124) must be live before this
-- migration is applied. Signed-out reads lose table-wide `SELECT` on
-- `public.projects` below, so any client issuing `select=*` while signed out
-- will fail until T124 is deployed.
--
-- What moves to the unexposed `internal` schema (not listed in PostgREST's
-- `[api] schemas`):
--   * `user_banned(uuid)`               — RLS policies and `projects_gate_writes`
--   * `user_is_trusted(uuid)`           — `projects_gate_writes`, `projects_review_edits`
--   * `project_js_trim(text)`           — CHECK constraints and document validators
--   * `valid_project_markers(jsonb)`    — `projects_markers_valid_check`
--   * `valid_project_movements(jsonb)`  — `projects_movements_valid_check`
--   * `is_duration_edit(float8, float8)`— `projects_review_edits`, `projects_set_updated_at`
--
-- What stays in `public`:
--   * `record_project_view(uuid)`       — called by the app (anon, authenticated)
--   * `delete_my_account()`             — called by the app (authenticated)
--   * `moderate_project(uuid, text, timestamptz)` — documented maintainer SQL
--   * `set_updated_at()`, `projects_gate_writes()`, `projects_review_edits()`
--     — trigger functions (`returns trigger`), not exposed by PostgREST.
--
-- Because default privileges differ between hosted and local Supabase, every
-- grant and revoke on the new schema and functions is stated explicitly by role.

-- 1. Unexposed schema for internal helpers.
create schema internal;

revoke all on schema internal from public, anon, authenticated, service_role;
grant usage on schema internal to anon, authenticated, service_role;

-- 2. Recreate every internal helper in `internal` from its latest definition.

-- From 20260917000000_init.sql
create or replace function internal.user_banned(p_owner_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.banned_users
    where id = p_owner_id and banned_at is not null
  );
$$;

-- From 20260917000000_init.sql
create or replace function internal.user_is_trusted(p_owner_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select count(*) >= 3
  from public.projects
  where owner_id = p_owner_id
    and visibility = 'public'
    and publication_status = 'published';
$$;

-- From 20261223000000_project_row_limits.sql
create or replace function internal.project_js_trim(p_text text)
returns text
language sql
immutable
strict
set search_path = public
as $$
  select btrim(
    p_text,
    U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'
  );
$$;

-- From 20261223000000_project_row_limits.sql
create or replace function internal.valid_project_markers(p_markers jsonb)
returns boolean
language plpgsql
immutable
set search_path = public
as $$
declare
  v_count integer;
  v_distinct_ids integer;
begin
  if p_markers is null then
    return false;
  end if;

  if octet_length(p_markers::text) > 524288 then
    return false;
  end if;

  if jsonb_typeof(p_markers) <> 'array' then
    return false;
  end if;

  v_count := jsonb_array_length(p_markers);
  if v_count > 2000 then
    return false;
  end if;

  if v_count = 0 then
    return true;
  end if;

  -- Pass 1: every entry is an object with string id, finite non-negative time
  -- (<= 1e15), finite createdAt (abs <= 1e15), and an array aliases field.
  if exists (
    select 1
    from jsonb_array_elements(p_markers) as elem
    where case
      when jsonb_typeof(elem) <> 'object' then true
      when jsonb_typeof(elem -> 'id') is distinct from 'string' then true
      when case
        when jsonb_typeof(elem -> 'time') = 'number' then
          not ((elem -> 'time')::numeric >= 0 and (elem -> 'time')::numeric <= 1e15)
        else true
      end then true
      when case
        when jsonb_typeof(elem -> 'createdAt') = 'number' then
          not ((elem -> 'createdAt')::numeric >= -1e15 and (elem -> 'createdAt')::numeric <= 1e15)
        else true
      end then true
      when jsonb_typeof(elem -> 'aliases') is distinct from 'array' then true
      else false
    end
  ) then
    return false;
  end if;

  -- Pass 2: every alias is a non-blank string of at most 16 characters after
  -- JS trimming. Safe because Pass 1 established every `aliases` is an array.
  if exists (
    select 1
    from jsonb_array_elements(p_markers) as elem,
         lateral jsonb_array_elements(elem -> 'aliases') as alias_elem
    where case
      when jsonb_typeof(alias_elem) <> 'string' then true
      else char_length(internal.project_js_trim(alias_elem #>> '{}')) not between 1 and 16
    end
  ) then
    return false;
  end if;

  -- Pass 3: marker ids are unique within the document.
  select count(distinct elem ->> 'id')
  into v_distinct_ids
  from jsonb_array_elements(p_markers) as elem;

  return v_distinct_ids = v_count;
end;
$$;

-- From 20261223000000_project_row_limits.sql
create or replace function internal.valid_project_movements(p_movements jsonb)
returns boolean
language plpgsql
immutable
set search_path = public
as $$
declare
  v_count integer;
  v_distinct_ids integer;
begin
  if p_movements is null then
    return false;
  end if;

  if octet_length(p_movements::text) > 65536 then
    return false;
  end if;

  if jsonb_typeof(p_movements) <> 'array' then
    return false;
  end if;

  v_count := jsonb_array_length(p_movements);
  if v_count > 200 then
    return false;
  end if;

  if v_count = 0 then
    return true;
  end if;

  -- Pass 1: every entry is an object with string id, non-blank string name,
  -- and finite non-negative start (<= 1e15).
  if exists (
    select 1
    from jsonb_array_elements(p_movements) as elem
    where case
      when jsonb_typeof(elem) <> 'object' then true
      when jsonb_typeof(elem -> 'id') is distinct from 'string' then true
      when case
        when jsonb_typeof(elem -> 'name') = 'string' then
          internal.project_js_trim(elem ->> 'name') = ''
        else true
      end then true
      when case
        when jsonb_typeof(elem -> 'start') = 'number' then
          not ((elem -> 'start')::numeric >= 0 and (elem -> 'start')::numeric <= 1e15)
        else true
      end then true
      else false
    end
  ) then
    return false;
  end if;

  -- Pass 2: movement ids are unique within the document.
  select count(distinct elem ->> 'id')
  into v_distinct_ids
  from jsonb_array_elements(p_movements) as elem;

  if v_distinct_ids <> v_count then
    return false;
  end if;

  -- Pass 3: starts strictly increase in array order.
  if exists (
    select 1
    from (
      select
        (elem -> 'start')::numeric as start_val,
        lag((elem -> 'start')::numeric) over (order by ord) as prev_start
      from jsonb_array_elements(p_movements) with ordinality as t(elem, ord)
    ) ordered
    where prev_start is not null and start_val <= prev_start
  ) then
    return false;
  end if;

  return true;
end;
$$;

-- From 20261225000000_check_duration_correction.sql
create or replace function internal.is_duration_edit(
  p_old double precision,
  p_new double precision
)
returns boolean
language sql
immutable
set search_path = public
as $$
  select p_new is distinct from p_old
    and p_old is distinct from 0::double precision
    and (
      p_old is null
      or p_new is null
      or abs(p_new - p_old) > 2
    );
$$;

-- 3. Explicit EXECUTE grants by role.
--    * `user_banned`: both SELECT policies run it (anon, authenticated).
--    * `user_is_trusted`: triggers run it only for authenticated.
--    * CHECK and stamp-trigger helpers: run as the writing role
--      (authenticated, service_role; postgres owns them for SECURITY DEFINER
--      functions such as `record_project_view`).

revoke execute on function internal.user_banned(uuid)
  from public, anon, authenticated, service_role;
grant execute on function internal.user_banned(uuid)
  to anon, authenticated;

revoke execute on function internal.user_is_trusted(uuid)
  from public, anon, authenticated, service_role;
grant execute on function internal.user_is_trusted(uuid)
  to authenticated;

revoke execute on function internal.project_js_trim(text)
  from public, anon, authenticated, service_role;
grant execute on function internal.project_js_trim(text)
  to authenticated, service_role;

revoke execute on function internal.valid_project_markers(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function internal.valid_project_markers(jsonb)
  to authenticated, service_role;

revoke execute on function internal.valid_project_movements(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function internal.valid_project_movements(jsonb)
  to authenticated, service_role;

revoke execute on function internal.is_duration_edit(double precision, double precision)
  from public, anon, authenticated, service_role;
grant execute on function internal.is_duration_edit(double precision, double precision)
  to authenticated, service_role;

-- 4. Recreate both SELECT policies against `internal.user_banned`.

drop policy "Published public projects are readable by anyone" on public.projects;
create policy "Published public projects are readable by anyone"
  on public.projects for select
  to anon
  using (
    visibility = 'public'
    and publication_status = 'published'
    and not internal.user_banned(owner_id)
  );

drop policy "Users read their own and published public projects" on public.projects;
create policy "Users read their own and published public projects"
  on public.projects for select
  to authenticated
  using (
    (visibility = 'public'
      and publication_status = 'published'
      and not internal.user_banned(owner_id))
    or owner_id = auth.uid()
  );

-- 5. Redefine trigger functions and the stamp trigger's WHEN clause from their
--    latest definitions against `internal.*`.

-- From 20260917000000_init.sql
create or replace function public.projects_gate_writes()
returns trigger
language plpgsql
as $$
begin
  if current_user <> 'authenticated' then
    return new;
  end if;

  -- Private writes bypass the moderation gate.
  if new.visibility = 'private' then
    return new;
  end if;

  -- Public writes from a banned owner are refused; their private projects
  -- keep saving (the check above already passed them through).
  if internal.user_banned(new.owner_id) then
    raise exception 'BANNED: This account is suspended from publishing public projects.';
  end if;

  -- The escape valve: a trusted owner's new public project publishes
  -- immediately. Unconditional — many public projects per recording are
  -- allowed, so there is no published-per-video guard, and the submission
  -- rate limit is gone.
  if tg_op = 'INSERT' then
    if internal.user_is_trusted(new.owner_id) then
      new.publication_status = 'published';
    end if;
  end if;

  return new;
end;
$$;

-- From 20261225000000_check_duration_correction.sql
create or replace function public.projects_review_edits()
returns trigger
language plpgsql
as $$
declare
  content_changed boolean;
  v_held boolean;
begin
  if current_user <> 'authenticated' then
    return new;
  end if;

  -- Private projects bypass the gate; their status is meaningless.
  -- `moderation_hold` is untouched so the hold survives a private round trip.
  if new.visibility = 'private' then
    return new;
  end if;

  v_held := old.moderation_hold or new.moderation_hold;

  -- A private project made public is a new submission. A held project enters
  -- as pending even when its owner is trusted.
  if old.visibility = 'private' and new.visibility = 'public' then
    new.publication_status = case
      when not v_held and internal.user_is_trusted(new.owner_id) then 'published'
      else 'pending'
    end;
    return new;
  end if;

  content_changed :=
    new.name is distinct from old.name
    or new.markers is distinct from old.markers
    or new.movements is distinct from old.movements
    or internal.is_duration_edit(old.duration, new.duration);

  if old.publication_status = 'published' then
    if v_held or (content_changed and not internal.user_is_trusted(new.owner_id)) then
      new.publication_status = 'pending';
    end if;
    return new;
  end if;

  if old.publication_status = 'rejected' then
    if content_changed then
      new.publication_status = case
        when not v_held and internal.user_is_trusted(new.owner_id) then 'published'
        else 'pending'
      end;
    end if;
  end if;

  return new;
end;
$$;

-- From 20261225000000_check_duration_correction.sql
create or replace trigger projects_set_updated_at
  before update on public.projects
  for each row
  when (
    old.name is distinct from new.name
    or old.markers is distinct from new.markers
    or old.movements is distinct from new.movements
    or old.visibility is distinct from new.visibility
    or old.naming is distinct from new.naming
    or old.publication_status is distinct from new.publication_status
    or internal.is_duration_edit(old.duration, new.duration)
  )
  execute function public.set_updated_at();

-- 6. Recreate CHECK constraints that call the moved helpers, preserving their
--    exact names (mapped in src/projects/errors.ts).

alter table public.projects
  drop constraint projects_name_non_blank_check,
  drop constraint projects_recording_title_non_blank_check,
  drop constraint projects_markers_valid_check,
  drop constraint projects_movements_valid_check,
  add constraint projects_name_non_blank_check
    check (internal.project_js_trim(name) <> '') not valid,
  add constraint projects_recording_title_non_blank_check
    check (internal.project_js_trim(recording_title) <> '') not valid,
  add constraint projects_markers_valid_check
    check (internal.valid_project_markers(markers)) not valid,
  add constraint projects_movements_valid_check
    check (internal.valid_project_movements(movements)) not valid;

alter table public.projects validate constraint projects_name_non_blank_check;
alter table public.projects validate constraint projects_recording_title_non_blank_check;
alter table public.projects validate constraint projects_markers_valid_check;
alter table public.projects validate constraint projects_movements_valid_check;

-- 7. Drop the `public` copies WITHOUT CASCADE so any missed dependency fails
--    loudly at migration time.

drop function public.user_banned(uuid);
drop function public.user_is_trusted(uuid);
drop function public.valid_project_markers(jsonb);
drop function public.valid_project_movements(jsonb);
drop function public.project_js_trim(text);
drop function public.is_duration_edit(double precision, double precision);

-- 8. Narrow anonymous reads on `public.projects` to the columns in
--    `LIST_SELECT`, `DETAIL_SELECT`, query filters (`publication_status`,
--    `video_id`, `id`), and the policy predicates (`visibility`).
--    `authenticated` keeps its table-wide SELECT.

revoke select on public.projects from anon;
grant select (
  id,
  name,
  recording_title,
  video_id,
  duration,
  created_at,
  view_count,
  markers,
  movements,
  naming,
  publication_status,
  visibility
) on public.projects to anon;
