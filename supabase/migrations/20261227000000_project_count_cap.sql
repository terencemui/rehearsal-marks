-- T145: Cap the number of projects one User can hold.
--
-- The row limits (T141) bound the size of a project but not how many an account
-- can create. A User may hold at most 200 projects, counted across both
-- visibilities and every publication status.
--
-- The message prefix `PROJECT_LIMIT` is matched by the client
-- (src/projects/errors.ts) to explain the refusal. An older client shows its
-- generic create failure instead, so deployment order does not matter.
--
-- Only inserts are checked: an account already over the cap keeps every project
-- and can still edit and delete them. Maintainer and service writes are exempt.

create or replace function public.projects_limit_count()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user <> 'authenticated' then
    return new;
  end if;

  -- Creates by one owner take turns, so two at once cannot both count 199.
  -- Held until the transaction ends; other owners are unaffected.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('projects_limit_count:' || new.owner_id::text, 0)
  );

  if (select count(*) from public.projects where owner_id = new.owner_id) >= 200 then
    raise exception 'PROJECT_LIMIT: An account can hold at most 200 projects.';
  end if;

  return new;
end;
$$;

revoke execute on function public.projects_limit_count()
  from public, anon, authenticated, service_role;

create trigger projects_limit_count
  before insert on public.projects
  for each row execute function public.projects_limit_count();
