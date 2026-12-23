import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { MouseEvent, ReactNode, RefObject } from 'react';
import { Link } from 'react-router';
import type { LabeledMarker } from '../domain';
import type { Movement, Naming } from '../domain';
import { markerIdentity, markerReading, markerTitle, movementForTime } from '../domain';
import { formatTime, formatWholeSeconds } from '../domain/time';
import type { NudgeControl } from './nudgeControls';
import { nudgeControls } from './nudgeControls';
import { revealDelay, revealScroll } from './revealScroll';

/**
 * How long the panel leaves the list alone after the reader has scrolled it by
 * hand. Long enough to read a few rows, short enough that the list does not
 * feel stuck once they stop.
 */
const MANUAL_SCROLL_GRACE_MS = 3000;

/** Key identifying an uncommitted text draft for one editable row field (T131). */
export type DraftFieldKey =
  | `marker-alias:${string}`
  | `marker-time:${string}`
  | `movement-name:${string}`
  | `movement-time:${string}`;

/**
 * The panel's editing surface (T56, T57, T58, T59). Supplied only by the
 * markings page, where a mark can be placed, named, corrected and removed and a
 * movement boundary can be set, named, re-timed and deleted; absent on the
 * practice surface and the read-only public view, which then carry no control
 * that could change either.
 *
 * Naming and deleting act on the row they are in, so neither needs a row chosen
 * first — and a movement is named in its own header, the same way. Correcting
 * needs no choice either (T64): the block sits on the **active row**, which the
 * page derives from the playhead rather than holding, so nothing can be left
 * aimed at a row that has gone. The one thing that moves the block off that row
 * — a caret sitting in one of a pinned row's own fields (T64, T69) — arrives as
 * `onPin` and `onReleasePin`, and the row it resolves to arrives as `blockRowId`.
 */
export interface MarkersAuthoring {
  /** Places a mark at the playhead. */
  onAddMarker(): void;
  /**
   * Places a movement boundary at the playhead (T58), named provisionally —
   * movements are markers' peers (ADR-0007), so a boundary is set where the
   * student hears it, exactly as a mark is.
   */
  onAddMovement(): void;
  /**
   * Why a movement could not be placed at all (T58) — the domain's own refusal
   * when the playhead sits on a boundary that already exists. Shown beside the
   * control that made the attempt, since a create that refused has no movement
   * of its own to hang the complaint on.
   */
  movementAddError: string | null;
  /**
   * Commits a name for the movement. Returns the name the movement holds once
   * the attempt is over — the normalized text on success, the unchanged stored
   * name when the domain refused it — so the field can be put back to the truth
   * without the panel re-reading a record it has not seen yet, as the alias
   * field is.
   */
  onMovementName(movement: Movement, name: string): string;
  /**
   * The movement name the domain refused and the guidance it gave, for the
   * field that caused it. The header it names shows the message; every other
   * header is quiet.
   */
  movementNameError: { movementId: string; message: string } | null;
  /**
   * Re-times the movement to a typed time (T59). Returns the time it holds once
   * the attempt is over — the exact time on success, the unchanged stored start
   * when the domain refused the text or the boundary it named — so the field
   * can be put back to the truth without the panel re-reading a record it has
   * not seen yet, as the alias and correction fields are.
   */
  onMovementTime(movement: Movement, text: string): string;
  /**
   * The movement time the domain refused and the guidance it gave, for the
   * field that caused it. The header it names shows the message whether or not
   * it still carries the block; every other movement's is quiet.
   */
  movementTimeError: { movementId: string; message: string } | null;
  /**
   * Nudges the movement's boundary by `delta` seconds, negative for earlier.
   * The movement twin of a mark's nudge, and the same four steps: a boundary
   * set at the playhead lands late by reaction time, exactly as a mark does.
   */
  onNudgeMovement(movement: Movement, delta: number): void;
  /**
   * Removes the movement. The markers inside it are not removed with it — they
   * fall into whatever movement now runs over their time, and their labels are
   * redrawn (T59, ADR-0007). The panel says so before the control is used.
   */
  onDeleteMovement(movement: Movement): void;
  /** Whether the recording's load has settled — the Add controls are inert until it has. */
  addDisabled: boolean;
  /**
   * Commits an alias for the marker; an empty value clears it. Returns the
   * alias the marker holds once the attempt is over — the normalized text on
   * success, the unchanged stored alias when the domain refused it — so the
   * field can be put back to the truth without the panel re-reading a record
   * it has not seen yet.
   */
  onAlias(marker: LabeledMarker, alias: string): string;
  /**
   * The alias the domain refused and the guidance it gave, for the field that
   * caused it. The row it names shows the message; every other row is quiet.
   */
  aliasError: { markerId: string; message: string } | null;
  /** Removes the marker. */
  onDelete(marker: LabeledMarker, options?: { fromKeyboard?: boolean }): void;
  /**
   * The caret entered one of a row's own fields (T64) — its time, or the name
   * beside its label (T69). That row holds the block — it becomes `blockRowId` —
   * until `onReleasePin`, whatever the playhead does in the meantime, so a time
   * being typed is not re-seeded and a name half-typed is not unmounted out from
   * under the typist by the next mark going by, and the row a correction is
   * being given is not scrolled away from them.
   *
   * The pin is armed by the caret entering one of the row's fields and released
   * when it has left them all, and by nothing else. A nudge-button click is
   * deliberately not a trigger: Safari on macOS does not focus a button on
   * click, so the same gesture would pin there and not in Chrome — and it has
   * nothing left to buy, now that a nudge takes the playhead with it.
   */
  onPin(id: string): void;
  /** The caret left the row's fields. The block goes back to following the playhead. */
  onReleasePin(): void;
  /**
   * Nudges the marker by `delta` seconds, negative for earlier. The one action
   * `[`, `]` and the block's own controls all take, so a correction is the same
   * correction however it was made.
   */
  onNudge(marker: LabeledMarker, delta: number): void;
  /**
   * Whether `Shift` is held right now, as the keyboard has it (T71) — the state
   * the correction decks read before a press, so that what a control shows and
   * what it takes are one reading of one fact.
   *
   * It comes from the page rather than from the block, and that is the whole
   * reason it is here. The block follows the playhead, so it is unmounted from
   * one row and mounted on the next as the student works through a recording —
   * and a modifier is a fact about the keyboard, not about the row. A block
   * that read it once per mount would come back saying `±0.5s` with the key
   * still down, and a student holding `Shift` for a whole second would take a
   * half. The page is the surface that stays mounted, so the page is where the
   * reading lives; the hook that reads the keyboard is `useShiftHeld`.
   */
  shiftHeld: boolean;
  /**
   * Commits a typed time for the marker. Returns the time the marker holds once
   * the attempt is over — the exact time on success, the unchanged stored one
   * when the domain refused the text — so the field can be put back to the truth
   * without the panel re-reading a record it has not seen yet, as the alias
   * field is.
   */
  onTime(marker: LabeledMarker, text: string): string;
  /**
   * The time the domain refused and the guidance it gave, for the field that
   * caused it. The row it names shows the message whether or not it still
   * carries the block; every other row is quiet.
   */
  timeError: { markerId: string; message: string } | null;
  /**
   * Uncommitted text for fields whose current value differs from the stored
   * value (T131), keyed by `DraftFieldKey`. Keeping drafts in the page lets
   * exit guards, Save, and Safari-style nudge clicks see text before blur.
   */
  drafts: Readonly<Record<string, string>>;
  /** Records or clears a field's uncommitted text relative to its stored value. */
  onDraftChange(key: DraftFieldKey, value: string, storedValue: string): void;
  /**
   * Marks the start of a pointer press on a nudge button for row `id`, so the
   * blur it causes neither releases the pin nor commits before `click` runs.
   */
  onNudgeStart(id: string): void;
  /** Whether a pointer press is currently active on a nudge button for row `id`. */
  isPressingNudge(id: string): boolean;
  /**
   * Whether the leave prompt is open. While it is, blurs caused by answering
   * Stay or Discard must neither commit pending text nor release the pin.
   */
  navBlocked: boolean;
}

export interface MarkersPanelProps {
  /** Markers with derived labels, in time order. */
  markers: LabeledMarker[];
  /**
   * The recording's movements (ADR-0005). Empty means a flat, ungrouped list —
   * exactly the pre-movement panel. When present, markers group under a sticky
   * movement header and labels restart at A within each movement.
   */
  movements: Movement[];
  /**
   * How the project names its marks (T72). The rows read it, so a project kept
   * by measure shows bar numbers and one kept in letters shows `A — Recap`;
   * the accessibility names and the label a corrected row edits read it too,
   * which is why it is the panel's rather than any one row's.
   */
  naming: Naming;
  /** The known recording duration, seconds — row times divide by it. */
  duration: number;
  /**
   * The passed marker's id — the most recently passed mark, or null before the
   * first mark (the recording's Start has no marker of its own). This is the row
   * the panel tints, and what the reveal follows when it has nothing better to
   * follow. A boundary holding the playhead does not change it: the tint is the
   * passed mark's, and a boundary is not a mark.
   */
  passedId: string | null;
  /**
   * The id of the row carrying the correction block (T64) — the **active row**
   * (ADR-0007, amended 2026-09-24), or the row a caret is holding the block on
   * instead. Supplied by the markings page, which derives it: that is the one
   * surface with a block to place, and the one holding the pin. The precedence
   * — a pin over the playhead — is resolved there and read here, so the row the
   * block is drawn in is the row the page corrects, by construction.
   *
   * A surface without a block passes nothing and reveals the passed marker, as
   * it always has.
   */
  blockRowId?: string | null;
  /**
   * A row was clicked. The player jumps to the marker and never interrupts
   * playback — this is the jump and only the jump. On the markings page the
   * click is also the row's own word for which row it asked for (#220): a
   * mark's row, even one standing on a movement boundary, which the playhead
   * alone cannot tell apart from it.
   */
  onSeek(marker: LabeledMarker): void;
  /** A movement header was clicked. The player jumps to the movement's start. */
  onSeekMovement(movement: Movement): void;
  /**
   * A measured cap on the list, so its bottom stays within the video's. When
   * omitted the stylesheet's fixed cap owns the scroll — the stacked layout,
   * where there is no video bottom to stay within.
   */
  maxHeight?: number;
  /**
   * The markings page's address — the quiet way in from the panel (T55),
   * rendered beside the heading. The panel already holds the marks, so the
   * door sits where the intent forms. Omitted in a read-only session, which
   * offers no way in at all.
   */
  markingsHref?: string;
  /**
   * What the panel may do to its marks and its movements, supplied only by the
   * markings page (T56, T57, T58). Present, the head carries Add marker and Add
   * movement, the rows carry the delete control, and — on the active row — the
   * alias field (T69) and the correction block that nudges the row and takes an
   * exact time for it, and a movement's header becomes the field its name is
   * edited in; absent, the panel is the browsing list the practice surface and
   * the read-only view have always shown, with no control that could change
   * either. Which row is the active one is `blockRowId`'s to say: this surface
   * alone does not put a field on any row.
   */
  authoring?: MarkersAuthoring;
}

export interface MarkersHeadProps {
  /** The control beside the heading — whatever this surface offers where the marks are. */
  children?: ReactNode;
}

/**
 * The markers column's head: the heading, and the one control this surface puts
 * beside it. Shared so an empty column and a filled one read as the same column
 * in two states (T55) rather than two surfaces — the markings page's first
 * paint and its marked one carry the same head above them.
 */
export function MarkersHead({ children }: MarkersHeadProps) {
  return (
    <div className="player-markers-head">
      <h2 className="player-markers-heading">Markers</h2>
      {children}
    </div>
  );
}

/**
 * What the column's two add controls take. They are the same act against
 * different nouns — set something at the playhead — so they take the same
 * shape, and each prop is named for the thing its control adds: beside
 * `onAddMovement`, a bare `onAdd` would read as either.
 */
export interface MarkingsAddControlsProps {
  /** Places a mark at the playhead. */
  onAddMarker(): void;
  /** Places a movement boundary at the playhead. */
  onAddMovement(): void;
  /** Why the last attempt to place a movement was refused, or null while none was. */
  movementAddError: string | null;
  /** Whether the recording has settled; both controls are inert until it has. */
  addDisabled: boolean;
}

/**
 * The two things a markings column can be given: a mark, and a boundary. Shared
 * by the panel's head and the empty column's prompt so the two read as the same
 * column in two states (T55) — the actions a project can be started with are
 * the actions it can be added to.
 *
 * Both are the pointer's way to do what a key does. Marking is a listening pass
 * and the keys are what keep the hands on the recording, but a key alone would
 * make the column's purpose unreachable without a keyboard — so each action
 * also exists here, where the marks land, inert until the playhead means
 * something. A boundary is placed by ear for the same reason a mark is: the
 * student hears the movement begin, and it goes there (T58).
 *
 * The movement control carries its own refusal because a create that was
 * refused left no movement behind to hang the complaint on: the message belongs
 * beside the control that made the attempt, not in a row.
 */
export function MarkingsAddControls({
  onAddMarker,
  addDisabled,
  onAddMovement,
  movementAddError,
}: MarkingsAddControlsProps) {
  return (
    <div className="markings-add-controls">
      <button
        type="button"
        className="markings-add"
        onClick={(event) => {
          onAddMarker();
          if (event.detail !== 0) event.currentTarget.blur();
        }}
        disabled={addDisabled}
      >
        Add marker
      </button>
      <button
        type="button"
        className="markings-add-movement"
        onClick={(event) => {
          onAddMovement();
          if (event.detail !== 0) event.currentTarget.blur();
        }}
        disabled={addDisabled}
      >
        Add movement
      </button>
      {movementAddError !== null && (
        <p role="alert" className="markings-add-error">
          {movementAddError}
        </p>
      )}
    </div>
  );
}

/**
 * The trash glyph the delete control shows (T66) — the first SVG in the
 * interface, and inline for that reason: the app has no icon library, and this
 * adds none.
 *
 * It is stroked in `currentColor`, so the ink it is drawn in is the control's
 * own rather than a colour of its own, and it is `aria-hidden`, because the
 * words that say what it destroys are the control's name: a glyph announced
 * beside them would say the same thing twice, in a shape no screen reader has a
 * word for.
 */
function TrashGlyph() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">
      <path
        d="M3.2 4.6h9.6M6.4 4.6V3.2h3.2v1.4M4.8 4.6l.55 8.1a1 1 0 0 0 1 .95h3.3a1 1 0 0 0 1-.95l.55-8.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

interface DeleteControlProps {
  /** What this control destroys, in words — its accessible name, and its title. */
  label: string;
  onDelete(event: MouseEvent<HTMLButtonElement>): void;
  /** Optional ref so a cancelled inline confirmation can return focus here. */
  buttonRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * The delete control both kinds of row carry (T66): one component, so a mark's
 * trash and a movement's are the same glyph drawn the same way, and neither can
 * drift from the other.
 *
 * The glyph costs no one the word. The accessible name is still `Delete marker
 * A`, and the control says the same thing to a pointer through its title,
 * because a picture is not something a pointer can be told to read. The word
 * also survives where it is an *answer* rather than a control: a movement's
 * delete still raises its question first, and that question's confirming button
 * still reads `Delete` — the glyph replaces the control that asks, not the one
 * that answers.
 */
function DeleteControl({ label, onDelete, buttonRef }: DeleteControlProps) {
  return (
    <button
      ref={buttonRef}
      type="button"
      className="markings-delete"
      aria-label={label}
      title={label}
      onClick={onDelete}
    >
      <TrashGlyph />
    </button>
  );
}

interface ClockProps {
  /** The mark or movement this clock reads the time of — what a click jumps to. */
  name: string;
  /** The reading itself, in whole seconds — the music stand's reading. */
  time: string;
  /** What the click is: seek the recording to the row this clock is on. */
  onJump(): void;
  /**
   * Whether the clock is a stop for the Tab key (T70). It is one on a movement's
   * header and not on a mark's row: `↑`/`↓` walk the marks and reach no
   * movement, so a boundary's clock is the keyboard's only way to that boundary,
   * while a mark's row is reached by the arrows — and a tab stop on every row of
   * a long list would be a wall of stops between the page and its own controls.
   */
  tabStop?: boolean;
}

/**
 * The clock both kinds of row read a time in (T70): one component, so a mark's
 * reading and a movement's are one control in one slot, in one face, and neither
 * can drift from the other by being built twice.
 *
 * It is a control and not a reading: a click seeks the recording to the row the
 * clock belongs to, which is what pointing at a time asks for. The control gives
 * the focus up afterwards, because it is a pointer target and not a focus stop —
 * left focused, the next Space would re-activate it, jumping back to the row
 * just clicked, instead of meaning play/pause, which is the key a student
 * presses most. A caret that activates a band's clock is not left holding
 * anything either way: the row it jumps to becomes the row being corrected, and
 * the exact-time field takes the slot the clock was in (T68).
 */
function Clock({ name, time, onJump, tabStop = false }: ClockProps) {
  return (
    <button
      type="button"
      className="player-marker-time"
      tabIndex={tabStop ? undefined : -1}
      title={`Jump to ${name}`}
      onClick={(event) => {
        onJump();
        event.currentTarget.blur();
      }}
    >
      {time}
    </button>
  );
}

/** Markers grouped under their movement; markers before the first movement (or with no movements) lead. */
interface MarkerGroup {
  movement: Movement | null;
  markers: LabeledMarker[];
}

/**
 * Markers partitioned by movement membership (latest start ≤ time), in
 * movement order. Markers before the first movement — or every marker when the
 * recording has no movements — form the leading, movement-less group.
 *
 * Every movement gets its group whether or not a mark falls in it (T58). A
 * movement is a fact about the recording and a place the recording can be
 * jumped to, not a heading a mark earns; and now that a boundary can be set
 * where the student hears one, a movement they have just placed must be
 * visible before they have marked anything inside it.
 */
function groupMarkers(
  markers: readonly LabeledMarker[],
  movements: readonly Movement[],
): MarkerGroup[] {
  const groups = movements.map((movement) => ({ movement, markers: [] as LabeledMarker[] }));
  const byId = new Map(groups.map((group) => [group.movement.id, group]));
  const leading = { movement: null, markers: [] as LabeledMarker[] };
  for (const marker of markers) {
    const movement = movementForTime(movements, marker.time);
    const group = movement !== null ? byId.get(movement.id) : undefined;
    (group ?? leading).markers.push(marker);
  }
  return leading.markers.length > 0 ? [leading, ...groups] : groups;
}

/**
 * The position of `revealId` among the rendered headers and marker rows, or -1
 * when absent. Passed as a dep to the reveal effect so a re-timed mark that
 * keeps its id but jumps across the list is still scrolled into view (T132).
 */
function rowPosition(
  groups: readonly MarkerGroup[],
  hasMovements: boolean,
  revealId: string | null,
): number {
  if (revealId === null) return -1;
  let index = 0;
  for (const group of groups) {
    if (hasMovements) {
      if (group.movement !== null && group.movement.id === revealId) return index;
      index += 1;
    }
    for (const marker of group.markers) {
      if (marker.id === revealId) return index;
      index += 1;
    }
  }
  return -1;
}

/**
 * The height of the sticky movement header the revealed row will sit under:
 * the row's nearest preceding movement `<li>`. Every header's containing block
 * is the whole list, so that one is the header still pinned when the row
 * reaches the band's top (any earlier header has been pushed out by it), and
 * its measured height is the inset even when a long movement name wraps past
 * the 35px the styles imply. 0 for a row in the leading, movement-less group —
 * and for a flat list, which has no headers at all.
 */
function pinnedHeaderInset(row: HTMLElement): number {
  for (let node = row.previousElementSibling; node !== null; node = node.previousElementSibling) {
    if (node instanceof HTMLElement && node.classList.contains('player-marker-movement')) {
      return node.getBoundingClientRect().height;
    }
  }
  return 0;
}

/**
 * The markers panel (player side column): one row per marker — `label — alias`
 * (the bare label when there's no alias) and the timestamp right-aligned in a
 * shared column — a click-to-jump surface that replaces the timeline flags
 * (T38). The passed marker's row is highlighted; the panel scrolls when
 * the list outgrows its band — the player measures that band against the
 * video's bottom, so a marker-heavy project never towers past the recording.
 * Rows are click-to-jump surfaces, not tab stops — keyboard users walk the
 * marks with ↑/↓. On the browsing surfaces the panel is pure navigation:
 * clicking seeks and nothing else. On the markings page, where a row can be
 * corrected (T57), clicking and walking are also what *get you there*: the click
 * seeks, the seek puts the playhead on that row, and the row the playhead is on
 * is the one carrying the correction block (T64).
 *
 * The panel follows the playhead: whenever the row it follows changes, the list
 * scrolls so that row sits at the top of its band. That covers a deliberate
 * jump — a row, a header, a bar click, an arrow key, the embedded player's own
 * controls — and playback simply crossing a boundary, because all of them
 * arrive the same way, as the playhead moving. While a caret sits in the
 * correction block's time field the panel follows that row instead, and does
 * not re-aim when the playhead moves under it: a time being given to one row is
 * not the playhead moving, and the row it is being given to must not slide out
 * from under the student typing it. The reader is the one other brake: a
 * hand scroll buys the list a few seconds of being left alone
 * (`MANUAL_SCROLL_GRACE_MS`), restarted by any further scroll while a reveal
 * is waiting — and a scroll with nothing waiting keeps the list outright,
 * until the playhead moves again.
 *
 * A movement header's jump therefore reveals the marker the seek actually
 * landed on, which is the last marker *before* the movement rather than the
 * movement's own first row: that is the row the playhead has last passed, and
 * the header the reader clicked sits directly under it, both visible together.
 * Revealing the header itself would put the highlight off-band instead.
 *
 * With movements (ADR-0005) the rows group under sticky, scroll-driven
 * movement headers that pin to the list's top and swap as the next movement's
 * group scrolls into place; clicking a header seeks to the movement's start.
 * Without them the panel is the flat list it always was.
 *
 * Given an `authoring` surface (T56, T57, T58, T59) the panel becomes the
 * markings page's own column: the head carries Add marker and Add movement, the
 * rows carry the delete control and — on the active row — the alias field
 * (T69), a movement's header carries its name, its jump and its own delete, and
 * the active row carries the correction block — a mark's exact time and
 * nudges, or a boundary's. The list
 * itself is untouched — the same grouping, the same derived labels, the same
 * reveal — because the marks a student edits are the marks they were reading a
 * moment ago. The reveal follows the row carrying the block, which is the
 * active row but for the one case where a caret is holding it elsewhere (see
 * `reveal`).
 */
export function MarkersPanel({
  markers,
  // Records saved before movements existed (ADR-0005) read the field back as
  // undefined — default it to the empty, ungrouped list the contract describes.
  movements = [],
  naming,
  duration,
  passedId,
  blockRowId,
  onSeek,
  onSeekMovement,
  maxHeight,
  markingsHref,
  authoring,
}: MarkersPanelProps) {
  const listRef = useRef<HTMLOListElement>(null);
  /**
   * The row carrying the correction block (T64), as the page resolved it: the
   * row a caret is holding, or — the ordinary case — the active row. Null on a
   * surface with no block at all, which has no block row to find and follows the
   * playhead as it always has.
   */
  const blockId = authoring === undefined ? null : (blockRowId ?? null);
  /** When the reader last scrolled the list themselves; null until they do. */
  const manualScrollAtRef = useRef<number | null>(null);
  /**
   * The position this panel last wrote to the list. Every assignment echoes
   * back as a `scroll` event, and an echo is not the reader — anything that
   * does not match is a hand scroll, which starts the grace period.
   */
  const writtenTopRef = useRef<number | null>(null);
  /** The reveal waiting out the grace period, while there is one. */
  const pendingRevealRef = useRef<number | undefined>(undefined);

  // The reveal, and the whole of the DOM half of it (the arithmetic and the
  // grace period are revealScroll's).
  //
  // The row is found by querying the DOM the current commit already produced
  // rather than through a ref onto the passed `<li>`: the query cannot read a
  // stale row, and it keeps working when the passed id moves to a different
  // row.
  const reveal = useCallback((): void => {
    const list = listRef.current;
    if (list === null) return;
    // The row the panel follows: the one carrying the correction block, which
    // is the active row but for the case the block is held elsewhere by a caret
    // in its time field. The field's own row is the student's statement of
    // which row they are giving a time to; while the caret is in it, the panel
    // holds that row still. On a surface with no block — the practice surface,
    // the read-only view — there is nothing to prefer and the panel is the
    // playhead's alone, as it has always been.
    const row =
      list.querySelector<HTMLElement>('li.correcting') ??
      list.querySelector<HTMLElement>('li.passed');
    if (row === null) return;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    list.scrollTop = revealScroll({
      scrollTop: list.scrollTop,
      clientHeight: list.clientHeight,
      scrollHeight: list.scrollHeight,
      listTop: listRect.top,
      rowTop: rowRect.top,
      headerInset: pinnedHeaderInset(row),
    });
    // Read the position back rather than trusting the one written: the
    // browser clamps it against the list's own ends, and it is the landed
    // value its echo will carry.
    writtenTopRef.current = list.scrollTop;
  }, []);

  /**
   * Reveals now, or at the end of whatever is left of the grace period. The
   * delay is read here and the row is read at fire time, so a deferred reveal
   * lands on the row it is following by *then* — which may be several
   * boundaries on from the one that queued it.
   */
  const scheduleReveal = useCallback((): void => {
    window.clearTimeout(pendingRevealRef.current);
    // Cleared, not just cancelled: the ref is what "a reveal is waiting" means
    // to the scroll handler, and a cancelled timer is not a waiting one.
    pendingRevealRef.current = undefined;
    const delay = revealDelay(manualScrollAtRef.current, Date.now(), MANUAL_SCROLL_GRACE_MS);
    if (delay === 0) {
      reveal();
      return;
    }
    pendingRevealRef.current = window.setTimeout(() => {
      pendingRevealRef.current = undefined;
      reveal();
    }, delay);
  }, [reveal]);

  useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const onScroll = (): void => {
      if (list.scrollTop === writtenTopRef.current) return;
      // Consumed: a later return to that exact position is the reader's, not
      // a straggling echo of this write.
      writtenTopRef.current = null;
      manualScrollAtRef.current = Date.now();
      // Only a reveal that is already waiting is re-armed. A scroll on its own
      // queues nothing: a reader who takes the list while the playhead sits
      // still has asked for the list, and it stays theirs until the playhead
      // moves again.
      if (pendingRevealRef.current !== undefined) scheduleReveal();
    };
    list.addEventListener('scroll', onScroll);
    return () => list.removeEventListener('scroll', onScroll);
  }, [scheduleReveal]);

  // A layout effect, not a passive one: the reveal has to land in the same
  // frame the new followed row renders, or the panel visibly jumps twice. Keyed
  // on the row the reveal follows — the block's row where there is one, the
  // passed marker otherwise — which is what makes the panel follow the playhead
  // however the playhead moved, including a seek made in the embedded player's
  // own controls, which nothing in this app sees as a jump. That row moves when
  // a caret takes or gives up the block as well, so taking the caret out of a
  // field hands the list back to the playhead through the same key.
  const hasMovements = movements.length > 0;
  const groups = groupMarkers(markers, movements);
  const revealId = blockId ?? passedId;
  const revealIndex = rowPosition(groups, hasMovements, revealId);
  useLayoutEffect(() => {
    scheduleReveal();
    return () => {
      window.clearTimeout(pendingRevealRef.current);
      pendingRevealRef.current = undefined;
    };
  }, [revealId, revealIndex, scheduleReveal]);

  // An empty column paints nothing — unless it holds movements, which are the
  // column's content in their own right (T58): a recording with its boundaries
  // laid out and nothing marked inside them yet is a project being filled, not
  // an empty one.
  if (markers.length === 0 && movements.length === 0) return null;

  return (
    // The panel is one component on every surface that hosts a recording
    // (T55, T78, T95): the practice surfaces — the owner's player and the
    // read-only public view — and the markings page's authoring column. It
    // wears the direction on all of them now; what the authoring column keeps
    // of ADR-0007's settled row anatomy (the clock slot, the trash glyph) is
    // the `authoring` branch below, not a class the stylesheet keys on. So the
    // panel states only what it is, and which branch renders is already the
    // caller's own to say.
    <section className="player-markers" aria-label="Markers">
      <MarkersHead>
        {authoring !== undefined ? (
          // The page's own controls (T56, T58): the head of the column the mark
          // and the boundary land in, so placing either is where the list is.
          <MarkingsAddControls
            onAddMarker={authoring.onAddMarker}
            onAddMovement={authoring.onAddMovement}
            addDisabled={authoring.addDisabled}
            movementAddError={authoring.movementAddError}
          />
        ) : (
          markingsHref !== undefined && (
            // The way into the markings page (T55), where the marks can be
            // changed. It navigates; it edits nothing from here.
            <Link to={markingsHref} className="player-markings-open">
              Markings <span aria-hidden="true">→</span>
            </Link>
          )
        )}
      </MarkersHead>
      <ol
        ref={listRef}
        className="player-marker-list"
        style={maxHeight !== undefined ? { maxHeight } : undefined}
      >
        {groups.flatMap(({ movement, markers: groupMarkers }) => {
          // Where this group's movement sits among the recording's movements —
          // -1 for the leading group, which has no movement at all. The list is
          // what knows it, and what deleting a boundary costs depends on it: a
          // movement's marks fall to the one before it (T59).
          const at = movement === null ? -1 : movements.findIndex((m) => m.id === movement.id);
          // The one boundary this group's header carries the block for (T64):
          // read once, because three things about the header turn on it — the
          // field it shows in place of its jump, whether the block is drawn
          // under it, and which row the ring and the reveal are about.
          const carrying = movement !== null && blockId === movement.id;
          return [
            hasMovements && (
              <li
                key={movement ? `movement-${movement.id}` : 'before-first-movement'}
                data-movement-id={movement?.id}
                className="player-marker-movement"
              >
                <MovementHeader
                  movement={movement}
                  duration={duration}
                  carrying={carrying}
                  // What deleting this boundary costs, which only the list can
                  // say: how many marks it holds, and which movement now runs
                  // over their time (T59).
                  markCount={groupMarkers.length}
                  fallsTo={at > 0 ? movements[at - 1] : null}
                  onSeek={onSeekMovement}
                  authoring={authoring}
                />
              </li>
            ),
            // The movement's nudges (T59), directly under its header and outside
            // it: the header's `<li>` is the list's sticky band, and they would
            // grow that band over the group it is pinned above. As a row of their
            // own they scroll with the marks, and they belong under the field
            // they nudge — which is up in the band (T68), so this is the
            // correction surface below it rather than the row it is on. The
            // delete question is the other thing that stays in the band; the
            // header says why.
            //
            // They are here, under the header and ahead of the group's own rows,
            // rather than beside the boundary they correct: the header is the
            // band, and the surfaces of the boundary's correction are the first
            // thing under it.
            //
            // They are drawn when the playhead sits *on* the boundary (T64),
            // which is why the panel only ever has one: the active row is one
            // row, and a movement that holds the playhead holds it alone.
            //
            // This `<li>`, not the header's, is the row the ring wraps and the
            // reveal follows (T64). It stays in flow, so the reveal can measure
            // it; the band is sticky, and a sticky row's rect is clipped to the
            // band it is pinned in. The field the correction is about is in that
            // band either way — the ring is about the row, and the row is the
            // boundary's.
            //
            // The pin's release is the row's, and is stated once per row (T64,
            // T69). This `<li>` holds no field — the times are in the band above
            // it (T68) — so the release lives on the header, which is the row
            // those fields belong to, and this one only wraps the ring.
            carrying && authoring !== undefined && (
              <li key={`correct-${movement.id}`} className="correcting" aria-current="true">
                <MovementCorrection movement={movement} authoring={authoring} />
              </li>
            ),
            ...groupMarkers.map((marker) => (
              <MarkerRow
                key={marker.id}
                marker={marker}
                naming={naming}
                passed={marker.id === passedId}
                carrying={blockId === marker.id}
                duration={duration}
                onSeek={onSeek}
                authoring={authoring}
              />
            )),
          ];
        })}
      </ol>
    </section>
  );
}

interface MovementHeaderProps {
  /** The movement this header names, or null for the leading, movement-less group. */
  movement: Movement | null;
  /** The recording's length — the header's clock divides by it. */
  duration: number;
  /** How many marks the movement holds — what deleting it would move (T59). */
  markCount: number;
  /**
   * Whether this header carries the correction block (T68) — the movement the
   * playhead is standing on, or the one a caret is holding it on. A boundary is
   * a marker's peer (ADR-0007), so it is corrected in its own header exactly as
   * a mark is corrected in its own row.
   */
  carrying: boolean;
  /**
   * The movement a deleted movement's marks would fall to — the one before it,
   * or null when it is the first and they join the leading group instead (T59).
   */
  fallsTo: Movement | null;
  onSeek(movement: Movement): void;
  /** What the panel may do to its movements, when the markings page supplies it. */
  authoring?: MarkersAuthoring;
}

/**
 * A movement's header: its name and its start, and the way to jump there. On
 * the browsing surfaces it is the jump control alone, as it has always been —
 * the whole header is the button, and clicking anywhere in it seeks.
 *
 * On the markings page (T58) the same header is where the movement is *named*,
 * so the name becomes the editable field, exactly as a mark's alias does in its
 * row. What is left of the header is the movement's start, and that is the jump:
 * a name written in a button would be a second copy of the field beside it,
 * reading as two different facts about one movement. The control is labelled by
 * the time it shows and titled with where it goes, the same convention the
 * nudge controls follow — a name that replaced the visible text would leave the
 * button unaddressable by the words on it.
 *
 * The start is also where the movement is re-timed (T68): while the playhead
 * stands on this boundary the clock slot holds the exact-time field instead, as
 * it does in a mark's row — one slot, one reading, and the jump gives way to
 * the field because the playhead is already where the jump would take it. The
 * nudges stay in the block below, with the movement's refusal when the domain
 * makes one.
 *
 * The leading group — marks before the first movement — has no movement and so
 * nothing to name or jump to; it keeps the plain label it has always had.
 *
 * The header is also where the movement is deleted (T59), and that is a
 * question rather than an act: a boundary can be put back in a moment, but the
 * marks standing inside it cannot be un-fallen once they have dropped into the
 * movement before — so the delete asks first, where the movement is, the way the
 * workspace's rows and the account control ask. What it asks is spelled out
 * from what this movement actually holds (`movementDeleteQuestion`), because
 * the answer differs by movement.
 *
 * The question is drawn *inside* this header, unlike the correction block, and
 * the difference is deliberate. The correction block is a surface the student
 * works in while the list scrolls under it, so it has to be a row of its own,
 * scrolling with the marks it belongs to; and the reveal follows it, so jumping
 * to a movement brings the row that corrects it into view with it. The question
 * is neither: it is raised by a
 * control in this header and answered in the next breath, and it has to be
 * visible the moment it is raised — including when this header is pinned, which
 * is where the control that raised it is. A row of its own would be laid out at
 * this header's *flow* position, which a pinned header paints over and leaves
 * scrolled away above; the band growing for the moment the question stands is
 * the price of the question always being where the reader is looking.
 */
function MovementHeader({
  movement,
  duration,
  markCount,
  carrying,
  fallsTo,
  onSeek,
  authoring,
}: MovementHeaderProps) {
  /**
   * Whether this movement's delete is being asked about. Held here rather than
   * on the page: the question belongs to the row that raised it, and it is
   * answered or abandoned long before any record changes.
   */
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const confirmQuestionId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const trashButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusToTrashRef = useRef(false);

  useEffect(() => {
    if (confirmingDelete) {
      cancelButtonRef.current?.focus();
    } else if (returnFocusToTrashRef.current) {
      returnFocusToTrashRef.current = false;
      trashButtonRef.current?.focus();
    }
  }, [confirmingDelete]);

  if (movement === null) {
    // The leading group's header names no movement, so it carries nothing a row
    // carries: no name to edit, no boundary to jump to, no time, no delete. It
    // is a divider over the marks before the first movement (ADR-0005), and it
    // is the one header on this panel that is not a row (T70) — on every
    // surface, since the browsing panel draws it too and has no rows of its own
    // to share. It keeps the header rule player.css gives it rather than the
    // markings page's row, which is deliberate and not drift.
    return (
      <div className="player-movement-header" aria-hidden="true">
        <span className="player-movement-name">Before the first movement</span>
      </div>
    );
  }

  const time = formatWholeSeconds(movement.start, duration);

  if (authoring === undefined) {
    return (
      <button
        type="button"
        className="player-movement-header"
        onClick={(event) => {
          onSeek(movement);
          if (event.detail !== 0) event.currentTarget.blur();
        }}
        title={`Jump to ${movement.name}`}
      >
        <span className="player-movement-name">{movement.name}</span>
        <span className="player-marker-time">{time}</span>
      </button>
    );
  }

  const nameError =
    authoring.movementNameError?.movementId === movement.id
      ? authoring.movementNameError.message
      : null;
  const timeError =
    authoring.movementTimeError?.movementId === movement.id
      ? authoring.movementTimeError.message
      : null;

  const nameKey: DraftFieldKey = `movement-name:${movement.id}`;
  const nameValue = authoring.drafts[nameKey] ?? movement.name;
  const timeKey: DraftFieldKey = `movement-time:${movement.id}`;
  const exactTime = carrying ? formatTime(movement.start, duration) : '';
  const timeValue = authoring.drafts[timeKey] ?? exactTime;

  return (
    <>
      <div
        // A movement's header *is* a marker's row (T70), in the authoring
        // panel's own words: the same class, so the same gap, the same right
        // padding, the same clock slot and the same delete column come from one
        // rule rather than from two that agree today. What is the band's own —
        // the step out to the panel's inset, the divider it is, the ink it is
        // drawn in — is in its own rule beside the row's (markings.css), and
        // nothing else is.
        //
        // It is no longer a `player-movement-header` (T58): that is the rule the
        // browsing surfaces' header button is laid out by, where the whole band
        // is one seek control. Here the band is a container of controls, as a
        // mark's row is (T67), and the two must not be laid out by one rule.
        className="markings-row markings-movement-header"
        // The boundary's row is the pin's, exactly as a mark's row is (T64,
        // T69): the caret leaving the header's own fields, and not landing in
        // another of them, is what hands the boundary back to the playhead —
        // so stepping from the name to the time is one edit and not two. The
        // rule is the row's rather than either field's, and it is here because
        // the field a correction is made in lives in this band (T68).
        onBlur={(event) => {
          if (authoring.navBlocked) return;
          if (
            caretLeftTheRow(event.currentTarget, event.relatedTarget) &&
            !authoring.isPressingNudge(movement.id)
          ) {
            authoring.onReleasePin();
          }
        }}
      >
        <input
          type="text"
          className="markings-movement-name"
          value={nameValue}
          placeholder="movement name"
          aria-label={`Name for the movement ${movement.name}`}
          onChange={(event) =>
            authoring.onDraftChange(nameKey, event.currentTarget.value, movement.name)
          }
          onBlur={(event) => {
            if (authoring.navBlocked || authoring.isPressingNudge(movement.id)) return;
            const field = event.currentTarget;
            // Nothing typed is nothing to commit — and re-committing the stored
            // name would only re-validate text already accepted.
            if (field.value === movement.name) return;
            authoring.onMovementName(movement, field.value);
          }}
          onKeyDown={(event) => {
            // Enter commits by leaving the field — one commit path, not two.
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
        />
        {carrying ? (
          // The boundary being re-timed reads to the millisecond in the slot its
          // clock occupied (T68), as a mark's row does.
          <TimeField
            value={timeValue}
            storedValue={exactTime}
            seed={movement.start}
            label={`Time for movement ${movement.name}`}
            keepsDraft={() => authoring.navBlocked || authoring.isPressingNudge(movement.id)}
            onChange={(value) => authoring.onDraftChange(timeKey, value, exactTime)}
            onCommit={(text) => authoring.onMovementTime(movement, text)}
            // The pin names the row the caret is in, and this row is the
            // boundary's (T64) — a movement is a marker's peer, so its boundary
            // is pinned exactly as a mark's row is.
            onPin={() => authoring.onPin(movement.id)}
          />
        ) : (
          // The clock a mark's row carries, on the band (T70). The jump is also
          // how the boundary is reached to be re-timed (T59, T64): seeking to a
          // movement and correcting its start are the same intent — this is
          // where the boundary is, make it exact — and the seek parks the
          // playhead on the boundary, which is the whole of what puts the block
          // on it. The marks answer to the same gesture: a row click jumps, and
          // the playhead landing there is what carries the block.
          //
          // The band's clock is the tab stop a mark's clock is not, because the
          // arrows reach no movement — see `Clock`.
          <Clock name={movement.name} time={time} onJump={() => onSeek(movement)} tabStop />
        )}
        {!confirmingDelete && (
          <DeleteControl
            label={`Delete movement ${movement.name}`}
            buttonRef={trashButtonRef}
            onDelete={() => setConfirmingDelete(true)}
          />
        )}
      </div>
      {nameError !== null && (
        <p role="alert" className="markings-row-error">
          {nameError}
        </p>
      )}
      {timeError !== null && (
        <p role="alert" className="markings-row-error">
          {timeError}
        </p>
      )}
      {confirmingDelete && (
        // The question stands where the movement does and names what this one
        // actually holds, so the answer is informed: the marks stay, and the
        // labels they carry are not the labels they will keep. The control that
        // raised it gives way to it, as the workspace's Delete does.
        <div
          className="markings-movement-confirm"
          role="group"
          aria-labelledby={confirmQuestionId}
        >
          <span id={confirmQuestionId}>
            {movementDeleteQuestion(movement, markCount, fallsTo)}
          </span>
          {/* Cancel first, as the workspace's own delete question has it: a
              keyboard reaching into the question lands on the answer that keeps
              the movement, not on the one that does not. */}
          <button
            ref={cancelButtonRef}
            type="button"
            onClick={() => {
              returnFocusToTrashRef.current = true;
              setConfirmingDelete(false);
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            className="markings-movement-confirm-delete"
            onClick={() => {
              setConfirmingDelete(false);
              authoring.onDeleteMovement(movement);
            }}
          >
            Delete
          </button>
        </div>
      )}
    </>
  );
}

/**
 * What deleting a movement costs, in the terms it actually costs (T59): the
 * marks inside it are the movement's only by derivation — membership is
 * whichever movement's extent the mark's time falls in (ADR-0005), and a label
 * is a rank within that movement — so removing the boundary does not remove
 * them. They drop into whatever movement now runs over their time, and the
 * letters they carry are drawn again from their new group.
 *
 * The owner is told both before the boundary goes. Discovering afterwards that
 * a mark they placed inside movement II now reads as movement I's D, with
 * nothing having said it would, is exactly the surprise this sentence exists to
 * prevent — and the sentence is built from the movement's own numbers, because
 * a movement holding nothing and one holding twelve are not the same decision.
 */
function movementDeleteQuestion(
  movement: Movement,
  markCount: number,
  fallsTo: Movement | null,
): string {
  if (markCount === 0) {
    return `Delete “${movement.name}”? It holds no markers.`;
  }

  const one = markCount === 1;
  const held = one ? 'Its marker' : `Its ${markCount} markers`;
  const landing =
    fallsTo === null
      ? `${one ? 'joins' : 'join'} the markers before the first movement`
      : `${one ? 'falls' : 'fall'} to “${fallsTo.name}”`;

  return (
    `Delete “${movement.name}”? ${held} ${one ? 'stays' : 'stay'} — ` +
    `${one ? 'it' : 'they'} ${landing}, and ${one ? 'its label renumbers' : 'their labels renumber'}.`
  );
}

/**
 * Whether a blur hands its row back to the playhead (T64, T69). It does unless
 * the caret has landed in another field *of that same row*.
 *
 * The question is asked of the row and answered by its fields, because a row
 * now has two of them and one edit can move between them: a name half-typed is
 * not abandoned because the student has stepped to the time beside it. Naming
 * the destination this narrowly is deliberate — a rule that held the row for
 * any focus landing inside it would behave differently in Safari, where a click
 * does not focus a button at all, which is the same divergence T64 rejected.
 */
function caretLeftTheRow(row: HTMLElement, related: EventTarget | null): boolean {
  return !(related instanceof HTMLInputElement && row.contains(related));
}
// The test above is an `input` and not "a field" on purpose: what holds the row
// is a caret, and a caret is what an input has. A row's fields are all inputs
// today, so the narrower rule and the wider one agree — and if a later ticket
// gives a row a field that is not one, this is the line that has to learn about
// it, because a node the rule does not recognise reports the row as left and an
// input unmounted mid-edit takes what was typed with it.

interface TimeFieldProps {
  /** The text currently shown — the pending draft or the stored exact time. */
  value: string;
  /** The time the row holds, in the exactness a correction is made at. */
  storedValue: string;
  /**
   * The row's time in seconds. The field is keyed on it, so a nudge re-seeds
   * what is typed: the refused text of a moment ago is a complaint about text
   * that is no longer in the field, and goes with it.
   */
  seed: number;
  /** The field's own name, on the field it names. */
  label: string;
  /**
   * Whether a blur leaves the text uncommitted — while the leave prompt is open,
   * and during a press on this row's nudge buttons, which commit it themselves.
   */
  keepsDraft(): boolean;
  /** Reports uncommitted text changes to the page's draft map. */
  onChange(value: string): void;
  /** Commits typed text; returns the honest time to put back in the field. */
  onCommit(text: string): string;
  /**
   * The caret entered the field, so this row holds the block until the pin is
   * released (T64). Which row that is the caller's to say — the field knows
   * only that it was entered.
   */
  onPin(): void;
}

/**
 * The active row's exact time, editable, in the slot the row's clock occupies
 * (T68). The row it is drawn in is the row it corrects — a mark's row, or a
 * movement's header — so the correction is made where the time is read, and the
 * clock it replaces is standing in for it the rest of the time.
 *
 * It is the row's own time rather than its clock, because the clock is the
 * music-stand reading — whole seconds, which a tenth of a second never moves —
 * while a correction is exact by nature. A row therefore never shows both: one
 * slot, one reading, and the page carries exactly one millisecond reading, on
 * the one row that is active.
 *
 * The field is controlled by the page's draft map (T131) and commits on
 * leaving it (or on Enter, which is the same thing): while it differs from the
 * row's stored time, exit guards and Save treat the text as unsaved work; on
 * commit, the draft clears so the field settles back onto the exact time the
 * domain accepted or the unchanged stored time it refused. The `<input>` below
 * is keyed on that stored time, which re-seeds it when a nudge changes the
 * mark's time.
 *
 * The field is also what arms the pin (T64): the block follows the playhead
 * from row to row, and the one thing that may hold it still is a caret in this
 * field. While the caret is here the student is telling one row what time it
 * holds, and neither a mark going by nor the row itself being nudged may take
 * the field out from under them.
 *
 * It is presentational: which row, what the commit means, and which row the
 * caret's presence pins are all the caller's. A mark's row and a movement's
 * header differ in every one of those and in nothing else.
 */
function TimeField({
  value,
  storedValue,
  seed,
  label,
  keepsDraft,
  onChange,
  onCommit,
  onPin,
}: TimeFieldProps) {
  return (
    <input
      key={seed}
      type="text"
      className="markings-row-time"
      value={value}
      aria-label={label}
      // The caret has arrived: this row holds the block, and the panel stops
      // following the playhead until it leaves (T64). Focus is the whole of
      // the gesture — a nudge-button click is deliberately not one, because
      // Safari on macOS does not focus a button on click, and the same
      // gesture would pin there and not in Chrome.
      onFocus={onPin}
      onChange={(event) => onChange(event.currentTarget.value)}
      onBlur={(event) => {
        if (keepsDraft()) return;
        const field = event.currentTarget;
        // The caret leaving is the row's business, not this field's (T69): the
        // row is the only thing that can tell a step from this field to the
        // name beside it from a real departure, and the pin is released there.
        // All this field does is commit.
        //
        // Nothing typed is nothing to commit — and re-committing the time
        // the row holds would only re-validate a time already accepted.
        if (field.value === storedValue) return;
        onCommit(field.value);
      }}
      onKeyDown={(event) => {
        // Enter commits by leaving the field — one commit path, not two.
        if (event.key === 'Enter') event.currentTarget.blur();
      }}
    />
  );
}

interface NudgeDeckProps {
  /** Which deck this is — and so which way its two controls move the row. */
  side: 'minus' | 'plus';
  /** The deck's controls, outboard first: the half, then the tenth. */
  controls: NudgeControl[];
  /** Defers pin release across the mousedown-blur-click sequence on a nudge button. */
  onNudgeStart(): void;
  /** Nudges the row by `delta` seconds, negative for earlier. */
  onNudge(delta: number): void;
}

/**
 * One of the corrected row's two decks (T71): the two controls that move it one
 * way, the coarse step outboard of the fine one. Which deck is which is the
 * class the stylesheet reads — the minus pair sits flush left and the plus pair
 * flush right, so the row above them reads as the time between the two.
 *
 * The controls are named by what they show rather than by a label of their own:
 * the row they correct is the name of the group around them, and a name that
 * replaced the visible text would leave the button unaddressable by the words
 * on it. Their words are also the whole of what they promise, which is why they
 * carry no title: a tooltip is not something a control can be held to, and the
 * step is now written on the control that takes it (see `nudgeControls`).
 */
function NudgeDeck({ side, controls, onNudgeStart, onNudge }: NudgeDeckProps) {
  return (
    <div className={`markings-nudge-deck markings-nudge-deck-${side}`}>
      {controls.map((control, position) => (
        <button
          // The deck's two controls never swap places, so the position is what
          // they are. Keying on the label instead would remount a control the
          // moment `Shift` made its words `±1s` — under a pointer already
          // reaching for it, which is the one thing the deck is laid out to
          // avoid.
          key={position}
          type="button"
          className="markings-nudge"
          onPointerDown={onNudgeStart}
          onMouseDown={onNudgeStart}
          onClick={(event) => {
            onNudge(control.delta);
            if (event.detail !== 0) event.currentTarget.blur();
          }}
        >
          {control.label}
        </button>
      ))}
    </div>
  );
}

interface CorrectionBlockProps {
  /** Whether `Shift` is held, as the page has read it (T71) — see `MarkersAuthoring`. */
  shiftHeld: boolean;
  /**
   * The block's own name, as a reader hears it — which row it corrects and what
   * kind of row that is. "Correct marker A" and "Re-time movement II" are both
   * this one field, because the blocks differ only in what they say.
   */
  groupLabel: string;
  /** Defers pin release across the mousedown-blur-click sequence on a nudge button. */
  onNudgeStart(): void;
  /** Nudges the row by `delta` seconds, negative for earlier. */
  onNudge(delta: number): void;
}

/**
 * The correction decks the active row carries (T57, T59, T64, T71): the four
 * nudge controls. One block for both kinds of row, because it is one
 * correction — a boundary placed by ear at the playhead lands late by human
 * reaction time exactly as a mark does, so the two are made exact by the same
 * gesture, in the same steps, and then a tenth of a second apart whether or not
 * they say so the same way.
 *
 * The four controls come from `nudgeControls`, and the held state they are a
 * function of is handed in — read once by the page, and passed down, rather
 * than read by the block itself (T71). The label a control shows and the step
 * it takes are then the same reading of the same fact, and neither can be said
 * without the other; the reading itself belongs to the surface that is not
 * remounted row by row.
 *
 * Both the row's time (T68) and any refusal of it (T131) live on the row itself
 * rather than in this block, so a refused time stays visible and announced once
 * even after playback moves the block to another row.
 *
 * It is presentational: which row and what a nudge means are the caller's. A
 * mark's row and a movement's header differ in those and in nothing else.
 */
function CorrectionBlock({ shiftHeld, groupLabel, onNudgeStart, onNudge }: CorrectionBlockProps) {
  const controls = nudgeControls(shiftHeld);
  return (
    // The group is named for the row it corrects, so the block is not a set of
    // loose controls in a long list — a reader hears which row they have picked
    // out, and what they may do to it.
    <div className="markings-correct" role="group" aria-label={groupLabel}>
      <NudgeDeck
        side="minus"
        controls={controls.filter((control) => control.direction < 0)}
        onNudgeStart={onNudgeStart}
        onNudge={onNudge}
      />
      <NudgeDeck
        side="plus"
        controls={controls.filter((control) => control.direction > 0)}
        onNudgeStart={onNudgeStart}
        onNudge={onNudge}
      />
    </div>
  );
}

interface MovementCorrectionProps {
  movement: Movement;
  authoring: MarkersAuthoring;
}

/**
 * The movement being re-timed (T59): its decks, under the header that holds the
 * field it is re-timed in (T68). Refusals show with the header so they stay
 * visible after playback moves the block on (T131).
 */
function MovementCorrection({ movement, authoring }: MovementCorrectionProps) {
  return (
    <CorrectionBlock
      shiftHeld={authoring.shiftHeld}
      groupLabel={`Re-time movement ${movement.name}`}
      onNudgeStart={() => authoring.onNudgeStart(movement.id)}
      onNudge={(delta) => authoring.onNudgeMovement(movement, delta)}
    />
  );
}

interface MarkerRowProps {
  marker: LabeledMarker;
  /** How the project names its marks (T72) — see `MarkersPanelProps.naming`. */
  naming: Naming;
  /** Whether the playhead has passed this mark — the tint, which the block does not follow. */
  passed: boolean;
  /**
   * Whether this row carries the correction block (T64) — the active row, or the
   * row a caret is holding it on. The two are told apart because they are two
   * facts: the playhead may have moved on while a time is being typed, and the
   * row being typed into keeps the block and the highlight both.
   *
   * It is also the whole of what makes the row a *form* (T69): the alias is a
   * field on this row and text on every other, because being the row the student
   * is working on is the one thing that may put a control in a list of them. A
   * mark's name can therefore only be edited where its time can, and a surface
   * that supplies `authoring` without ever setting `blockRowId` offers no way to
   * name a mark at all — the panel has one gate for both, and this is it.
   */
  carrying: boolean;
  /** The recording's length — the row's clock divides by it. */
  duration: number;
  onSeek(marker: LabeledMarker): void;
  /** What the panel may do to its marks, when the markings page supplies it. */
  authoring?: MarkersAuthoring;
}

/**
 * One marker's row, in one of two shapes. On the browsing surfaces it is the
 * seek control alone, as it has always been: one button wrapping `label —
 * alias` and the clock. On the markings page (T56, T67) it is a container
 * holding the two things a mark is read by as seek controls of their own —
 * the label and the clock — with the two that change it beside them: the alias
 * field, and the delete control, a trash glyph since T66 with the word it
 * replaced surviving as the control's name.
 *
 * **The container is what makes the rest of this page possible** (T67): an
 * input cannot live inside a button, so an alias and a time field cannot sit
 * between the label and the clock while one button spans them. For a reader
 * nothing changes — the row is still clickable anywhere, and a click still
 * jumps to the mark — but the row is now a row *with* controls in it rather
 * than a row that *is* a control.
 *
 * An editable row shows its derived label on its own rather than the browsing
 * rows' `label — alias`, because the alias is the row's own beside it —
 * printing it twice would read as two different facts about one mark.
 *
 * **The alias is text until its row is active** (T69), and a field on the row
 * the playhead is on: a row is a line of a table of contents until it is the
 * line being worked on, and a form only then. The two shapes are one slot of
 * one rendered size, so nothing in the row moves as the playhead arrives on it,
 * and the slot is there whether or not the mark has a name — it is what holds
 * the clock off the label. A name is read where the label is, because the two
 * things that name a mark belong together rather than at opposite ends of the
 * row with the clock wedged between them.
 *
 * The alias field is controlled by the page's draft map (T131) and commits on
 * leaving it (or on Enter, which is the same thing): while it differs from the
 * marker's stored alias, exit guards and Save treat it as unsaved work; on
 * commit, the draft clears so the field settles back onto the normalized alias
 * or the unchanged stored one if refused.
 *
 * The mark's exact time (T68) is read and typed in the slot the clock occupies,
 * on the row itself — so the correction is made where the time is read. The row
 * the block is on (T57, T64) then grows the `CorrectionBlock` under it: the four
 * nudge controls in their two decks, and the domain's refusal, which it also
 * serves for a movement's boundary. It is a sibling of the row container and not
 * part of it, so the decks are the correction's own surface: a click on one of
 * their controls is that control's, and never the row's. Everything else about
 * the row is unchanged, so the mark being corrected is still read, and still
 * jumped to, as the mark it was a moment ago — minus the clock, which the field
 * has taken the place of.
 */
function MarkerRow({ marker, naming, passed, carrying, duration, onSeek, authoring }: MarkerRowProps) {
  const storedAlias = marker.aliases[0] ?? '';
  /**
   * The mark's accessible name (T72) — what a reader hears the controls called,
   * and what the corrected row's own fields are labelled by. Under `measures`
   * that is the alias, so a mark named `17` reads `Delete marker 17`; an
   * unnamed mark falls back to its label rather than announcing nothing.
   */
  const identity = markerIdentity(marker, naming);
  /**
   * The mark as the browsing row reads it (T78) — the mark and the alias
   * beside it, as two parts rather than one string, because the direction's
   * box is drawn around the mark alone. It is the same reading the practice
   * readout draws its own boxed mark from, so the row and the strip above it
   * cannot name the same mark differently.
   */
  const reading = markerReading(marker, naming);
  const aliasError =
    authoring !== undefined && authoring.aliasError?.markerId === marker.id
      ? authoring.aliasError.message
      : null;
  // Formatted only for the one row that renders it. The panel re-renders on
  // every playhead tick, and every row it draws is a row it may draw again a
  // moment later; formatting each mark's exact time for rows with no field to
  // put it in would be that work multiplied by the whole project, per tick.
  /** The mark's exact time, the way the correction field reads and writes it. */
  const exactTime = carrying ? formatTime(marker.time, duration) : '';
  const aliasKey: DraftFieldKey = `marker-alias:${marker.id}`;
  const aliasValue = authoring?.drafts[aliasKey] ?? storedAlias;
  const timeKey: DraftFieldKey = `marker-time:${marker.id}`;
  const timeValue = authoring?.drafts[timeKey] ?? exactTime;
  const timeError =
    authoring !== undefined && authoring.timeError?.markerId === marker.id
      ? authoring.timeError.message
      : null;
  const classes = `${passed ? ' passed' : ''}${carrying ? ' correcting' : ''}`.trim();
  const clock = formatWholeSeconds(marker.time, duration);

  /**
   * The jump the row's own button makes — the browsing row's whole row, and the
   * label on the markings page, whose clock jumps through `Clock` (T70). The
   * click is the jump, and on the markings page it is also this mark's own word
   * for which row it asked for (#220): a mark standing on a movement's own
   * start seeks to the same instant the boundary would, so the seek alone
   * cannot tell the two rows apart — `onSeek` is handed the marker so the page
   * can.
   *
   * The control gives the focus up afterwards, because it is a pointer target
   * and not a focus stop: left focused, the next Space would re-activate it —
   * jumping back to the row just clicked — instead of meaning play/pause.
   */
  const seek = (event: MouseEvent<HTMLButtonElement>): void => {
    onSeek(marker);
    event.currentTarget.blur();
  };

  return (
    <li
      data-marker-id={marker.id}
      className={classes === '' ? undefined : classes}
      aria-current={carrying ? 'true' : undefined}
      // The caret leaving the row's own fields is what hands the row back to
      // the playhead (T64, T69). Both of them are in here — the alias and the
      // time — so the rule is the row's own rather than either field's, and
      // stepping from one to the other is one edit, not two.
      onBlur={(event) => {
        if (authoring?.navBlocked) return;
        if (
          caretLeftTheRow(event.currentTarget, event.relatedTarget) &&
          !(authoring?.isPressingNudge(marker.id) ?? false)
        ) {
          authoring?.onReleasePin();
        }
      }}
    >
      {authoring === undefined ? (
        <button
          type="button"
          tabIndex={-1}
          className="player-marker-row"
          onClick={seek}
          // The whole name on hover (T72): under `measures` it is the alias
          // alone, and a mark the owner has not named says nothing — the row
          // shows the blank the project has, rather than a letter the project
          // does not use.
          title={markerTitle(marker, naming)}
        >
          <span className="player-marker-title">
            {/* The mark is its own element, so the box the direction rules
                around a mark takes the whole of it (T78) — a `::first-letter`
                would reach only the first character and box the `A` of `AA`.
                The alias that follows stays outside the box, which is what a
                score does. Both parts come from the one reading the rest of
                the app names marks by, so the row and the readout cannot
                drift. */}
            {reading.mark !== '' && <span className="player-marker-mark">{reading.mark}</span>}
            {reading.alias === null ? null : ` — ${reading.alias}`}
          </span>
          <span className="player-marker-time">{clock}</span>
        </button>
      ) : (
        // The markings page's row (T67): the label and the clock are seek
        // controls of their own, and every other pixel of the row — the space
        // between its controls and the row's own padding — moves the playhead
        // to the mark as well, so a student still never has to aim.
        <div
          className={
            naming === 'measures' ? 'markings-row naming-measures' : 'markings-row'
          }
          onClick={(event) => {
            // A control in the row keeps its own click: a field takes the
            // caret, the delete control deletes. The guard walks up from the
            // click's target rather than reading that target's own tag name,
            // because a click need not land on the control itself — the delete
            // control's glyph puts a `<path>` under the pointer (T66), and no
            // tag name for the control would catch it.
            if (
              (event.target as HTMLElement).closest('input, button, select, textarea') !== null
            ) {
              return;
            }
            onSeek(marker);
          }}
        >
          {/* The derived label names the mark only where the project is read
              in letters or numbers (T72). Under `measures` the label is a
              rank the score does not use — printing it would be the app
              talking to itself — so the row leads with the name the owner
              wrote instead, and the alias slot below is that leading element. */}
          {naming !== 'measures' && (
            <button
              type="button"
              tabIndex={-1}
              className="player-marker-title"
              title={`Jump to ${identity}`}
              onClick={seek}
            >
              {/* The direction's own signature, at row scale (T78) — and now
                  here too (T96): a rehearsal mark drawn as a score draws it, a
                  letter in a ruled box. `.player-marker-mark` is the browsing
                  row's own box; the authoring row sits in the same
                  `.player-marker-list` and so takes the same rule, hollow or
                  filled by the same `li.passed` the browsing row answers to. */}
              <span className="player-marker-mark">{marker.label}</span>
            </button>
          )}
          {carrying ? (
            <input
              type="text"
              className="markings-alias-slot markings-row-alias"
              value={aliasValue}
              aria-label={`Alias for marker ${identity}`}
              // The quiet hint (T96): the one field on the page that says
              // nothing about what it takes when it is empty — a label box,
              // a clock and a trash glyph all show what they are, and this is
              // the one left to guess at without it. Shown only here, on the
              // one row that is ever a form, which is what answers the
              // shipped objection to a hint repeated down every row.
              placeholder="marker name"
              // The caret is in the row's own field, so the row is the one being
              // worked on whatever the playhead does next (T64, T69) — the twin
              // of the same gesture in the time field, and the reason a name
              // half-typed is not unmounted by the next mark going by.
              onFocus={() => authoring.onPin(marker.id)}
              onChange={(event) =>
                authoring.onDraftChange(aliasKey, event.currentTarget.value, storedAlias)
              }
              onBlur={(event) => {
                if (authoring.navBlocked || authoring.isPressingNudge(marker.id)) return;
                const field = event.currentTarget;
                // Nothing typed is nothing to commit — and re-committing the
                // stored alias would only re-validate text already accepted.
                if (field.value === storedAlias) return;
                authoring.onAlias(marker, field.value);
              }}
              onKeyDown={(event) => {
                // Enter commits by leaving the field — one commit path, not two.
                if (event.key === 'Enter') event.currentTarget.blur();
              }}
            />
          ) : (
            // The name as it is read (T69): plain text, in the slot the field
            // will occupy, so the row is a line of a list of contents until the
            // playhead lands on it and a form only then. It is rendered
            // whether or not the mark has a name: the slot is what holds the
            // clock off the label, so a row without one keeps the same gap
            // rather than bunching its clock and its trash against the label.
            //
            // The title carries the whole name, as the browsing row's own span
            // carries the whole reading: at the panel's floor the slot ellipsises
            // a long name, and a student should not have to make the row active —
            // which moves the recording to it — to read the rest of it.
            <span className="markings-alias-slot" title={storedAlias === '' ? undefined : storedAlias}>
              {storedAlias}
            </span>
          )}
          {carrying ? (
            // The active row reads to the millisecond where its clock was, and
            // the clock gives way to it: the row shows one reading at a time and
            // never both, and the playhead is already where the clock would jump
            // to (T68). The field sits in the slot the clock occupies — beside
            // the name and ahead of the trash — so the row the playhead arrives
            // on is the row it already was, one reading swapped for another.
            <TimeField
              value={timeValue}
              storedValue={exactTime}
              seed={marker.time}
              label={`Time for marker ${identity}`}
              keepsDraft={() => authoring.navBlocked || authoring.isPressingNudge(marker.id)}
              onChange={(value) => authoring.onDraftChange(timeKey, value, exactTime)}
              onCommit={(text) => authoring.onTime(marker, text)}
              onPin={() => authoring.onPin(marker.id)}
            />
          ) : (
            // The clock a movement's header carries too (T70) — the same
            // component, so a mark's reading and a movement's are one control.
            <Clock name={identity} time={clock} onJump={() => onSeek(marker)} />
          )}
          <DeleteControl
            label={`Delete marker ${identity}`}
            onDelete={(event) => {
              const fromKeyboard = event.detail === 0;
              if (!fromKeyboard) event.currentTarget.blur();
              authoring.onDelete(marker, { fromKeyboard });
            }}
          />
        </div>
      )}
      {aliasError !== null && (
        <p role="alert" className="markings-row-error">
          {aliasError}
        </p>
      )}
      {timeError !== null && (
        <p role="alert" className="markings-row-error">
          {timeError}
        </p>
      )}
      {carrying && authoring !== undefined && (
        <CorrectionBlock
          shiftHeld={authoring.shiftHeld}
          groupLabel={`Correct marker ${identity}`}
          onNudgeStart={() => authoring.onNudgeStart(marker.id)}
          onNudge={(delta) => authoring.onNudge(marker, delta)}
        />
      )}
    </li>
  );
}
