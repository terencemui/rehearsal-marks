import type { LabeledMarker } from './marker';

/**
 * Keyboard navigation over markers: the pure policy behind the ↑/↓ jumps.
 * Both functions take markers in time order — the shape `deriveLabels`
 * returns — and return the target marker, or null when there is nothing to
 * jump to. They never mutate; jumping is a read. The A–Z letter jumps left
 * with ADR-0005: labels restart per movement, so a single letter key could no
 * longer name one marker unambiguously.
 *
 * The playhead anchors arrow jumps. A seek lands on a media frame boundary —
 * up to one MP3 frame (~26ms) off the requested time — so each comparison
 * tolerates one frame in the walk direction: the playhead within a frame of
 * a marker counts as having reached it, and the next press moves on. That is
 * what makes repeated presses walk the sequence instead of stalling (or,
 * worse, coin-flipping back) on a frame-snapped position. A cluster of
 * markers sharing one time is skipped past as a group.
 */

/**
 * One media frame of tolerance, in seconds: an MP3 frame is ~26ms. The
 * practice readout's passed/next boundary shares this constant, so a marker
 * flips from next to passed at the same instant the arrow jumps consider it
 * reached. Movement boundaries share it too (T58), and for the same reason: a
 * boundary placed at the playhead is placed at a seek-snapped time, so "the
 * playhead is already on a movement" is a question about a frame, not a
 * number.
 */
export const FRAME_EPSILON = 0.05;

/**
 * Grace period in seconds for `↑` while playing: within this window after a
 * mark, pressing `↑` steps back to the mark before it rather than restarting
 * the one just reached, matching a music player's previous button. Kept
 * separate from `FRAME_EPSILON`, which marks frame tolerance across practice,
 * movement, and active-row rules.
 */
export const PREVIOUS_MARKER_GRACE_SECONDS = 1.5;

/**
 * Where a marker can be reached on a recording of `duration` seconds: playback
 * clamps seeks to the recording's end, so a marker stored past it counts as
 * sitting at the end — letting ↓ wrap and ↑ walk back instead of stalling.
 */
function reachableTime(time: number, duration?: number): number {
  return duration !== undefined && duration > 0 ? Math.min(time, duration) : time;
}

/** The next marker after `time` in time order; wraps to the first. */
export function nextMarker(
  markers: readonly LabeledMarker[],
  time: number,
  duration?: number,
): LabeledMarker | null {
  const target = markers.find(
    (marker) => reachableTime(marker.time, duration) > time + FRAME_EPSILON,
  );
  return target ?? markers[0] ?? null;
}

/**
 * The previous marker before `time` in time order; wraps to the last. When
 * `playing`, landing within `PREVIOUS_MARKER_GRACE_SECONDS` after a mark walks
 * past it (and any marks sharing its instant) to the mark before.
 */
export function previousMarker(
  markers: readonly LabeledMarker[],
  time: number,
  duration?: number,
  playing = false,
): LabeledMarker | null {
  if (markers.length === 0) return null;

  if (playing) {
    let passedIndex = -1;
    for (let i = markers.length - 1; i >= 0; i--) {
      if (reachableTime(markers[i].time, duration) <= time + FRAME_EPSILON) {
        passedIndex = i;
        break;
      }
    }
    if (passedIndex === -1) return markers[markers.length - 1];
    const passedTime = reachableTime(markers[passedIndex].time, duration);
    if (time - passedTime > PREVIOUS_MARKER_GRACE_SECONDS) {
      return markers[passedIndex];
    }
    for (let i = passedIndex - 1; i >= 0; i--) {
      if (reachableTime(markers[i].time, duration) < passedTime - FRAME_EPSILON) {
        return markers[i];
      }
    }
    return markers[markers.length - 1];
  }

  for (let i = markers.length - 1; i >= 0; i--) {
    const marker = markers[i];
    if (reachableTime(marker.time, duration) < time - FRAME_EPSILON) return marker;
  }
  return markers[markers.length - 1];
}
