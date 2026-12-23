import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addMarker,
  addMovement,
  createMarker,
  createMovement,
  parseMarkers,
  parseMovements,
  setAliases,
} from '../domain';
import type { Marker, Movement } from '../domain';

const rowLimitsTestSqlUrl = resolve(process.cwd(), 'supabase/tests/projects_row_limits.test.sql');

/**
 * Extracts every `-- FIXTURE: <name>` JSON payload embedded in the pgTAP test
 * file, and verifies each fixture actually appears as a SQL jsonb literal in
 * the test file so the SQL tests and Vitest cross-check can never drift apart.
 */
function readSqlFixtures(sql: string): Map<string, unknown> {
  const fixtures = new Map<string, unknown>();
  const pattern = /^-- FIXTURE: ([a-z0-9_]+)\n-- (.+)$/gm;
  for (const match of sql.matchAll(pattern)) {
    const [, name, rawJson] = match;
    expect(sql, `fixture "${name}" must appear verbatim in a SQL jsonb literal`).toContain(
      `'${rawJson}'::jsonb`,
    );
    fixtures.set(name, JSON.parse(rawJson));
  }
  return fixtures;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('row-limits SQL fixtures match app domain functions and parsers (T141)', () => {
  const sql = readFileSync(rowLimitsTestSqlUrl, 'utf8');
  const fixtures = readSqlFixtures(sql);

  it('produces the exact empty and multi-movement documents tested against Postgres using domain functions', () => {
    // Empty project: initial empty arrays accepted by the DB.
    expect(fixtures.get('domain_empty_markers')).toEqual([]);
    expect(fixtures.get('domain_empty_movements')).toEqual([]);

    // Multi-movement project with aliases, constructed through the domain's own
    // write functions (createMarker, addMarker, setAliases, createMovement, addMovement).
    const markerUuids: `${string}-${string}-${string}-${string}-${string}`[] = [
      '30000000-0000-4000-8000-000000000001',
      '30000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '30000000-0000-4000-8000-000000000004',
      '30000000-0000-4000-8000-000000000005',
    ];
    const movementUuids: `${string}-${string}-${string}-${string}-${string}`[] = [
      '40000000-0000-4000-8000-000000000001',
      '40000000-0000-4000-8000-000000000002',
      '40000000-0000-4000-8000-000000000003',
    ];
    const uuidQueue = [...markerUuids, ...movementUuids];
    vi.spyOn(crypto, 'randomUUID').mockImplementation(() => uuidQueue.shift()!);
    let now = 1787184000000;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      const stamp = now;
      now += 1000;
      return stamp;
    });

    let markers: Marker[] = [];
    const m1 = createMarker(15.5);
    markers = addMarker(markers, m1);
    markers = setAliases(markers, m1.id, ['Exposition']);
    const m2 = createMarker(142.25);
    markers = addMarker(markers, m2);
    markers = setAliases(markers, m2.id, ['Theme 2', 'B1']);
    const m3 = createMarker(412.5);
    markers = addMarker(markers, m3);
    const m4 = createMarker(680);
    markers = addMarker(markers, m4);
    markers = setAliases(markers, m4.id, ['Recap']);
    const m5 = createMarker(1025.75);
    markers = addMarker(markers, m5);
    markers = setAliases(markers, m5.id, ['Coda']);

    let movements: Movement[] = [];
    movements = addMovement(movements, createMovement('I. Allegro', 0));
    movements = addMovement(movements, createMovement('II. Adagio', 412.5));
    movements = addMovement(movements, createMovement('III. Finale', 980.25));

    expect(markers).toEqual(fixtures.get('domain_multi_markers'));
    expect(movements).toEqual(fixtures.get('domain_multi_movements'));
  });

  it('parses every accepted markers and movements fixture from the SQL tests via parseMarkers and parseMovements', () => {
    const markerFixtures = [...fixtures.entries()].filter(([name]) => name.includes('markers'));
    const movementFixtures = [...fixtures.entries()].filter(([name]) => name.includes('movements'));

    expect(markerFixtures.length).toBeGreaterThanOrEqual(3);
    expect(movementFixtures.length).toBeGreaterThanOrEqual(3);

    for (const [name, doc] of markerFixtures) {
      expect(() => parseMarkers(doc), `parseMarkers should accept ${name}`).not.toThrow();
    }
    for (const [name, doc] of movementFixtures) {
      expect(() => parseMovements(doc), `parseMovements should accept ${name}`).not.toThrow();
    }

    // The generated boundary documents accepted by the SQL tests also parse cleanly.
    const twoThousandMarkers = Array.from({ length: 2000 }, (_, idx) => ({
      id: `m${idx + 1}`,
      time: idx + 1,
      aliases: [],
      createdAt: 0,
    }));
    expect(parseMarkers(twoThousandMarkers)).toHaveLength(2000);

    const paddedMarker = [
      { id: 'm1', time: 0, aliases: [], createdAt: 0, pad: 'a'.repeat(524_200) },
    ];
    expect(parseMarkers(paddedMarker)).toHaveLength(1);

    const twoHundredMovements = Array.from({ length: 200 }, (_, idx) => ({
      id: `mv${idx + 1}`,
      name: `M${idx + 1}`,
      start: idx + 1,
    }));
    expect(parseMovements(twoHundredMovements)).toHaveLength(200);

    const paddedMovement = [
      { id: 'mv1', name: 'I', start: 0, pad: 'a'.repeat(65_400) },
    ];
    expect(parseMovements(paddedMovement)).toHaveLength(1);
  });
});
