-- T142: A maintainer's unpublish holds, and publishing names the version reviewed.
--
-- Two hardening steps for the moderation workflow (ADR-0006):
--
--   1. Hold: `unpublish` sets `moderation_hold = true` on the project row;
--      `publish` clears it; `reject` leaves it unchanged. While held, no write
--      by the owner (`authenticated`) can make the project `published`, whether
--      the owner is trusted, toggles visibility private -> public, combines
--      visibility with content edits, or edits after a `reject`. No client role
--      holds an insert or update grant on `moderation_hold`.
--   2. Version: `moderate_project` replaces the two-argument signature with a
--      three-argument form taking `p_expected_updated_at timestamptz default null`.
--      `publish` requires that timestamp at full microsecond precision and
--      checks it inside the same `UPDATE`. `reject` and `unpublish` do not
--      require it.
--
-- Existing rows start without a hold, projects unpublished earlier included.
-- See "The moderation hold" in docs/maintainer-projects.md for placing one by
-- hand on those right after applying this file.

-- 1. Project-level hold flag. Excluded from every client insert/update grant
--    (authenticated has column-level grants only; anon has none). Table-wide
--    select remains unchanged, matching `publication_status`.
alter table public.projects
  add column moderation_hold boolean not null default false;

-- 2. Redefine `projects_review_edits` from its latest definition
--    (20261129000000_persist_measured_duration.sql) so every path that can
--    set `published` for a trusted owner respects `moderation_hold`.
--    `projects_gate_writes` acts on INSERT only (where `moderation_hold`
--    defaults to false and cannot be client-supplied) and stays unchanged.
--    `projects_set_updated_at` already stamps edits to name, markers,
--    movements, visibility, naming, and publication_status (and skips
--    duration-only and view-count updates), so it stays unchanged too.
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
    or new.movements is distinct from old.movements;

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

-- 3. Replace the two-argument `moderate_project(uuid, text)` with the
--    version-checked three-argument form. Dropping the old signature prevents
--    overloads and habit calls; the default null keeps two-argument calls
--    working for `reject` and `unpublish` while `publish` refuses a null
--    version with a message naming the new argument.
drop function public.moderate_project(uuid, text);

create function public.moderate_project(
  p_row_id uuid,
  p_action text,
  p_expected_updated_at timestamptz default null
)
returns public.projects
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.projects;
begin
  case p_action
    when 'publish' then
      if p_expected_updated_at is null then
        raise exception
          'Cannot publish without p_expected_updated_at — pass the updated_at timestamp you reviewed (e.g. moderate_project(id, ''publish'', updated_at)).';
      end if;

      update public.projects
      set publication_status = 'published',
          moderation_hold = false
      where id = p_row_id
        and visibility = 'public'
        and publication_status in ('pending', 'rejected')
        and updated_at = p_expected_updated_at
      returning * into v_row;

      if not found then
        if exists (
          select 1
          from public.projects
          where id = p_row_id
            and visibility = 'public'
            and publication_status in ('pending', 'rejected')
        ) then
          raise exception
            'Cannot publish: project % changed since it was reviewed. Review the current version and try again.',
            p_row_id;
        end if;
        raise exception
          'Cannot publish: no pending or rejected public project with id %',
          p_row_id;
      end if;
    when 'reject' then
      update public.projects
      set publication_status = 'rejected'
      where id = p_row_id
        and visibility = 'public'
        and publication_status = 'pending'
      returning * into v_row;
      if not found then
        raise exception 'Cannot reject: no pending public project with id %', p_row_id;
      end if;
    when 'unpublish' then
      update public.projects
      set publication_status = 'pending',
          moderation_hold = true
      where id = p_row_id
        and visibility = 'public'
        and publication_status = 'published'
      returning * into v_row;
      if not found then
        raise exception 'Cannot unpublish: no published public project with id %', p_row_id;
      end if;
    else
      raise exception
        'Unknown moderation action "%" — use publish, reject, or unpublish.', p_action;
  end case;
  return v_row;
end;
$$;

-- Supabase's default privileges grant EXECUTE on every new function in `public`
-- to `anon` and `authenticated`, and revoking from `public` alone does not undo
-- those role grants (see 20261021000000_client_execute_grants.sql). Naming all
-- three leaves only the same roles that could call the old signature
-- (`postgres`, plus `service_role` in environments whose default privileges
-- grant it).
revoke execute on function public.moderate_project(uuid, text, timestamptz)
  from public, anon, authenticated;
