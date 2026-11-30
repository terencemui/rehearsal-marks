-- A bare project's duration stays 0 forever: oEmbed never reports it at
-- creation (T51), the embed corrects the in-memory copy once the recording
-- loads, and the client has deliberately never had a grant to write that
-- correction back — PATCHing it would have hit the review-edit trigger below,
-- which is row-level, not column-aware, and would have silently returned a
-- published public project to pending for a load no owner asked for (see
-- src/projects/autosave.ts). That left the gallery's duration badge, and
-- every project's stored duration, permanently 0:00.
--
-- This grants the column and teaches `projects_review_edits` to tell a
-- duration-only write apart from an owner's edit: only a change to the
-- project's own content — name, markers, or movements — moves a project
-- through the queue. `projects_gate_writes` is untouched; it only ever acts on
-- insert, where a bare project's duration is always the client-supplied 0.

grant update (duration) on public.projects to authenticated;

create or replace function public.projects_review_edits()
returns trigger
language plpgsql
as $$
declare
  content_changed boolean;
begin
  if current_user <> 'authenticated' then
    return new;
  end if;

  -- Private projects bypass the gate; their status is meaningless.
  if new.visibility = 'private' then
    return new;
  end if;

  -- A private project made public is a new submission.
  if old.visibility = 'private' and new.visibility = 'public' then
    new.publication_status = case
      when public.user_is_trusted(new.owner_id) then 'published'
      else 'pending'
    end;
    return new;
  end if;

  content_changed :=
    new.name is distinct from old.name
    or new.markers is distinct from old.markers
    or new.movements is distinct from old.movements;

  if old.publication_status = 'published' then
    if content_changed and not public.user_is_trusted(new.owner_id) then
      new.publication_status = 'pending';
    end if;
    return new;
  end if;

  if old.publication_status = 'rejected' then
    if content_changed then
      new.publication_status = case
        when public.user_is_trusted(new.owner_id) then 'published'
        else 'pending'
      end;
    end if;
  end if;

  return new;
end;
$$;

-- A duration correction is not an edit either, so it must not bump
-- `updated_at` on its own — that would reorder "My Projects" (sorted by it)
-- and nudge a card's gallery age, just from opening a video. The T101
-- migration already excluded `view_count` from the stamp the same way; this
-- generalizes that trigger's WHEN clause to a positive list of the columns an
-- owner's or maintainer's own actions actually write, so it stays correct
-- even when a real edit and a duration correction land in the same write (a
-- rename debounced together with the embed's first duration report, say) —
-- an exclusion-by-negation of both columns would wrongly skip the stamp then.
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
  )
  execute function public.set_updated_at();
