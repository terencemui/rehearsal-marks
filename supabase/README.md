# Supabase

The hosted Postgres database behind the app: the `projects` table — the app's
single server-side concept (ADR-0006) — with Row Level Security as the
authorization boundary.

- `migrations/` — schema and RLS, timestamp-prefixed in filename order and
  applied in that order. It is currently a single squashed baseline
  (`20260917000000_init.sql`) that builds the whole schema from nothing; the
  incremental chain it replaced — including the retirement of the Commons and
  its label sets — lives in git history, not here. New changes go in as
  further timestamp-prefixed files. Apply with the Supabase CLI
  (`supabase db push`) against a linked project, or run a file in the
  dashboard's SQL editor.
- `seed.sql` — content, not schema: the local development fixture, run
  automatically by `supabase db reset` and `supabase start`. It creates its own
  synthetic owner, so a fresh checkout needs no setup and no real address is
  committed. It must never reach the hosted project: `db push` needs
  `--include-seed` to apply it, but **`db reset --linked` seeds by default** —
  pass `--no-seed`. Production's first published project is bootstrapped
  separately — see `docs/maintainer-projects.md`.
- `tests/` — pgTAP tests run against the local database by `npm run test:db`
  and in CI (see **Database tests** below).

## Internal schema

PostgREST exposes only the schemas listed in `[api] schemas` in `config.toml`
(`public` and `graphql_public`). Database helpers that exist for RLS policies,
triggers, or `CHECK` constraints — and that no client or maintainer query calls
directly — live in the unexposed `internal` schema rather than `public`:

- `internal.user_banned(uuid)`
- `internal.user_is_trusted(uuid)`
- `internal.project_js_trim(text)`
- `internal.valid_project_markers(jsonb)`
- `internal.valid_project_movements(jsonb)`
- `internal.is_duration_edit(double precision, double precision)`

Functions that the app or maintainer docs call directly stay in `public`
(`record_project_view`, `delete_my_account`, `moderate_project`). Trigger
functions (`returns trigger`) are not exposed by PostgREST and stay in `public`
beside their triggers.

When adding a new database helper:

1. Put it in `internal`, never `public`, unless a client or maintainer must call
   it as an RPC.
2. `revoke execute on function ... from public, anon, authenticated, service_role;`
   and then `grant execute` explicitly only to the roles that evaluate the
   policy, trigger, or constraint calling it (default privileges differ between
   hosted and local Supabase, so revoking from `public` alone is not enough).
3. Keep `security definer` helpers pinned with `set search_path = public` and
   schema-qualified table names.

## Database tests

`npm run test:db` runs the pgTAP suite in `supabase/tests/` against the local
database (`supabase test db --local`). It needs Docker, no hosted credentials,
and never touches the hosted project. `npm run test` stays unit-only and does
not need Docker.

Database-only start is enough — you do not need `supabase start` (Studio,
Auth, Storage, Realtime, and Edge Runtime are not used):

```bash
npx supabase db start
npm run test:db
npx supabase stop
```

On this repo the database container alone uses roughly 150 MiB of RAM at idle
(Docker on a 4 GB allocation is plenty). After adding or changing a migration,
run `npx supabase db reset --local` before `npm run test:db` so the running
database reflects the updated chain. Only one local stack can run at a time;
stop it with `npx supabase stop` when finished.

### Adding a test

Add a `*.test.sql` file in `supabase/tests/` and wrap it in a transaction so
every run starts clean and rolls back:

```sql
begin;
select plan(1);

-- Setup as postgres (bypasses RLS and triggers), using @example.com emails
-- and fixed UUIDs distinct from seed.sql. Do not depend on seed.sql.
insert into auth.users (
  id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at
) values (
  '10000000-0000-4000-8000-000000000099',
  '00000000-0000-0000-0000-000000000000',
  'authenticated', 'authenticated', 'tester@example.com',
  now(), now(), now()
);

-- Act as PostgREST does: set request.jwt.claims, then switch role.
select set_config(
  'request.jwt.claims',
  json_build_object(
    'sub', '10000000-0000-4000-8000-000000000099',
    'role', 'authenticated',
    'aud', 'authenticated'
  )::text,
  true
);
set local role authenticated;

-- Use throws_ok(..., '42501', null, ...) for refused privileges and
-- results_eq / is / is_empty for allowed and RLS-filtered queries.
select ok(true, 'example assertion');

reset role;
select * from finish();
rollback;
```

For `anon`, omit `sub` and set `'role', 'anon'` with `set local role anon;`.
Call `reset role;` before inserting fixtures or inspecting state that RLS
hides. Run a single file with `npx supabase test db --local supabase/tests/<file>.test.sql`.

## Wiring the app

The app is fully server-side (ADR-0006): every screen reads and writes the
`projects` table through the `ProjectsApi` seam, and an unconfigured
deployment — absent the two env vars below — renders the "not wired up"
screen instead of the app. The browser stores and the `label_sets` era
(ADR-0001's Commons) are retired: nothing of the user's data lives in the
browser.

Two env vars configure the Supabase client (see `.env.example` at the repo
root):

- `VITE_SUPABASE_URL` — the project URL (dashboard → Settings → API).
- `VITE_SUPABASE_ANON_KEY` — the project's anon (public) key. Both values are
  public: the anon key ships with the browser, and RLS is the authorization
  boundary, not the key.

The consumers of that wiring:

- **Anonymous reads** — the public gallery queries `projects` directly over
  PostgREST with the anon key, no account needed. RLS limits the result to
  published public projects.
- **Signed-in writes** — Google OAuth through supabase-js's auth client; the
  signed-in user is the `owner_id` behind every `projects` row.
- **Account deletion** — a signed-in user deletes their account through the
  `delete_my_account` RPC (in `migrations/20260917000000_init.sql`): a
  security-definer function that
  removes the caller's own `auth.users` row, with the `projects` FK cascade
  taking their projects with it. supabase-js's `deleteUser` is admin-only,
  so the RPC is the self-service path.

## Google sign-in setup

No password login, Google only (ADR-0006). The `auth.users` id that Google
signs in becomes the `owner_id` behind every `projects` row; the client never
sends it — the schema defaults it to `auth.uid()`.

### Hosted

One dashboard configuration:

1. **Authentication → Providers → Google**: enable and fill in the Google
   Cloud OAuth client (client ID and secret) from a Google Cloud project's
   **APIs & Services → Credentials**.
2. **Authentication → URL Configuration**: add the app's origin and a path
   wildcard to the allowed redirect URLs (e.g. `http://localhost:5173` and
   `http://localhost:5173/**` for dev, the deployed origin and `<origin>/**`
   for production) — sign-in requests a return to the current page (origin,
   path, and query), and GoTrue honours only allow-listed addresses,
   otherwise falling back to the Site URL.

### Local (`supabase start`)

The local stack runs its own GoTrue, configured by `config.toml` rather than
by the dashboard, so it needs the same wiring done again by hand. The
provider block is already there; the credentials are the part it cannot
carry, and three things have to line up before a local sign-in completes.

1. **Google Cloud → APIs & Services → Credentials**: add the local auth
   server's callback as an authorized redirect URI on the OAuth client. The
   hosted client is fine — a client takes more than one redirect URI.

   ```
   http://127.0.0.1:54321/auth/v1/callback
   ```

   That is the Google → GoTrue hop, not where the browser ends up. GoTrue
   sends it on to `site_url` once it holds the code, so the two are
   different URLs for different legs and it is worth not conflating them.

2. **`supabase/.env`** — gitignored, and read by the CLI from `supabase/` or
   the repo root — supplies what `config.toml` reads through `env()`:

   ```
   SUPABASE_AUTH_EXTERNAL_GOOGLE_CLIENT_ID=…
   SUPABASE_AUTH_EXTERNAL_GOOGLE_SECRET=…
   ```

3. **`supabase stop && supabase start`.** `config.toml` is read when the
   containers are created, so reloading the app is not enough — and neither
   is `supabase start` against a stack that is already up.

`env()` substitutes only for a **non-empty** value, and an empty one leaves
the literal `env(NAME)` sitting in the variable rather than failing loudly,
so a stack can look configured and not be:

```bash
docker exec supabase_auth_rehearsal-marks printenv GOTRUE_EXTERNAL_GOOGLE_CLIENT_ID
```

A value starting with `env(` means it never resolved. `site_url` is
`http://localhost:5173`: vite's dev port, and the fallback GoTrue uses when
a `redirectTo` address is not in `additional_redirect_urls`.
`skip_nonce_check` is on for the local provider, which local Google sign-in
requires.
