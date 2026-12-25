import { DomainError } from './errors';
import { newId } from './id';
import type { Marker } from './marker';
import type { Movement } from './movement';
import { movementForTime } from './movement';

export const ALIAS_MAX_LENGTH = 16;

function assertValidTime(time: number): void {
  if (!Number.isFinite(time) || time < 0) {
    throw new DomainError(
      `Marker time must be a finite, non-negative number of seconds; got ${time}.`,
      'invalid-time',
    );
  }
}

function findIndex(markers: readonly Marker[], id: string): number {
  const index = markers.findIndex((m) => m.id === id);
  if (index === -1) {
    throw new DomainError(`No marker with id "${id}".`, 'marker-not-found');
  }
  return index;
}

function updateAt(
  markers: readonly Marker[],
  index: number,
  patch: Partial<Marker>,
): Marker[] {
  return markers.map((m, i) => (i === index ? { ...m, ...patch } : m));
}

const lower = (s: string) => s.toLowerCase();

/**
 * Trims one marker's aliases and enforces the rules it can break on its own:
 * non-empty, ≤ ALIAS_MAX_LENGTH, and no repeats within the set. These are the
 * rules a stored document must satisfy to be read. Uniqueness against other
 * markers is deliberately not one of them (see `validateAliases`). Returns the
 * normalized aliases.
 */
export function normalizeAliases(raw: readonly string[]): string[] {
  const aliases = raw.map((alias) => {
    const trimmed = alias.trim();
    if (trimmed.length === 0) {
      throw new DomainError('Aliases must not be empty.', 'alias-empty');
    }
    if (trimmed.length > ALIAS_MAX_LENGTH) {
      throw new DomainError(
        `Aliases must be at most ${ALIAS_MAX_LENGTH} characters; got "${trimmed}".`,
        'alias-too-long',
      );
    }
    return trimmed;
  });

  const withinSet = new Set<string>();
  for (const alias of aliases) {
    if (withinSet.has(lower(alias))) {
      throw new DomainError(`Alias "${alias}" is repeated.`, 'alias-duplicate');
    }
    withinSet.add(lower(alias));
  }

  return aliases;
}

/**
 * Normalizes aliases being given to a marker and refuses one already used,
 * case-insensitively, by another marker in the same movement. Names restart per
 * movement as labels do, because a score's bar numbers do (ADR-0005); with no
 * movements the whole recording is one group. Aliases are never checked against
 * derived labels.
 *
 * This is a rule about naming a mark, not about the stored document: membership
 * is derived from time, so moving a mark or a boundary can bring two marks with
 * the same name together, and that must neither block the move nor make the
 * project unreadable.
 */
function validateAliases(
  raw: readonly string[],
  markers: readonly Marker[],
  own: Pick<Marker, 'id' | 'time'>,
  movements: readonly Movement[],
): string[] {
  const aliases = normalizeAliases(raw);
  const groupOf = (time: number) => movementForTime(movements, time)?.id ?? null;
  const ownGroup = groupOf(own.time);

  const taken = new Set<string>();
  for (const m of markers) {
    if (m.id === own.id || groupOf(m.time) !== ownGroup) continue;
    for (const alias of m.aliases) {
      taken.add(lower(alias));
    }
  }

  for (const alias of aliases) {
    if (taken.has(lower(alias))) {
      throw new DomainError(
        movements.length === 0
          ? `Alias "${alias}" is already used by another marker.`
          : `Alias "${alias}" is already used by another marker in this movement.`,
        'alias-duplicate',
      );
    }
  }

  return aliases;
}

export function addMarker(
  markers: readonly Marker[],
  marker: Marker,
  movements: readonly Movement[] = [],
): Marker[] {
  assertValidTime(marker.time);
  if (markers.some((m) => m.id === marker.id)) {
    throw new DomainError(
      `A marker with id "${marker.id}" already exists.`,
      'duplicate-marker-id',
    );
  }
  const aliases = validateAliases(marker.aliases, markers, marker, movements);
  return [...markers, { ...marker, aliases }];
}

export function removeMarker(markers: readonly Marker[], id: string): Marker[] {
  const index = findIndex(markers, id);
  return markers.filter((_, i) => i !== index);
}

export function moveMarker(markers: readonly Marker[], id: string, time: number): Marker[] {
  assertValidTime(time);
  const index = findIndex(markers, id);
  return updateAt(markers, index, { time });
}

/**
 * The steps a row can be corrected by: a tenth of a second — the fine one, for
 * human reaction time, since a mark pressed at the moment a landmark is heard
 * always lands late by about that much — a half second, and a whole one.
 *
 * The bracket keys take two of them (ADR-0007): the tenth, and the tenth
 * widened to a whole second by `Shift`. The half is the decks' own coarse step
 * (T71) — the step the tenth takes five of, reached in one press — and the keys
 * do not carry it, because a key that reached it would be a third spelling of a
 * step the same finger already has.
 */
export const NUDGE_STEP_SECONDS = 0.1;
export const NUDGE_HALF_STEP_SECONDS = 0.5;
export const NUDGE_COARSE_STEP_SECONDS = 1;

/**
 * The time a mark lands on when nudged by `delta`, floored at the recording's
 * start. A nudge past zero has run out of room, so it lands on the floor rather
 * than on a time the domain would refuse — a held key is not a mistake to
 * complain about.
 *
 * The floor is the only bound. The recording's end is deliberately not one: the
 * duration is a soft fact (ADR-0006) — the stored value is a fallback and a
 * measurement may never arrive — so it is not a limit the domain can hold a
 * gesture to. The result keeps the full float precision the marker model
 * carries; rounding belongs to the display.
 */
export function nudgedTime(time: number, delta: number): number {
  return Math.max(0, time + delta);
}

export function setAliases(
  markers: readonly Marker[],
  id: string,
  rawAliases: string[],
  movements: readonly Movement[] = [],
): Marker[] {
  const index = findIndex(markers, id);
  const aliases = validateAliases(rawAliases, markers, markers[index], movements);
  return updateAt(markers, index, { aliases });
}

export function createMarker(time: number): Marker {
  assertValidTime(time);
  return { id: newId(), time, aliases: [], createdAt: Date.now() };
}
