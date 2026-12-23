-- T141: Project row size limits and validated document shape.
--
-- Holds `public.projects` to the same document shape rules the app's parsers
-- (`src/domain/documents.ts`) enforce, plus upper bounds far above any real
-- project:
--
--   * `name`:            <= 200 characters, non-blank under JavaScript trim()
--   * `recording_title`: <= 500 characters, non-blank under JavaScript trim()
--   * `markers`:         <= 2,000 entries and <= 512 KB (524,288 B) as text;
--                        array of objects {id, time, aliases, createdAt} with
--                        unique string ids, finite time >= 0, finite createdAt,
--                        and non-blank aliases <= 16 characters
--   * `movements`:       <= 200 entries and <= 64 KB (65,536 B) as text;
--                        array of objects {id, name, start} with unique string
--                        ids, non-blank string names, and strictly increasing
--                        finite starts >= 0
--
-- Extra keys on marker and movement objects are allowed. Alias uniqueness stays
-- the app's rule because letter-case folding differs between JS and Postgres.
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
-- with ws as (
--   select U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF' as chars
-- ),
-- array_markers as materialized (
--   select p.id, p.markers
--   from public.projects p
--   where case
--     when octet_length(p.markers::text) > 524288 then false
--     when jsonb_typeof(p.markers) <> 'array' then false
--     else jsonb_array_length(p.markers) <= 2000
--   end
-- ),
-- array_movements as materialized (
--   select p.id, p.movements
--   from public.projects p
--   where case
--     when octet_length(p.movements::text) > 65536 then false
--     when jsonb_typeof(p.movements) <> 'array' then false
--     else jsonb_array_length(p.movements) <= 200
--   end
-- ),
-- violations as (
--   select p.id, 'name_length' as rule
--   from public.projects p
--   where char_length(p.name) > 200
--
--   union all
--   select p.id, 'name_non_blank' as rule
--   from public.projects p, ws
--   where btrim(p.name, ws.chars) = ''
--
--   union all
--   select p.id, 'recording_title_length' as rule
--   from public.projects p
--   where char_length(p.recording_title) > 500
--
--   union all
--   select p.id, 'recording_title_non_blank' as rule
--   from public.projects p, ws
--   where btrim(p.recording_title, ws.chars) = ''
--
--   union all
--   select p.id, 'markers_size_or_type' as rule
--   from public.projects p
--   where case
--     when octet_length(p.markers::text) > 524288 then true
--     when jsonb_typeof(p.markers) <> 'array' then true
--     else jsonb_array_length(p.markers) > 2000
--   end
--
--   union all
--   select m.id, 'markers_shape' as rule
--   from array_markers m, ws
--   where exists (
--       select 1
--       from jsonb_array_elements(m.markers) as elem
--       where case
--         when jsonb_typeof(elem) <> 'object' then true
--         when jsonb_typeof(elem -> 'id') is distinct from 'string' then true
--         when case
--           when jsonb_typeof(elem -> 'time') = 'number' then
--             not ((elem -> 'time')::numeric >= 0 and (elem -> 'time')::numeric <= 1e15)
--           else true
--         end then true
--         when case
--           when jsonb_typeof(elem -> 'createdAt') = 'number' then
--             not ((elem -> 'createdAt')::numeric >= -1e15 and (elem -> 'createdAt')::numeric <= 1e15)
--           else true
--         end then true
--         when jsonb_typeof(elem -> 'aliases') is distinct from 'array' then true
--         else false
--       end
--     )
--     or exists (
--       select 1
--       from jsonb_array_elements(m.markers) as elem,
--            lateral jsonb_array_elements(
--              case when jsonb_typeof(elem) = 'object' and jsonb_typeof(elem -> 'aliases') = 'array'
--                then elem -> 'aliases' else '[]'::jsonb end
--            ) as a
--       where case
--         when jsonb_typeof(a) <> 'string' then true
--         else char_length(btrim(a #>> '{}', ws.chars)) not between 1 and 16
--       end
--     )
--     or (
--       select count(distinct case when jsonb_typeof(elem) = 'object' and jsonb_typeof(elem -> 'id') = 'string' then elem ->> 'id' end)
--       from jsonb_array_elements(m.markers) as elem
--     ) <> jsonb_array_length(m.markers)
--
--   union all
--   select p.id, 'movements_size_or_type' as rule
--   from public.projects p
--   where case
--     when octet_length(p.movements::text) > 65536 then true
--     when jsonb_typeof(p.movements) <> 'array' then true
--     else jsonb_array_length(p.movements) > 200
--   end
--
--   union all
--   select m.id, 'movements_shape' as rule
--   from array_movements m, ws
--   where exists (
--       select 1
--       from jsonb_array_elements(m.movements) as elem
--       where case
--         when jsonb_typeof(elem) <> 'object' then true
--         when jsonb_typeof(elem -> 'id') is distinct from 'string' then true
--         when case
--           when jsonb_typeof(elem -> 'name') = 'string' then
--             btrim(elem ->> 'name', ws.chars) = ''
--           else true
--         end then true
--         when case
--           when jsonb_typeof(elem -> 'start') = 'number' then
--             not ((elem -> 'start')::numeric >= 0 and (elem -> 'start')::numeric <= 1e15)
--           else true
--         end then true
--         else false
--       end
--     )
--     or (
--       select count(distinct case when jsonb_typeof(elem) = 'object' and jsonb_typeof(elem -> 'id') = 'string' then elem ->> 'id' end)
--       from jsonb_array_elements(m.movements) as elem
--     ) <> jsonb_array_length(m.movements)
--     or exists (
--       select 1
--       from (
--         select
--           case when jsonb_typeof(elem) = 'object' and jsonb_typeof(elem -> 'start') = 'number'
--             then (elem -> 'start')::numeric end as s,
--           lag(
--             case when jsonb_typeof(elem) = 'object' and jsonb_typeof(elem -> 'start') = 'number'
--               then (elem -> 'start')::numeric end
--           ) over (order by ord) as prev_s
--         from jsonb_array_elements(m.movements) with ordinality as t(elem, ord)
--       ) ordered
--       where prev_s is not null and s is not null and s <= prev_s
--     )
-- )
-- select id, array_agg(rule order by rule) as broken_rules
-- from violations
-- group by id
-- order by id;
-- ---------------------------------------------------------------------------

-- 1. Locale-independent JavaScript `String.prototype.trim()` helper.
--    Postgres `btrim(x)` removes ASCII spaces only, and `\s` depends on locale;
--    spelling out ECMAScript WhiteSpace + LineTerminator matches JS `trim()`.
create or replace function public.project_js_trim(p_text text)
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

-- 2. Validates the `markers` jsonb document.
--    Checks uncompressed text byte size before walking elements so oversized
--    documents are refused cheaply, and guards every cast with CASE +
--    jsonb_typeof so malformed JSON returns false instead of raising.
create or replace function public.valid_project_markers(p_markers jsonb)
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
      else char_length(public.project_js_trim(alias_elem #>> '{}')) not between 1 and 16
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

-- 3. Validates the `movements` jsonb document.
create or replace function public.valid_project_movements(p_movements jsonb)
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
          public.project_js_trim(elem ->> 'name') = ''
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

-- Explicit execute grants by role (Supabase grants EXECUTE to anon and
-- authenticated by default; a revoke from public alone does not undo that).
-- CHECK constraints run as the writing role, so authenticated and service_role
-- receive EXECUTE while anon does not.
revoke execute on function public.project_js_trim(text) from public, anon, authenticated;
grant execute on function public.project_js_trim(text) to authenticated, service_role;

revoke execute on function public.valid_project_markers(jsonb) from public, anon, authenticated;
grant execute on function public.valid_project_markers(jsonb) to authenticated, service_role;

revoke execute on function public.valid_project_movements(jsonb) from public, anon, authenticated;
grant execute on function public.valid_project_movements(jsonb) to authenticated, service_role;

-- 4. Add constraints NOT VALID so new writes are enforced immediately without
--    scanning or failing partway through on pre-existing rows.
alter table public.projects
  add constraint projects_name_length_check
    check (char_length(name) <= 200) not valid,
  add constraint projects_name_non_blank_check
    check (public.project_js_trim(name) <> '') not valid,
  add constraint projects_recording_title_length_check
    check (char_length(recording_title) <= 500) not valid,
  add constraint projects_recording_title_non_blank_check
    check (public.project_js_trim(recording_title) <> '') not valid,
  add constraint projects_markers_valid_check
    check (public.valid_project_markers(markers)) not valid,
  add constraint projects_movements_valid_check
    check (public.valid_project_movements(movements)) not valid;

-- 5. Validate existing rows as a separate final step.
alter table public.projects validate constraint projects_name_length_check;
alter table public.projects validate constraint projects_name_non_blank_check;
alter table public.projects validate constraint projects_recording_title_length_check;
alter table public.projects validate constraint projects_recording_title_non_blank_check;
alter table public.projects validate constraint projects_markers_valid_check;
alter table public.projects validate constraint projects_movements_valid_check;
