import { describe, expect, it } from 'vitest';
import { marker } from '../test/marker-fixture';
import { serverProject } from '../test/server-project-fixture';
import { ProjectsError } from './errors';
import {
  parseProjectRow,
  requiresExplicitSave,
  returnsToReview,
  summarizeProject,
  type ProjectSummary,
  type ServerProject,
} from './types';

/** A PostgREST row as `select *` returns it — snake_case, ISO timestamps. */
function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'a5cff0b4-0000-4000-8000-000000000001',
    owner_id: 'user-1',
    name: 'Brahms Op. 118 No. 2',
    recording_title: 'Brahms: Klavierstücke, Op. 118',
    video_id: 'dQw4w9WgXcQ',
    duration: 123.456,
    markers: [marker('m1', 10, ['Recap'], 1), marker('m2', 20, [], 2)],
    movements: [],
    naming: 'letters',
    visibility: 'public',
    publication_status: 'published',
    created_at: '2026-08-28T12:00:00Z',
    updated_at: '2026-08-28T12:00:00Z',
    ...overrides,
  };
}

/** The expected parse of the default row — the contract each override changes. */
function expected(overrides: Partial<ServerProject> = {}): ServerProject {
  return {
    id: 'a5cff0b4-0000-4000-8000-000000000001',
    name: 'Brahms Op. 118 No. 2',
    recordingTitle: 'Brahms: Klavierstücke, Op. 118',
    videoId: 'dQw4w9WgXcQ',
    duration: 123.456,
    markers: [marker('m1', 10, ['Recap'], 1), marker('m2', 20, [], 2)],
    movements: [],
    naming: 'letters',
    visibility: 'public',
    publicationStatus: 'published',
    createdAt: Date.parse('2026-08-28T12:00:00Z'),
    updatedAt: Date.parse('2026-08-28T12:00:00Z'),
    version: '2026-08-28T12:00:00Z',
    ...overrides,
  };
}

function expectInvalid(value: unknown): void {
  expect(() => parseProjectRow(value)).toThrow(ProjectsError);
}

describe('parseProjectRow', () => {
  it('maps a full projects row to the app\'s camelCase project, timestamps as epoch ms', () => {
    expect(parseProjectRow(row())).toEqual(expected());
  });

  it('preserves the exact updated_at text (microseconds included) as version for conditional writes', () => {
    const raw = '2026-08-28T12:00:00.123456+00:00';
    const parsed = parseProjectRow(row({ updated_at: raw }));
    expect(parsed.updatedAt).toBe(Date.parse(raw));
    expect(parsed.version).toBe(raw);
  });

  it('parses markers and movements through the domain\'s own rules', () => {
    const withMovements = row({
      movements: [
        { id: 'mv1', name: 'I · Allegro', start: 0 },
        { id: 'mv2', name: 'II · Andante', start: 600 },
      ],
    });
    expect(parseProjectRow(withMovements).movements).toEqual([
      { id: 'mv1', name: 'I · Allegro', start: 0 },
      { id: 'mv2', name: 'II · Andante', start: 600 },
    ]);
    // A movement that violates the domain rule (non-increasing start) rejects.
    expectInvalid(
      row({
        movements: [
          { id: 'mv1', name: 'I', start: 10 },
          { id: 'mv2', name: 'II', start: 5 },
        ],
      }),
    );
  });

  it('rejects a row with a blank name or recording title — the table\'s own btrim rule', () => {
    expectInvalid(row({ name: '   ' }));
    expectInvalid(row({ recording_title: '' }));
  });

  it('rejects a video_id that is not the 11-character shape', () => {
    expectInvalid(row({ video_id: 'not-a-video-id' }));
    expectInvalid(row({ video_id: 'short' }));
  });

  it('rejects a non-finite or negative duration', () => {
    expectInvalid(row({ duration: NaN }));
    expectInvalid(row({ duration: -1 }));
    expectInvalid(row({ duration: '123' }));
  });

  it('rejects a visibility or publication status outside the review vocabulary', () => {
    expectInvalid(row({ visibility: 'everyone' }));
    expectInvalid(row({ publication_status: 'live' }));
  });

  it('reads the naming the project holds, and rejects one outside the vocabulary', () => {
    // The signed-in reader is strict, because the column is the app's own
    // schema: a value the domain cannot name is the database's fault, thrown
    // loudly rather than silently defaulted. (The anonymous reader degrades
    // instead — see read.test.ts.)
    expect(parseProjectRow(row({ naming: 'measures' })).naming).toBe('measures');
    expect(parseProjectRow(row({ naming: 'numbers' })).naming).toBe('numbers');
    expectInvalid(row({ naming: 'aliases' }));
    expectInvalid(row({ naming: 'labels' }));
  });

  it('rejects timestamps nothing can parse', () => {
    expectInvalid(row({ created_at: 'not-a-date' }));
    expectInvalid(row({ updated_at: 0 }));
  });

  it('rejects a non-object row entirely', () => {
    expectInvalid(null);
    expectInvalid([]);
    expectInvalid('a row');
  });
});

describe('summarizeProject', () => {
  it('derives the workspace row: content facts, marker count, and review state', () => {
    const summary: ProjectSummary = {
      id: 'a5cff0b4-0000-4000-8000-000000000001',
      name: 'Brahms Op. 118 No. 2',
      recordingTitle: 'Brahms: Klavierstücke, Op. 118',
      videoId: 'dQw4w9WgXcQ',
      duration: 123.456,
      markerCount: 2,
      naming: 'letters',
      visibility: 'public',
      publicationStatus: 'published',
      updatedAt: Date.parse('2026-08-28T12:00:00Z'),
    };
    expect(summarizeProject(parseProjectRow(row()))).toEqual(summary);
  });
});

describe('returnsToReview', () => {
  /** A review state shorthand — public by default, so tests name only what varies. */
  const review = (overrides: Partial<{ visibility: 'public' | 'private'; publicationStatus: 'pending' | 'published' | 'rejected' }> = {}) => ({
    visibility: 'public' as const,
    publicationStatus: 'published' as const,
    ...overrides,
  });

  it('is true when a save returned a public, non-pending project to the queue', () => {
    expect(returnsToReview(review(), review({ publicationStatus: 'pending' }))).toBe(true);
  });

  it('is false when the server kept the edited project published — a trusted edit', () => {
    expect(returnsToReview(review(), review())).toBe(false);
  });

  it('is false for a project that was already pending — nothing was "returned"', () => {
    expect(returnsToReview(review({ publicationStatus: 'pending' }), review({ publicationStatus: 'pending' }))).toBe(false);
  });

  it('is false for a private project — private work never enters review', () => {
    expect(returnsToReview(review({ visibility: 'private' }), review({ visibility: 'private', publicationStatus: 'pending' }))).toBe(false);
  });
});

describe('requiresExplicitSave', () => {
  /** A review state shorthand — public by default, so tests name only what varies. */
  const project = (overrides: Partial<{ visibility: 'public' | 'private'; publicationStatus: 'pending' | 'published' | 'rejected' }> = {}) =>
    serverProject({
      visibility: 'public' as const,
      publicationStatus: 'published' as const,
      ...overrides,
    });

  it('is true for a published public project — a write takes it off the gallery', () => {
    expect(requiresExplicitSave(project())).toBe(true);
  });

  it('is true for a rejected public project — a write returns it to review too', () => {
    expect(requiresExplicitSave(project({ publicationStatus: 'rejected' }))).toBe(true);
  });

  it('is false for a public project still pending — it is in the queue already', () => {
    expect(requiresExplicitSave(project({ publicationStatus: 'pending' }))).toBe(false);
  });

  it('is false for a private project — nothing outside the owner’s account is at risk', () => {
    expect(requiresExplicitSave(project({ visibility: 'private' }))).toBe(false);
  });
});
