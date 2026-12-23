/**
 * Pure helpers shared by the workspace and gallery screens: display
 * formatting and the rename rule. Facts in, strings out — no storage or React
 * knowledge, so every piece is testable in isolation.
 */

/**
 * Last-modified as a relative stamp — "Just now", "5m ago", "3h ago",
 * "2d ago", "3w ago" — falling back to an ISO date once the stamp is eight
 * weeks old. Future timestamps (clock skew) read as "Just now".
 */
export function formatUpdatedAt(epochMs: number, now: number): string {
  if (!Number.isFinite(epochMs)) return '';
  const age = Math.max(0, now - epochMs);
  const MIN = 60_000;
  const HOUR = 3_600_000;
  const DAY = 86_400_000;
  const WEEK = 7 * DAY;
  if (age < MIN) return 'Just now';
  if (age < HOUR) return `${Math.floor(age / MIN)}m ago`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h ago`;
  if (age < WEEK) return `${Math.floor(age / DAY)}d ago`;
  if (age < 8 * WEEK) return `${Math.floor(age / WEEK)}w ago`;
  return new Date(epochMs).toISOString().slice(0, 10);
}

/** A count and its noun, pluralised — "21 markers", "1 recording". */
export function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Maximum characters allowed for a project's editable name (mirrors the DB limit). */
export const PROJECT_NAME_MAX_LENGTH = 200;

/** Maximum characters allowed for a recording's canonical title (mirrors the DB limit). */
export const RECORDING_TITLE_MAX_LENGTH = 500;

export type ProjectNameValidation =
  | { ok: true; name: string }
  | { ok: false; message?: string };

/**
 * The rename rule: the new name must be non-empty after trimming, different
 * from the current one, and within the 200-character limit. An empty or
 * identical name means "keep the current name" — the caller exits the edit
 * without saving; an over-long name carries a message so the caller says why
 * it was refused.
 */
export function validateProjectName(raw: string, current: string): ProjectNameValidation {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === current) return { ok: false };
  if (trimmed.length > PROJECT_NAME_MAX_LENGTH) {
    return {
      ok: false,
      message: `Project name must be at most ${PROJECT_NAME_MAX_LENGTH} characters.`,
    };
  }
  return { ok: true, name: trimmed };
}
