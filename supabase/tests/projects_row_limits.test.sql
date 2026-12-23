-- pgTAP tests for public.projects row size limits and document shape (T141, #301).
--
-- Runs as real Postgres roles with PostgREST-style `request.jwt.claims`,
-- creates its own synthetic user and rows (no dependency on supabase/seed.sql),
-- and rolls everything back at the end of the file.
--
-- JSON fixtures marked with `-- FIXTURE: <name>` are also parsed by Vitest
-- (`src/projects/row-limits-documents.test.ts`) through `parseMarkers` and
-- `parseMovements` to keep database and app validation in sync.

begin;

select plan(113);

-- ---------------------------------------------------------------------------
-- Fixtures (created as postgres, bypassing RLS and write triggers)
-- ---------------------------------------------------------------------------

insert into auth.users (
  id, instance_id, aud, role, email, email_confirmed_at, created_at, updated_at
)
values (
  '10000000-0000-4000-8000-000000000101',
  '00000000-0000-0000-0000-000000000000',
  'authenticated',
  'authenticated',
  'limits-tester@example.com',
  now(), now(), now()
);

insert into public.projects (
  id, owner_id, name, recording_title, video_id, duration,
  markers, movements, visibility, publication_status
)
values
  (
    '20000000-0000-4000-8000-000000000101',
    '10000000-0000-4000-8000-000000000101',
    'Update target',
    'Recording under test',
    'lim00000001',
    120,
    '[]'::jsonb,
    '[]'::jsonb,
    'private',
    'pending'
  ),
  (
    '20000000-0000-4000-8000-000000000102',
    '10000000-0000-4000-8000-000000000101',
    'Published valid project',
    'Published valid recording',
    'lim00000002',
    0,
    '[{"id":"m-pub-1","time":12.5,"aliases":["Theme"],"createdAt":1787184000000}]'::jsonb,
    '[{"id":"mv-pub-1","name":"I. Allegro","start":0}]'::jsonb,
    'public',
    'published'
  );

-- Act as the signed-in owner (`authenticated`).
select set_config(
  'request.jwt.claims',
  json_build_object(
    'sub', '10000000-0000-4000-8000-000000000101',
    'role', 'authenticated',
    'aud', 'authenticated'
  )::text,
  true
);
set local role authenticated;

-- ---------------------------------------------------------------------------
-- 1. Documents produced by the app's own domain functions (AC2 & AC3)
-- ---------------------------------------------------------------------------

-- FIXTURE: domain_empty_markers
-- []
-- FIXTURE: domain_empty_movements
-- []
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Empty domain project', 'Empty Recording', 'dom00000001', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  'authenticated inserts an empty project produced by domain defaults'
);

select lives_ok(
  $$update public.projects set markers = '[]'::jsonb, movements = '[]'::jsonb
    where id = '20000000-0000-4000-8000-000000000101'$$,
  'authenticated updates to an empty project'
);

-- FIXTURE: domain_multi_markers
-- [{"id":"30000000-0000-4000-8000-000000000001","time":15.5,"aliases":["Exposition"],"createdAt":1787184000000},{"id":"30000000-0000-4000-8000-000000000002","time":142.25,"aliases":["Theme 2","B1"],"createdAt":1787184001000},{"id":"30000000-0000-4000-8000-000000000003","time":412.5,"aliases":[],"createdAt":1787184002000},{"id":"30000000-0000-4000-8000-000000000004","time":680,"aliases":["Recap"],"createdAt":1787184003000},{"id":"30000000-0000-4000-8000-000000000005","time":1025.75,"aliases":["Coda"],"createdAt":1787184004000}]
-- FIXTURE: domain_multi_movements
-- [{"id":"40000000-0000-4000-8000-000000000001","name":"I. Allegro","start":0},{"id":"40000000-0000-4000-8000-000000000002","name":"II. Adagio","start":412.5},{"id":"40000000-0000-4000-8000-000000000003","name":"III. Finale","start":980.25}]
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      'Multi-movement project',
      'Symphony Recording',
      'dom00000002',
      1500,
      '[{"id":"30000000-0000-4000-8000-000000000001","time":15.5,"aliases":["Exposition"],"createdAt":1787184000000},{"id":"30000000-0000-4000-8000-000000000002","time":142.25,"aliases":["Theme 2","B1"],"createdAt":1787184001000},{"id":"30000000-0000-4000-8000-000000000003","time":412.5,"aliases":[],"createdAt":1787184002000},{"id":"30000000-0000-4000-8000-000000000004","time":680,"aliases":["Recap"],"createdAt":1787184003000},{"id":"30000000-0000-4000-8000-000000000005","time":1025.75,"aliases":["Coda"],"createdAt":1787184004000}]'::jsonb,
      '[{"id":"40000000-0000-4000-8000-000000000001","name":"I. Allegro","start":0},{"id":"40000000-0000-4000-8000-000000000002","name":"II. Adagio","start":412.5},{"id":"40000000-0000-4000-8000-000000000003","name":"III. Finale","start":980.25}]'::jsonb,
      'private'
    )$$,
  'authenticated inserts a multi-movement project with aliases produced by domain functions'
);

select lives_ok(
  $$update public.projects set
      markers = '[{"id":"30000000-0000-4000-8000-000000000001","time":15.5,"aliases":["Exposition"],"createdAt":1787184000000},{"id":"30000000-0000-4000-8000-000000000002","time":142.25,"aliases":["Theme 2","B1"],"createdAt":1787184001000},{"id":"30000000-0000-4000-8000-000000000003","time":412.5,"aliases":[],"createdAt":1787184002000},{"id":"30000000-0000-4000-8000-000000000004","time":680,"aliases":["Recap"],"createdAt":1787184003000},{"id":"30000000-0000-4000-8000-000000000005","time":1025.75,"aliases":["Coda"],"createdAt":1787184004000}]'::jsonb,
      movements = '[{"id":"40000000-0000-4000-8000-000000000001","name":"I. Allegro","start":0},{"id":"40000000-0000-4000-8000-000000000002","name":"II. Adagio","start":412.5},{"id":"40000000-0000-4000-8000-000000000003","name":"III. Finale","start":980.25}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000101'$$,
  'authenticated updates to a multi-movement project with aliases'
);

-- ---------------------------------------------------------------------------
-- 2. name: length <= 200 characters and non-blank under JS trim()
-- ---------------------------------------------------------------------------

select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (repeat('a', 200), 'Rec', 'nam00000001', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  'name insert accepts 200 ASCII characters'
);
select lives_ok(
  $$update public.projects set name = repeat('a', 200) where id = '20000000-0000-4000-8000-000000000101'$$,
  'name update accepts 200 ASCII characters'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (repeat('a', 201), 'Rec', 'nam00000002', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'name insert refuses 201 ASCII characters'
);
select throws_ok(
  $$update public.projects set name = repeat('a', 201) where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null,
  'name update refuses 201 ASCII characters'
);

select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (repeat('é', 200), 'Rec', 'nam00000003', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  'name insert accepts 200 multi-byte characters'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (repeat('é', 201), 'Rec', 'nam00000004', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'name insert refuses 201 multi-byte characters'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (repeat('x', 1048576), 'Rec', 'nam00000005', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'name insert refuses a 1 MB string'
);

select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\200A\2028\2029\202F\205F\3000\FEFFa', 'Rec', 'nam00000006', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  'name insert accepts JS whitespace plus one non-blank character'
);
select lives_ok(
  $$update public.projects set name = U&'\0009\00A0\FEFFa' where id = '20000000-0000-4000-8000-000000000101'$$,
  'name update accepts JS whitespace plus one non-blank character'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (E'\t', 'Rec', 'nam00000007', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'name insert refuses tab-only string'
);
select throws_ok(
  $$update public.projects set name = E'\t' where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null,
  'name update refuses tab-only string'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF', 'Rec', 'nam00000008', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'name insert refuses string containing only JS trim() whitespace characters'
);
select throws_ok(
  $$update public.projects set name = U&'\00A0\2003\3000\FEFF' where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null,
  'name update refuses Unicode JS trim() whitespace-only string'
);

-- ---------------------------------------------------------------------------
-- 3. recording_title: length <= 500 characters and non-blank under JS trim()
--    (insert-only for authenticated — update grant excludes recording_title)
-- ---------------------------------------------------------------------------

select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Rec 500', repeat('r', 500), 'rec00000001', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  'recording_title insert accepts 500 characters'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Rec 501', repeat('r', 501), 'rec00000002', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'recording_title insert refuses 501 characters'
);
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Rec non-blank', U&'\0009\00A0\FEFFr', 'rec00000003', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  'recording_title insert accepts JS whitespace plus one character'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Rec tab', E'\t', 'rec00000004', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'recording_title insert refuses tab-only string'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Rec nbsp', U&'\00A0\2028\2029\3000\FEFF', 'rec00000005', 0, '[]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null,
  'recording_title insert refuses Unicode JS trim() whitespace-only string'
);

-- ---------------------------------------------------------------------------
-- 4. markers: count <= 2,000 and uncompressed text size <= 512 KB (524,288 B)
-- ---------------------------------------------------------------------------

select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '2000 markers', 'Rec', 'mrk00000001', 0,
      (select jsonb_agg(jsonb_build_object('id', 'm' || i, 'time', i, 'aliases', '[]'::jsonb, 'createdAt', 0))
       from generate_series(1, 2000) as i),
      '[]'::jsonb, 'private'
    )$$,
  'markers insert accepts 2,000 entries'
);
select lives_ok(
  $$update public.projects set markers = (
      select jsonb_agg(jsonb_build_object('id', 'm' || i, 'time', i, 'aliases', '[]'::jsonb, 'createdAt', 0))
      from generate_series(1, 2000) as i
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  'markers update accepts 2,000 entries'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '2001 markers', 'Rec', 'mrk00000002', 0,
      (select jsonb_agg(jsonb_build_object('id', 'm' || i, 'time', i, 'aliases', '[]'::jsonb, 'createdAt', 0))
       from generate_series(1, 2001) as i),
      '[]'::jsonb, 'private'
    )$$,
  '23514', null,
  'markers insert refuses 2,001 entries'
);
select throws_ok(
  $$update public.projects set markers = (
      select jsonb_agg(jsonb_build_object('id', 'm' || i, 'time', i, 'aliases', '[]'::jsonb, 'createdAt', 0))
      from generate_series(1, 2001) as i
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null,
  'markers update refuses 2,001 entries'
);

-- Exact 524,288-byte and 524,289-byte repetitive JSON documents (proves text size, not TOAST size).
select is(
  octet_length(
    jsonb_build_array(
      jsonb_build_object(
        'id', 'm1', 'time', 0, 'aliases', '[]'::jsonb, 'createdAt', 0,
        'pad', repeat('a', 524288 - octet_length('[{"id":"m1","time":0,"aliases":[],"createdAt":0,"pad":""}]'::jsonb::text))
      )
    )::text
  ),
  524288,
  'sanity check: constructed markers boundary payload is exactly 524,288 bytes as text'
);
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '512 KB markers', 'Rec', 'mrk00000003', 0,
      jsonb_build_array(
        jsonb_build_object(
          'id', 'm1', 'time', 0, 'aliases', '[]'::jsonb, 'createdAt', 0,
          'pad', repeat('a', 524288 - octet_length('[{"id":"m1","time":0,"aliases":[],"createdAt":0,"pad":""}]'::jsonb::text))
        )
      ),
      '[]'::jsonb, 'private'
    )$$,
  'markers insert accepts 524,288 bytes as text'
);
select lives_ok(
  $$update public.projects set markers = jsonb_build_array(
      jsonb_build_object(
        'id', 'm1', 'time', 0, 'aliases', '[]'::jsonb, 'createdAt', 0,
        'pad', repeat('a', 524288 - octet_length('[{"id":"m1","time":0,"aliases":[],"createdAt":0,"pad":""}]'::jsonb::text))
      )
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  'markers update accepts 524,288 bytes as text'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '512 KB + 1 markers', 'Rec', 'mrk00000004', 0,
      jsonb_build_array(
        jsonb_build_object(
          'id', 'm1', 'time', 0, 'aliases', '[]'::jsonb, 'createdAt', 0,
          'pad', repeat('a', 524289 - octet_length('[{"id":"m1","time":0,"aliases":[],"createdAt":0,"pad":""}]'::jsonb::text))
        )
      ),
      '[]'::jsonb, 'private'
    )$$,
  '23514', null,
  'markers insert refuses 524,289 bytes as text (repetitive payload)'
);
select throws_ok(
  $$update public.projects set markers = jsonb_build_array(
      jsonb_build_object(
        'id', 'm1', 'time', 0, 'aliases', '[]'::jsonb, 'createdAt', 0,
        'pad', repeat('a', 524289 - octet_length('[{"id":"m1","time":0,"aliases":[],"createdAt":0,"pad":""}]'::jsonb::text))
      )
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null,
  'markers update refuses 524,289 bytes as text (repetitive payload)'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '1 MB alias', 'Rec', 'mrk00000005', 0,
      jsonb_build_array(
        jsonb_build_object('id', 'm1', 'time', 0, 'aliases', jsonb_build_array(repeat('a', 1048576)), 'createdAt', 0)
      ),
      '[]'::jsonb, 'private'
    )$$,
  '23514', null,
  'markers insert refuses one marker with a 1 MB alias'
);

-- ---------------------------------------------------------------------------
-- 5. markers shape rules (insert and update as authenticated)
-- ---------------------------------------------------------------------------

-- Extra keys and boundary numeric/alias values accepted.
-- FIXTURE: accepted_markers_boundaries
-- [{"id":"m-zero","time":0,"aliases":["1234567890123456"],"createdAt":0,"extra":{"nested":true}},{"id":"m-padded","time":1000000000000000,"aliases":["  abcdefghijklmnop  "],"createdAt":-1},{"id":"m-hi","time":12.5,"aliases":["ok"],"createdAt":1000000000000000}]
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      'Valid marker boundaries', 'Rec', 'msh00000001', 0,
      '[{"id":"m-zero","time":0,"aliases":["1234567890123456"],"createdAt":0,"extra":{"nested":true}},{"id":"m-padded","time":1000000000000000,"aliases":["  abcdefghijklmnop  "],"createdAt":-1},{"id":"m-hi","time":12.5,"aliases":["ok"],"createdAt":1000000000000000}]'::jsonb,
      '[]'::jsonb, 'private'
    )$$,
  'markers insert accepts extra keys, time=0/1e15, createdAt=-1/0/1e15, and 16-char aliases'
);
select lives_ok(
  $$update public.projects set markers =
      '[{"id":"m-zero","time":0,"aliases":["1234567890123456"],"createdAt":0,"extra":{"nested":true}},{"id":"m-padded","time":1000000000000000,"aliases":["  abcdefghijklmnop  "],"createdAt":-1},{"id":"m-hi","time":12.5,"aliases":["ok"],"createdAt":1000000000000000}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000101'$$,
  'markers update accepts extra keys, time=0/1e15, createdAt=-1/0/1e15, and 16-char aliases'
);

-- Alias uniqueness intentionally remains the app's rule (DB allows case duplicates).
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      'Duplicate aliases ok in DB', 'Rec', 'msh00000002', 0,
      '[{"id":"m1","time":0,"aliases":["Recap","recap"],"createdAt":0}]'::jsonb,
      '[]'::jsonb, 'private'
    )$$,
  'markers insert allows duplicate aliases (app owns alias uniqueness)'
);
select lives_ok(
  $$update public.projects set markers = '[{"id":"m1","time":0,"aliases":["Recap","recap"],"createdAt":0}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000101'$$,
  'markers update allows duplicate aliases (app owns alias uniqueness)'
);

-- Non-array top-level values
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Obj markers', 'Rec', 'msh00000003', 0, '{}'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses object {}'
);
select throws_ok(
  $$update public.projects set markers = '{}'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses object {}'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Null json markers', 'Rec', 'msh00000004', 0, 'null'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses JSON null'
);
select throws_ok(
  $$update public.projects set markers = 'null'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses JSON null'
);

-- Non-object elements
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Null elem', 'Rec', 'msh00000005', 0, '[null]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses [null]'
);
select throws_ok(
  $$update public.projects set markers = '[null]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses [null]'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Array elem', 'Rec', 'msh00000006', 0, '[[]]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses [[]]'
);
select throws_ok(
  $$update public.projects set markers = '[[]]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses [[]]'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Empty obj elem', 'Rec', 'msh00000007', 0, '[{}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses [{}]'
);
select throws_ok(
  $$update public.projects set markers = '[{}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses [{}]'
);

-- Invalid id / duplicate ids
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Non-string id', 'Rec', 'msh00000008', 0, '[{"id":5,"time":0,"aliases":[],"createdAt":0}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses non-string id'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":5,"time":0,"aliases":[],"createdAt":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses non-string id'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Dup id', 'Rec', 'msh00000009', 0, '[{"id":"a","time":0,"aliases":[],"createdAt":0},{"id":"a","time":5,"aliases":[],"createdAt":1}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses duplicate marker ids'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":0,"aliases":[],"createdAt":0},{"id":"a","time":5,"aliases":[],"createdAt":1}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses duplicate marker ids'
);

-- Invalid time (negative, string, > 1e15 / float8 overflow)
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Neg time', 'Rec', 'msh00000010', 0, '[{"id":"a","time":-0.001,"aliases":[],"createdAt":0}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses negative time'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":-0.001,"aliases":[],"createdAt":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses negative time'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Str time', 'Rec', 'msh00000011', 0, '[{"id":"a","time":"10","aliases":[],"createdAt":0}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses string time'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":"10","aliases":[],"createdAt":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses string time'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Huge time', 'Rec', 'msh00000012', 0, '[{"id":"a","time":1e400,"aliases":[],"createdAt":0}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses non-finite JSON number time (1e400)'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":1e400,"aliases":[],"createdAt":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses non-finite JSON number time (1e400)'
);

-- Invalid createdAt (missing, string, > 1e15 / float8 overflow)
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Str createdAt', 'Rec', 'msh00000013', 0, '[{"id":"a","time":0,"aliases":[],"createdAt":"1"}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses string createdAt'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":0,"aliases":[],"createdAt":"1"}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses string createdAt'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Huge createdAt', 'Rec', 'msh00000014', 0, '[{"id":"a","time":0,"aliases":[],"createdAt":1e400}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses non-finite JSON number createdAt (1e400)'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":0,"aliases":[],"createdAt":-1e400}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses negative non-finite JSON number createdAt (-1e400)'
);

-- Invalid aliases (not array, non-string, blank, > 16 chars)
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Str aliases', 'Rec', 'msh00000015', 0, '[{"id":"a","time":0,"aliases":"Recap","createdAt":0}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses non-array aliases'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":0,"aliases":"Recap","createdAt":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses non-array aliases'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Num alias', 'Rec', 'msh00000016', 0, '[{"id":"a","time":0,"aliases":[123],"createdAt":0}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses non-string alias entry'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":0,"aliases":[123],"createdAt":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses non-string alias entry'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Blank alias', 'Rec', 'msh00000017', 0, jsonb_build_array(jsonb_build_object('id','a','time',0,'aliases',jsonb_build_array(U&'\0009\00A0\FEFF'),'createdAt',0)), '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses JS-blank alias'
);
select throws_ok(
  $$update public.projects set markers = jsonb_build_array(jsonb_build_object('id','a','time',0,'aliases',jsonb_build_array(U&'\0009\00A0\FEFF'),'createdAt',0)) where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses JS-blank alias'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('17-char alias', 'Rec', 'msh00000018', 0, '[{"id":"a","time":0,"aliases":["12345678901234567"],"createdAt":0}]'::jsonb, '[]'::jsonb, 'private')$$,
  '23514', null, 'markers insert refuses 17-character alias'
);
select throws_ok(
  $$update public.projects set markers = '[{"id":"a","time":0,"aliases":["12345678901234567"],"createdAt":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'markers update refuses 17-character alias'
);

-- ---------------------------------------------------------------------------
-- 6. movements: count <= 200 and uncompressed text size <= 64 KB (65,536 B)
-- ---------------------------------------------------------------------------

select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '200 movements', 'Rec', 'mvt00000001', 0, '[]'::jsonb,
      (select jsonb_agg(jsonb_build_object('id', 'mv' || i, 'name', 'M' || i, 'start', i) order by i)
       from generate_series(1, 200) as i),
      'private'
    )$$,
  'movements insert accepts 200 entries'
);
select lives_ok(
  $$update public.projects set movements = (
      select jsonb_agg(jsonb_build_object('id', 'mv' || i, 'name', 'M' || i, 'start', i) order by i)
      from generate_series(1, 200) as i
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  'movements update accepts 200 entries'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '201 movements', 'Rec', 'mvt00000002', 0, '[]'::jsonb,
      (select jsonb_agg(jsonb_build_object('id', 'mv' || i, 'name', 'M' || i, 'start', i) order by i)
       from generate_series(1, 201) as i),
      'private'
    )$$,
  '23514', null,
  'movements insert refuses 201 entries'
);
select throws_ok(
  $$update public.projects set movements = (
      select jsonb_agg(jsonb_build_object('id', 'mv' || i, 'name', 'M' || i, 'start', i) order by i)
      from generate_series(1, 201) as i
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null,
  'movements update refuses 201 entries'
);

-- Exact 65,536-byte and 65,537-byte repetitive JSON documents (proves text size, not TOAST size).
select is(
  octet_length(
    jsonb_build_array(
      jsonb_build_object(
        'id', 'mv1', 'name', 'I', 'start', 0,
        'pad', repeat('a', 65536 - octet_length('[{"id":"mv1","name":"I","start":0,"pad":""}]'::jsonb::text))
      )
    )::text
  ),
  65536,
  'sanity check: constructed movements boundary payload is exactly 65,536 bytes as text'
);
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '64 KB movements', 'Rec', 'mvt00000003', 0, '[]'::jsonb,
      jsonb_build_array(
        jsonb_build_object(
          'id', 'mv1', 'name', 'I', 'start', 0,
          'pad', repeat('a', 65536 - octet_length('[{"id":"mv1","name":"I","start":0,"pad":""}]'::jsonb::text))
        )
      ),
      'private'
    )$$,
  'movements insert accepts 65,536 bytes as text'
);
select lives_ok(
  $$update public.projects set movements = jsonb_build_array(
      jsonb_build_object(
        'id', 'mv1', 'name', 'I', 'start', 0,
        'pad', repeat('a', 65536 - octet_length('[{"id":"mv1","name":"I","start":0,"pad":""}]'::jsonb::text))
      )
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  'movements update accepts 65,536 bytes as text'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      '64 KB + 1 movements', 'Rec', 'mvt00000004', 0, '[]'::jsonb,
      jsonb_build_array(
        jsonb_build_object(
          'id', 'mv1', 'name', 'I', 'start', 0,
          'pad', repeat('a', 65537 - octet_length('[{"id":"mv1","name":"I","start":0,"pad":""}]'::jsonb::text))
        )
      ),
      'private'
    )$$,
  '23514', null,
  'movements insert refuses 65,537 bytes as text (repetitive payload)'
);
select throws_ok(
  $$update public.projects set movements = jsonb_build_array(
      jsonb_build_object(
        'id', 'mv1', 'name', 'I', 'start', 0,
        'pad', repeat('a', 65537 - octet_length('[{"id":"mv1","name":"I","start":0,"pad":""}]'::jsonb::text))
      )
    ) where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null,
  'movements update refuses 65,537 bytes as text (repetitive payload)'
);

-- ---------------------------------------------------------------------------
-- 7. movements shape rules (insert and update as authenticated)
-- ---------------------------------------------------------------------------

-- Extra keys and boundary starts accepted.
-- FIXTURE: accepted_movements_boundaries
-- [{"id":"mv-1","name":"I","start":0,"extra":true},{"id":"mv-2","name":"II","start":0.001},{"id":"mv-3","name":"III","start":1000000000000000}]
select lives_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values (
      'Valid movement boundaries', 'Rec', 'mvs00000001', 0, '[]'::jsonb,
      '[{"id":"mv-1","name":"I","start":0,"extra":true},{"id":"mv-2","name":"II","start":0.001},{"id":"mv-3","name":"III","start":1000000000000000}]'::jsonb,
      'private'
    )$$,
  'movements insert accepts extra keys and strictly increasing starts from 0 to 1e15'
);
select lives_ok(
  $$update public.projects set movements =
      '[{"id":"mv-1","name":"I","start":0,"extra":true},{"id":"mv-2","name":"II","start":0.001},{"id":"mv-3","name":"III","start":1000000000000000}]'::jsonb
    where id = '20000000-0000-4000-8000-000000000101'$$,
  'movements update accepts extra keys and strictly increasing starts from 0 to 1e15'
);

-- Non-array and non-object elements
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Obj movements', 'Rec', 'mvs00000002', 0, '[]'::jsonb, '{}'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses object {}'
);
select throws_ok(
  $$update public.projects set movements = '{}'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses object {}'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Null movements', 'Rec', 'mvs00000003', 0, '[]'::jsonb, 'null'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses JSON null'
);
select throws_ok(
  $$update public.projects set movements = 'null'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses JSON null'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Null elem mv', 'Rec', 'mvs00000004', 0, '[]'::jsonb, '[null]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses [null]'
);
select throws_ok(
  $$update public.projects set movements = '[null]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses [null]'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Array elem mv', 'Rec', 'mvs00000005', 0, '[]'::jsonb, '[[]]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses [[]]'
);
select throws_ok(
  $$update public.projects set movements = '[[]]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses [[]]'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Empty obj mv', 'Rec', 'mvs00000006', 0, '[]'::jsonb, '[{}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses [{}]'
);
select throws_ok(
  $$update public.projects set movements = '[{}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses [{}]'
);

-- Invalid id / duplicate id
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Num mv id', 'Rec', 'mvs00000007', 0, '[]'::jsonb, '[{"id":1,"name":"I","start":0}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses non-string id'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":1,"name":"I","start":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses non-string id'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Dup mv id', 'Rec', 'mvs00000008', 0, '[]'::jsonb, '[{"id":"mv1","name":"I","start":0},{"id":"mv1","name":"II","start":10}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses duplicate movement ids'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":0},{"id":"mv1","name":"II","start":10}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses duplicate movement ids'
);

-- Invalid movement name (blank, JS whitespace, non-string)
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Blank mv name', 'Rec', 'mvs00000009', 0, '[]'::jsonb, jsonb_build_array(jsonb_build_object('id','mv1','name',U&'\0009\00A0\3000\FEFF','start',0)), 'private')$$,
  '23514', null, 'movements insert refuses JS-blank name'
);
select throws_ok(
  $$update public.projects set movements = jsonb_build_array(jsonb_build_object('id','mv1','name',U&'\0009\00A0\3000\FEFF','start',0)) where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses JS-blank name'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Num mv name', 'Rec', 'mvs00000010', 0, '[]'::jsonb, '[{"id":"mv1","name":123,"start":0}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses non-string name'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":"mv1","name":123,"start":0}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses non-string name'
);

-- Invalid start (negative, string, > 1e15, equal, decreasing)
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Neg mv start', 'Rec', 'mvs00000011', 0, '[]'::jsonb, '[{"id":"mv1","name":"I","start":-0.001}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses negative start'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":-0.001}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses negative start'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Str mv start', 'Rec', 'mvs00000012', 0, '[]'::jsonb, '[{"id":"mv1","name":"I","start":"0"}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses string start'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":"0"}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses string start'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Huge mv start', 'Rec', 'mvs00000013', 0, '[]'::jsonb, '[{"id":"mv1","name":"I","start":1e400}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses non-finite JSON number start (1e400)'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":1e400}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses non-finite JSON number start (1e400)'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Equal mv starts', 'Rec', 'mvs00000014', 0, '[]'::jsonb, '[{"id":"mv1","name":"I","start":10},{"id":"mv2","name":"II","start":10}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses equal starts'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":10},{"id":"mv2","name":"II","start":10}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses equal starts'
);
select throws_ok(
  $$insert into public.projects (name, recording_title, video_id, duration, markers, movements, visibility)
    values ('Decreasing mv starts', 'Rec', 'mvs00000015', 0, '[]'::jsonb, '[{"id":"mv1","name":"I","start":10},{"id":"mv2","name":"II","start":5}]'::jsonb, 'private')$$,
  '23514', null, 'movements insert refuses decreasing starts'
);
select throws_ok(
  $$update public.projects set movements = '[{"id":"mv1","name":"I","start":10},{"id":"mv2","name":"II","start":5}]'::jsonb where id = '20000000-0000-4000-8000-000000000101'$$,
  '23514', null, 'movements update refuses decreasing starts'
);

-- ---------------------------------------------------------------------------
-- 8. Duration-only write and view count on existing valid rows (AC5)
-- ---------------------------------------------------------------------------

select lives_ok(
  $$update public.projects set duration = 345.67 where id = '20000000-0000-4000-8000-000000000102'$$,
  'duration-only write succeeds on an existing valid published project'
);

reset role;
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select lives_ok(
  $$select public.record_project_view('20000000-0000-4000-8000-000000000102')$$,
  'record_project_view succeeds as anon on an existing valid published project'
);

-- ---------------------------------------------------------------------------
-- 9. Explicit execute grants on new helper functions
-- ---------------------------------------------------------------------------

select throws_ok(
  $$select internal.project_js_trim('abc')$$,
  '42501', null,
  'anon cannot execute project_js_trim'
);
select throws_ok(
  $$select internal.valid_project_markers('[]'::jsonb)$$,
  '42501', null,
  'anon cannot execute valid_project_markers'
);
select throws_ok(
  $$select internal.valid_project_movements('[]'::jsonb)$$,
  '42501', null,
  'anon cannot execute valid_project_movements'
);

reset role;
select is(
  (select view_count from public.projects where id = '20000000-0000-4000-8000-000000000102'),
  1,
  'view_count incremented on existing valid published project'
);

select * from finish();

rollback;
