-- T143: Validate duration bounds and distinguish corrections from edits.
--
-- A bare project starts with `duration = 0`, and the app writes the measured
-- recording length back once the player loads. That write stays exempt from
-- review and from moving `updated_at` only when it is a small correction:
--
--   * `duration` is bounded to [0, 86400] seconds (24 hours), beside the
--     baseline's lower bound and finiteness check.
--   * A change is a correction when the stored value is 0, or when old and new
--     differ by at most 2 seconds.
--   * Any other change to `duration` counts as a content edit: it follows the
--     same review rules as a name change (respecting `moderation_hold`) and
--     moves `updated_at`.
--   * When a correction and a content edit land in the same write, the edit's
--     rules apply.
--
-- One shared helper (`public.is_duration_edit`) drives both
-- `projects_review_edits` and `projects_set_updated_at` so the two conditions
-- cannot drift apart.
--
-- ---------------------------------------------------------------------------
-- PRE-CHECK QUERY (run read-only BEFORE applying this migration)
-- ---------------------------------------------------------------------------
-- Constraints are added NOT VALID so new writes are guarded immediately and
-- validation of existing rows happens as a separate final step. Note that
-- NOT VALID constraints still apply to any subsequent UPDATE on an existing
-- row (including `record_project_view`), so fix any rows reported below before
-- applying this migration to a database with existing data.
--
-- select id, duration
-- from public.projects
-- where duration > 86400
-- order by id;
-- ---------------------------------------------------------------------------

-- 1. Hold new writes to the 24-hour upper bound immediately.
alter table public.projects
  add constraint projects_duration_max_check
    check (duration <= 86400) not valid;

-- 2. Shared predicate distinguishing a duration edit from a correction.
--    Returns true when `duration` changed from a non-zero value by more than
--    2 seconds. Matches the client's 2-second correction tolerance (T122).
create or replace function public.is_duration_edit(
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

-- Explicit execute grants by role (Supabase grants EXECUTE to anon and
-- authenticated by default; a revoke from public alone does not undo that).
-- Both triggers run as the writing role (`authenticated`, `service_role`, or
-- `postgres` for SECURITY DEFINER helpers such as `record_project_view`).
revoke execute on function public.is_duration_edit(double precision, double precision)
  from public, anon, authenticated;
grant execute on function public.is_duration_edit(double precision, double precision)
  to authenticated, service_role;

-- 3. Redefine `projects_review_edits` from its latest definition
--    (20261224000000_moderation_hold_and_version.sql) so a non-correction
--    duration change goes through the same review rules as a content edit.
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
      when not v_held and public.user_is_trusted(new.owner_id) then 'published'
      else 'pending'
    end;
    return new;
  end if;

  content_changed :=
    new.name is distinct from old.name
    or new.markers is distinct from old.markers
    or new.movements is distinct from old.movements
    or public.is_duration_edit(old.duration, new.duration);

  if old.publication_status = 'published' then
    if v_held or (content_changed and not public.user_is_trusted(new.owner_id)) then
      new.publication_status = 'pending';
    end if;
    return new;
  end if;

  if old.publication_status = 'rejected' then
    if content_changed then
      new.publication_status = case
        when not v_held and public.user_is_trusted(new.owner_id) then 'published'
        else 'pending'
      end;
    end if;
  end if;

  return new;
end;
$$;

-- 4. Redefine `projects_set_updated_at` from its latest definition
--    (20261129000000_persist_measured_duration.sql) so a non-correction
--    duration change advances `updated_at`, while corrections stay silent.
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
    or public.is_duration_edit(old.duration, new.duration)
  )
  execute function public.set_updated_at();

-- 5. Validate existing rows as a separate final step.
alter table public.projects validate constraint projects_duration_max_check;
