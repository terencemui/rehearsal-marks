import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BANNED_PREFIX,
  MAX_PROJECTS_PER_USER,
  PROJECT_LIMIT_PREFIX,
  PROJECT_ROW_CHECK_CONSTRAINTS,
} from './errors';

/** The repo-root-relative baseline migration, checked like a consumer would check it. */
const migrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20260917000000_init.sql',
);

/** The T72 naming migration — the first migration after the squashed baseline. */
const namingMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261001000000_project_naming.sql',
);

/** The T82 execute-grant migration — closes the browser's path to moderation. */
const grantsMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261021000000_client_execute_grants.sql',
);

/** The T101 view-count migration — the column, its one writer, and who may call it. */
const viewsMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261028000000_project_views.sql',
);

/** The duration-persistence migration — the grant and the review trigger it redefines. */
const durationMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261129000000_persist_measured_duration.sql',
);

/** The T141 row-limits migration — size limits, shape checks, and pre-check query. */
const rowLimitsMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261223000000_project_row_limits.sql',
);

/** The T142 moderation hold and versioned publish migration. */
const moderationHoldMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261224000000_moderation_hold_and_version.sql',
);

/** The T143 duration bounds and correction-vs-edit migration. */
const durationCheckMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261225000000_check_duration_correction.sql',
);

/** The T144 internal-schema and anon column-grant migration. */
const internalSchemaMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261226000000_internal_helpers_and_anon_columns.sql',
);

const projectCapMigrationUrl = resolve(
  process.cwd(),
  'supabase/migrations/20261227000000_project_count_cap.sql',
);

/**
 * Text contracts for each migration file — what a file adds, revokes, or must
 * not contain (for instance, baseline objects a squash can lose silently, or
 * transition statements inside a migration). Behaviour across the applied
 * chain is tested against real Postgres roles in `supabase/tests/` via
 * `npm run test:db`.
 */
describe('the baseline migration', () => {
  const migration = readFileSync(migrationUrl, 'utf8');

  it('defines the projects table with every column the ticket names', () => {
    // Ownership comes from the session and cascades on account delete.
    expect(migration).toMatch(
      /owner_id uuid not null default auth\.uid\(\)[\s\S]*?references auth\.users \(id\) on delete cascade/,
    );
    // The user's editable name, distinct from the canonical, non-editable
    // recording title.
    expect(migration).toMatch(/name text not null check \(btrim\(name\) <> ''\)/);
    expect(migration).toMatch(/recording_title text not null check \(btrim\(recording_title\) <> ''\)/);
    // Recording identity, content documents, visibility, status, and stamps.
    expect(migration).toMatch(/video_id text not null check \(video_id ~ '\^\[A-Za-z0-9_-\]\{11\}\$'\)/);
    expect(migration).toMatch(/duration double precision not null/);
    expect(migration).toMatch(/markers jsonb not null/);
    expect(migration).toMatch(/movements jsonb not null default '\[]'::jsonb/);
    expect(migration).toMatch(
      /visibility text not null default 'public'\s+check \(visibility in \('public', 'private'\)\)/,
    );
    expect(migration).toMatch(
      /publication_status text not null default 'pending'\s+check \(publication_status in \('pending', 'published', 'rejected'\)\)/,
    );
    expect(migration).toMatch(/created_at timestamptz not null default now\(\)/);
    expect(migration).toMatch(/updated_at timestamptz not null default now\(\)/);
  });

  it('keeps the bans table out of every client role\'s reach', () => {
    expect(migration).toMatch(
      /create table public\.banned_users \(\s+id uuid primary key references auth\.users \(id\) on delete cascade/,
    );
    // The load-bearing revoke. Supabase's default privileges grant anon and
    // authenticated full access to every new table in `public`, so creating
    // this table without the revoke would leave the bans table readable *and*
    // writable by any client — a hole that no other assertion here would catch.
    expect(migration).toMatch(
      /revoke all on public\.banned_users from anon, authenticated;/,
    );
  });

  it('carries the objects a baseline must not silently lose', () => {
    // Both predate the projects rewrite and are named nowhere else in it, so a
    // squash that concatenated the projects migration alone would drop them.
    // set_updated_at is loud (the stamp trigger names it); delete_my_account is
    // silent — the app's delete-account path would simply stop existing.
    expect(migration).toMatch(
      /create or replace function public\.set_updated_at\(\)[\s\S]*?language plpgsql/,
    );
    expect(migration).toMatch(
      /create or replace function public\.delete_my_account\(\)[\s\S]*?security definer/,
    );
    // Its execute right is the whole reason the RPC is callable at all.
    expect(migration).toMatch(
      /revoke execute on function public\.delete_my_account\(\) from public;/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.delete_my_account\(\) to authenticated;/,
    );
  });

  it('grants service_role its access explicitly, not by inheritance', () => {
    // The client roles are bounded above; service_role is the trusted
    // server-side role — the maintainer's moderation path and the seed. Its
    // privileges have to be stated here rather than inherited from the
    // platform's default privileges, which differ between a hosted project and
    // a locally built one: a table created by `postgres` inherits defaults
    // that give service_role no DML at all. Inheriting leaves the schema
    // dependent on where it was built, and the gap is invisible until a
    // service-key script fails in one environment and not the other.
    expect(migration).toMatch(
      /grant select, insert, update, delete on public\.projects to service_role;/,
    );
    expect(migration).toMatch(
      /grant select, insert, update, delete on public\.banned_users to service_role;/,
    );
  });

  it('is a baseline, not a transition — it never names the retired world', () => {
    // A squashed baseline builds the schema from nothing, so any `drop` of a
    // schema object or `rename to` in it is a transition statement that
    // survived the squash — and would fail on a fresh database, where the
    // objects it names were never created.
    expect(migration).not.toMatch(/\bdrop\s+(table|function|policy|trigger|index)\b/i);
    expect(migration).not.toMatch(/\brename\s+to\b/i);
    // The Commons and its label sets are retired (ADR-0006); the baseline must
    // not refer to them in any form.
    expect(migration).not.toMatch(/label_sets/i);
    expect(migration).not.toMatch(/contributor/i);
  });

  it('shows anonymous readers published public projects only, banned owners excluded', () => {
    expect(migration).toMatch(
      /create policy "Published public projects are readable by anyone"[\s\S]*?visibility = 'public'\s+and publication_status = 'published'\s+and not public\.user_banned\(owner_id\)/,
    );
    // The ban check runs as its definer — a client role with no grant on the
    // bans table can still evaluate it.
    expect(migration).toMatch(/create or replace function public\.user_banned[\s\S]*?security definer/);
  });

  it('gives an owner their own projects in every status and visibility, with ownership never client-settable', () => {
    // The signed-in select spans every status and both visibilities.
    expect(migration).toMatch(
      /create policy "Users read their own and published public projects"[\s\S]*?or owner_id = auth\.uid\(\)/,
    );
    expect(migration).toMatch(/with check \(owner_id = auth\.uid\(\)\)/);

    // The client's insert carries the project's content; ownership defaults
    // to auth.uid() and status defaults to pending — neither is insertable.
    const insertGrant = migration.match(/grant insert \(([^)]*)\)[\s\S]*?on public\.projects to authenticated;/);
    expect(insertGrant?.[1]).toBe(
      'name, recording_title, video_id, duration, markers, movements, visibility',
    );
    expect(insertGrant?.[1]).not.toContain('owner_id');
    expect(insertGrant?.[1]).not.toContain('publication_status');

    // The client edits name, content, and visibility in the baseline — never
    // ownership, the recording identity, or the review status. Later
    // migrations add `naming` and `duration`.
    const updateGrant = migration.match(/grant update \(([^)]*)\)[\s\S]*?on public\.projects to authenticated;/);
    expect(updateGrant?.[1]).toBe('name, markers, movements, visibility');
    expect(updateGrant?.[1]).not.toContain('owner_id');
    expect(updateGrant?.[1]).not.toContain('publication_status');
    expect(updateGrant?.[1]).not.toContain('recording_title');
    expect(updateGrant?.[1]).not.toContain('video_id');
  });

  it('auto-publishes a trusted owner\'s new public project, with no rate limit and no published-per-video guard', () => {
    expect(migration).toMatch(/create or replace function public\.user_is_trusted[\s\S]*?security definer/);
    expect(migration).toMatch(
      /if tg_op = 'INSERT' then[\s\S]*?if public\.user_is_trusted\(new\.owner_id\) then\s+new\.publication_status = 'published';/,
    );
    // The queue's two limits are gone: no submission counter, no window, and
    // no unique index bounding one published project per video.
    expect(migration).not.toMatch(/v_recent_submissions/);
    expect(migration).not.toMatch(/interval '7 days'/);
    expect(migration).not.toMatch(/create unique index/);
  });

  it('lets private-project writes bypass the submission gate', () => {
    // The gate's first branch passes every private write through before the
    // ban check and the trusted auto-publish.
    expect(migration).toMatch(
      /if current_user <> 'authenticated' then\s+return new;[\s\S]*?if new\.visibility = 'private' then\s+return new;/,
    );
  });

  it('refuses a banned owner\'s public writes with the prefix the transport translates', () => {
    expect(migration).toMatch(/before insert or update on public\.projects/);
    expect(migration).toMatch(
      /if public\.user_banned\(new\.owner_id\) then\s+raise exception 'BANNED:/,
    );
    expect(migration).toContain(`'${BANNED_PREFIX}:`);
  });

  it('gives the maintainer a moderation surface, revoking PUBLIC in the baseline', () => {
    expect(migration).toMatch(/create or replace function public\.moderate_project[\s\S]*?security definer/);
    for (const action of ['publish', 'reject', 'unpublish']) {
      expect(migration).toContain(`when '${action}' then`);
    }
    expect(migration).toMatch(/revoke execute on function public\.moderate_project\(uuid, text\) from public;/);
  });
});

/**
 * The naming migration (T72), read the same way — as text. It is a separate
 * file from the baseline, and a separate `describe`, because a squash and a
 * migration promise different things: the baseline must build the whole schema
 * from nothing, while this one is a single correct step on top of it. The
 * baseline's own exact-string grant assertions above are untouched by it.
 *
 * Text contract for the naming migration (T72) — the column, its constraint,
 * and its grant. Execution and role behaviour are verified by `npm run test:db`.
 */
describe('the project naming migration', () => {
  const migration = readFileSync(namingMigrationUrl, 'utf8');

  it('adds the naming column with its default and its three values', () => {
    expect(migration).toMatch(
      /add column naming text not null default 'letters'\s+check \(naming in \('letters', 'numbers', 'measures'\)\)/,
    );
  });

  it('gives the client the naming update grant and nothing else', () => {
    // The setting is set through its own operation, beside visibility — the
    // same shape of grant, on the same table, to the same role.
    expect(migration).toMatch(/grant update \(naming\) on public\.projects to authenticated;/);
    // The value at creation is the column default, so the create path — the
    // insert grant and the payload it carries — is untouched.
    expect(migration).not.toMatch(/grant insert/);
    // And no wider read or delete right is granted by this file.
    expect(migration).not.toMatch(/grant (select|delete|all)/);
  });

  it('is a migration, not a baseline — it never drops or renames', () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|policy|trigger|index|column)\b/i);
    expect(migration).not.toMatch(/\brename\s+to\b/i);
  });
});

describe('the project row limits migration', () => {
  const migration = readFileSync(rowLimitsMigrationUrl, 'utf8');

  it('pins every constraint name the transport translates, added NOT VALID then validated', () => {
    for (const name of Object.values(PROJECT_ROW_CHECK_CONSTRAINTS)) {
      expect(migration).toMatch(new RegExp(`add constraint ${name}[\\s\\S]*?not valid`));
      expect(migration).toMatch(new RegExp(`validate constraint ${name};`));
    }
  });

  it('sets explicit execute grants by role on every new helper function', () => {
    for (const fn of [
      'public.project_js_trim(text)',
      'public.valid_project_markers(jsonb)',
      'public.valid_project_movements(jsonb)',
    ]) {
      const escaped = fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(migration).toMatch(
        new RegExp(`revoke execute on function ${escaped} from public, anon, authenticated;`),
      );
      expect(migration).toMatch(
        new RegExp(`grant execute on function ${escaped} to authenticated, service_role;`),
      );
    }
  });

  it('is a migration, not a baseline — it never drops or renames', () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|policy|trigger|index|column)\b/i);
    expect(migration).not.toMatch(/\brename\s+to\b/i);
  });
});

/**
 * The execute-grant migration (T82). On a hosted project Supabase's default
 * privileges grant EXECUTE on new public functions to anon and authenticated,
 * and a revoke from `public` does not remove a grant made to a role — so a
 * revoke naming only `public` leaves the moderation RPC callable from the
 * browser. These assertions name the roles, because that is the whole fix.
 */
describe('the client execute grant migration', () => {
  const migration = readFileSync(grantsMigrationUrl, 'utf8');

  it('removes every client role\'s execute right on the moderation function', () => {
    expect(migration).toMatch(
      /revoke execute on function public\.moderate_project\(uuid, text\)\s+from public, anon, authenticated;/,
    );
  });

  it('makes account deletion a signed-in surface only', () => {
    expect(migration).toMatch(
      /revoke execute on function public\.delete_my_account\(\)\s+from public, anon;/,
    );
    // authenticated keeps the baseline's explicit grant.
    expect(migration).not.toMatch(
      /revoke execute on function public\.delete_my_account\(\)[^;]*authenticated/,
    );
  });

  it('grants nothing and narrows no trusted role', () => {
    // A later edit that re-grants a client role would leave both revokes in
    // place and the suite green, so pin the absence too.
    expect(migration).not.toMatch(/^\s*grant\b/mi);
    // The maintainer's path runs as service_role or postgres.
    expect(migration).not.toMatch(/^\s*revoke[^;\n]*\b(service_role|postgres)\b/mi);
  });
});

/**
 * The view-count migration (T101). The count is public-facing data nobody may
 * write directly, so the contract is the shape of its one writer: the column,
 * the function's scope and grants, and that a view is not an edit.
 */
describe('the project views migration', () => {
  const migration = readFileSync(viewsMigrationUrl, 'utf8');

  it('adds a not-null, non-negative view_count defaulting to 0', () => {
    expect(migration).toMatch(
      /add column view_count integer not null default 0\s+check \(view_count >= 0\)/,
    );
  });

  it('grants no client role a write on the column', () => {
    expect(migration).not.toMatch(/grant (insert|update|all)/i);
  });

  it('counts only published public projects, as security definer, returning nothing', () => {
    expect(migration).toMatch(/function public\.record_project_view\(p_id uuid\)\s+returns void/);
    expect(migration).toMatch(/security definer/);
    expect(migration).toMatch(/set view_count = view_count \+ 1/);
    expect(migration).toMatch(/visibility = 'public'\s+and publication_status = 'published'/);
  });

  it('is callable by anon and authenticated, with public revoked', () => {
    expect(migration).toMatch(
      /revoke execute on function public\.record_project_view\(uuid\) from public;/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.record_project_view\(uuid\) to anon, authenticated;/,
    );
  });

  it('does not update updated_at inside record_project_view', () => {
    // The trigger's current WHEN clause lives in
    // 20261129000000_persist_measured_duration.sql (asserted below and tested
    // in supabase/tests/).
    expect(migration).not.toMatch(/updated_at\s*=/);
  });

  it('never drops or renames', () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|policy|trigger|index|column)\b/i);
    expect(migration).not.toMatch(/\brename\s+to\b/i);
  });
});

/**
 * The duration-persistence migration. The column was already in the baseline
 * (it is part of recording identity, written only at creation); this file's
 * contract is the grant that lets an owner correct the placeholder, and the
 * review trigger's redefinition that keeps that correction from moving a
 * project through the queue by itself.
 */
describe('the duration-persistence migration', () => {
  const migration = readFileSync(durationMigrationUrl, 'utf8');

  it('grants the client an update on duration, and nothing else', () => {
    expect(migration).toMatch(/grant update \(duration\) on public\.projects to authenticated;/);
    expect(migration).not.toMatch(/grant insert/);
    expect(migration).not.toMatch(/grant (select|delete|all)/);
  });

  it('moves a project through the queue only on a change to its own content', () => {
    expect(migration).toMatch(
      /content_changed :=\s+new\.name is distinct from old\.name\s+or new\.markers is distinct from old\.markers\s+or new\.movements is distinct from old\.movements;/,
    );
    expect(migration).toMatch(
      /if old\.publication_status = 'published' then\s+if content_changed and not public\.user_is_trusted\(new\.owner_id\) then\s+new\.publication_status = 'pending';/,
    );
    expect(migration).toMatch(
      /if old\.publication_status = 'rejected' then\s+if content_changed then[\s\S]*?when public\.user_is_trusted\(new\.owner_id\) then 'published'/,
    );
  });

  it('leaves the private-project bypass and the new-submission gate untouched', () => {
    expect(migration).toMatch(/if new\.visibility = 'private' then\s+return new;/);
    expect(migration).toMatch(
      /if old\.visibility = 'private' and new\.visibility = 'public' then[\s\S]*?else 'pending'/,
    );
  });

  it('does not stamp updated_at when only duration (or view_count) moves', () => {
    expect(migration).toMatch(
      /create or replace trigger projects_set_updated_at[\s\S]*?when \(\s+old\.name is distinct from new\.name\s+or old\.markers is distinct from new\.markers\s+or old\.movements is distinct from new\.movements\s+or old\.visibility is distinct from new\.visibility\s+or old\.naming is distinct from new\.naming\s+or old\.publication_status is distinct from new\.publication_status\s+\)/,
    );
  });

  it('is a migration, not a baseline — it never drops or renames', () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|policy|trigger|index|column)\b/i);
    expect(migration).not.toMatch(/\brename\s+to\b/i);
  });
});

describe('the project row limits migration', () => {
  const migration = readFileSync(rowLimitsMigrationUrl, 'utf8');

  it('pins every constraint name the transport translates, added NOT VALID then validated', () => {
    for (const name of Object.values(PROJECT_ROW_CHECK_CONSTRAINTS)) {
      expect(migration).toMatch(new RegExp(`add constraint ${name}[\\s\\S]*?not valid`));
      expect(migration).toMatch(new RegExp(`validate constraint ${name};`));
    }
  });

  it('sets explicit execute grants by role on every new helper function', () => {
    for (const fn of [
      'public.project_js_trim(text)',
      'public.valid_project_markers(jsonb)',
      'public.valid_project_movements(jsonb)',
    ]) {
      const escaped = fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(migration).toMatch(
        new RegExp(`revoke execute on function ${escaped} from public, anon, authenticated;`),
      );
      expect(migration).toMatch(
        new RegExp(`grant execute on function ${escaped} to authenticated, service_role;`),
      );
    }
  });

  it('is a migration, not a baseline — it never drops or renames', () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|policy|trigger|index|column)\b/i);
    expect(migration).not.toMatch(/\brename\s+to\b/i);
  });
});

describe('the moderation hold and version migration', () => {
  const migration = readFileSync(moderationHoldMigrationUrl, 'utf8');

  it('adds moderation_hold with default false and grants no client write access', () => {
    expect(migration).toMatch(/add column moderation_hold boolean not null default false;/);
    expect(migration).not.toMatch(/grant (insert|update|all)/i);
  });

  it('replaces the two-argument moderate_project and revokes client execute grants', () => {
    expect(migration).toMatch(/drop function public\.moderate_project\(uuid, text\);/);
    expect(migration).toMatch(
      /create function public\.moderate_project\(\s+p_row_id uuid,\s+p_action text,\s+p_expected_updated_at timestamptz default null\s+\)/,
    );
    expect(migration).toMatch(
      /revoke execute on function public\.moderate_project\(uuid, text, timestamptz\)\s+from public, anon, authenticated;/,
    );
  });

  it('guards publish with updated_at in the same UPDATE and ties hold to unpublish/publish', () => {
    expect(migration).toMatch(
      /update public\.projects\s+set publication_status = 'published',\s+moderation_hold = false[\s\S]*?and updated_at = p_expected_updated_at/,
    );
    expect(migration).toMatch(
      /when 'unpublish' then[\s\S]*?set publication_status = 'pending',\s+moderation_hold = true/,
    );
    expect(migration).toMatch(
      /when 'reject' then[\s\S]*?set publication_status = 'rejected'\s+where/,
    );
  });

  it('checks moderation_hold on every publishing branch of projects_review_edits', () => {
    expect(migration).toMatch(/v_held := old\.moderation_hold or new\.moderation_hold;/);
    expect(migration).toMatch(/when not v_held and public\.user_is_trusted\(new\.owner_id\) then 'published'/);
  });
});

describe('the duration correction check migration', () => {
  const migration = readFileSync(durationCheckMigrationUrl, 'utf8');

  it('adds the 86400s upper bound NOT VALID and validates it last', () => {
    expect(migration).toMatch(
      /add constraint projects_duration_max_check\s+check \(duration <= 86400\) not valid;/,
    );
    expect(migration).toMatch(
      /alter table public\.projects validate constraint projects_duration_max_check;\s*$/,
    );
  });

  it('defines one shared helper with explicit execute grants by role', () => {
    expect(migration).toMatch(
      /create or replace function public\.is_duration_edit\(\s+p_old double precision,\s+p_new double precision\s+\)/,
    );
    expect(migration).toMatch(
      /revoke execute on function public\.is_duration_edit\(double precision, double precision\)\s+from public, anon, authenticated;/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.is_duration_edit\(double precision, double precision\)\s+to authenticated, service_role;/,
    );
  });

  it('uses the shared helper in both the review function and the stamp trigger', () => {
    expect(migration).toMatch(
      /content_changed :=[\s\S]*?or public\.is_duration_edit\(old\.duration, new\.duration\);/,
    );
    expect(migration).toMatch(
      /create or replace trigger projects_set_updated_at[\s\S]*?or public\.is_duration_edit\(old\.duration, new\.duration\)\s+\)/,
    );
  });

  it('preserves the moderation hold checks in projects_review_edits', () => {
    expect(migration).toMatch(/v_held := old\.moderation_hold or new\.moderation_hold;/);
    expect(migration).toMatch(/when not v_held and public\.user_is_trusted\(new\.owner_id\) then 'published'/);
  });

  it('is a migration, not a baseline — it never drops or renames', () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|policy|trigger|index|column)\b/i);
    expect(migration).not.toMatch(/\brename\s+to\b/i);
  });
});

describe('the internal helpers and anon columns migration', () => {
  const migration = readFileSync(internalSchemaMigrationUrl, 'utf8');

  it('notes that the T124 client must be live before applying the migration', () => {
    expect(migration).toMatch(/#283 \(T124\) must be live before this\s+-- migration is applied/i);
  });

  it('creates the internal schema with explicit usage grants and no public privileges', () => {
    expect(migration).toMatch(/create schema internal;/);
    expect(migration).toMatch(
      /revoke all on schema internal from public, anon, authenticated, service_role;/,
    );
    expect(migration).toMatch(
      /grant usage on schema internal to anon, authenticated, service_role;/,
    );
  });

  it('sets explicit execute grants by role for every moved helper', () => {
    const expected: Array<[string, string]> = [
      ['internal.user_banned(uuid)', 'anon, authenticated'],
      ['internal.user_is_trusted(uuid)', 'authenticated'],
      ['internal.project_js_trim(text)', 'authenticated, service_role'],
      ['internal.valid_project_markers(jsonb)', 'authenticated, service_role'],
      ['internal.valid_project_movements(jsonb)', 'authenticated, service_role'],
      ['internal.is_duration_edit(double precision, double precision)', 'authenticated, service_role'],
    ];
    for (const [fn, roles] of expected) {
      const escaped = fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(migration).toMatch(
        new RegExp(`revoke execute on function ${escaped}\\s+from public, anon, authenticated, service_role;`),
      );
      expect(migration).toMatch(
        new RegExp(`grant execute on function ${escaped}\\s+to ${roles};`),
      );
    }
  });

  it('drops every moved public function without CASCADE', () => {
    for (const fn of [
      'public.user_banned(uuid)',
      'public.user_is_trusted(uuid)',
      'public.valid_project_markers(jsonb)',
      'public.valid_project_movements(jsonb)',
      'public.project_js_trim(text)',
      'public.is_duration_edit(double precision, double precision)',
    ]) {
      const escaped = fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(migration).toMatch(new RegExp(`drop function ${escaped};`));
    }
    expect(migration).not.toMatch(/drop\s+function[^;]*\bcascade\b/i);
  });

  it('narrows anon select on projects to the public read and policy columns only', () => {
    expect(migration).toMatch(/revoke select on public\.projects from anon;/);
    const grant = migration.match(/grant select \(([^)]*)\) on public\.projects to anon;/);
    expect(grant).not.toBeNull();
    const cols = grant![1].split(',').map((c) => c.trim()).filter(Boolean);
    expect(cols).toEqual([
      'id',
      'name',
      'recording_title',
      'video_id',
      'duration',
      'created_at',
      'view_count',
      'markers',
      'movements',
      'naming',
      'publication_status',
      'visibility',
    ]);
    expect(cols).not.toContain('owner_id');
    expect(cols).not.toContain('updated_at');
    expect(cols).not.toContain('moderation_hold');
  });

  it('keeps the documented public functions intact', () => {
    expect(migration).not.toMatch(/drop function public\.(record_project_view|delete_my_account|moderate_project)/);
  });
});

describe('the project count cap migration', () => {
  const migration = readFileSync(projectCapMigrationUrl, 'utf8');

  it('raises with the prefix and cap the client explains', () => {
    expect(migration).toContain(`>= ${MAX_PROJECTS_PER_USER} then`);
    expect(migration).toContain(`raise exception '${PROJECT_LIMIT_PREFIX}: `);
  });
});
