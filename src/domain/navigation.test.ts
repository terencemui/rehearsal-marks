import { describe, expect, it } from 'vitest';
import { marker } from '../test/marker-fixture';
import { deriveLabels } from './labels';
import { FRAME_EPSILON, PREVIOUS_MARKER_GRACE_SECONDS, nextMarker, previousMarker } from './navigation';

/**
 * The fixture: three markers at 10s, 20s, and 30s — labels A, B, C in time
 * order, produced through the public deriveLabels surface.
 */
function abcMarkers() {
  return deriveLabels([marker('a', 10), marker('b', 20), marker('c', 30)]);
}

describe('nextMarker', () => {
  it('jumps forward to the next marker from between two markers', () => {
    expect(nextMarker(abcMarkers(), 15)?.id).toBe('b');
  });

  it('jumps to the first marker when the playhead is before every marker', () => {
    expect(nextMarker(abcMarkers(), 0)?.id).toBe('a');
  });

  it('skips past a marker the playhead sits exactly on', () => {
    expect(nextMarker(abcMarkers(), 10)?.id).toBe('b');
  });

  it('walks past a marker the playhead lands on by a media frame', () => {
    // A seek settles on a frame boundary — up to one MP3 frame (~26ms) short
    // of the requested time — so the tolerance must span a frame, not just
    // exact equality. 19.977 is the frame-snapped landing of a seek to 20.
    expect(nextMarker(abcMarkers(), 19.977)?.id).toBe('c');
  });

  it('still lands on a marker approached from before it', () => {
    expect(nextMarker(abcMarkers(), 19.9)?.id).toBe('b');
  });

  it('wraps to the first marker when the playhead is past the last', () => {
    expect(nextMarker(abcMarkers(), 35)?.id).toBe('a');
  });

  it('returns null when there are no markers', () => {
    expect(nextMarker([], 5)).toBeNull();
  });
});

describe('previousMarker', () => {
  it('jumps back to the previous marker from between two markers', () => {
    expect(previousMarker(abcMarkers(), 15)?.id).toBe('a');
  });

  it('wraps to the last marker when the playhead is before every marker', () => {
    expect(previousMarker(abcMarkers(), 0)?.id).toBe('c');
  });

  it('skips past a marker the playhead sits exactly on, wrapping', () => {
    expect(previousMarker(abcMarkers(), 10)?.id).toBe('c');
  });

  it('walks past a marker the playhead lands on by a media frame', () => {
    expect(previousMarker(abcMarkers(), 20.023)?.id).toBe('a');
  });

  it('still lands on a marker approached from after it', () => {
    expect(previousMarker(abcMarkers(), 20.1)?.id).toBe('b');
  });

  it('jumps to the last marker when the playhead is past it', () => {
    expect(previousMarker(abcMarkers(), 35)?.id).toBe('c');
  });

  it('returns null when there are no markers', () => {
    expect(previousMarker([], 5)).toBeNull();
  });
});

describe('navigation with markers past the recording end', () => {
  function pastEndMarkers() {
    return deriveLabels([marker('a', 10), marker('b', 20), marker('c', 4800)]);
  }

  function clusteredPastEndMarkers() {
    return deriveLabels([marker('a', 10), marker('b', 20), marker('c', 4800), marker('d', 5000)]);
  }

  it('jumps forward to a marker past the end from before it', () => {
    expect(nextMarker(pastEndMarkers(), 20, 372)?.id).toBe('c');
  });

  it('wraps to the first marker when standing at the end with a marker past it', () => {
    expect(nextMarker(pastEndMarkers(), 372, 372)?.id).toBe('a');
    expect(nextMarker(clusteredPastEndMarkers(), 372, 372)?.id).toBe('a');
  });

  it('walks back past markers stored past the end from the end', () => {
    expect(previousMarker(pastEndMarkers(), 372, 372)?.id).toBe('b');
    expect(previousMarker(clusteredPastEndMarkers(), 372, 372)?.id).toBe('b');
  });

  it('wraps back to the last marker from before the first', () => {
    expect(previousMarker(pastEndMarkers(), 0, 372)?.id).toBe('c');
  });

  it('leaves times unbounded when duration is unknown', () => {
    expect(nextMarker(pastEndMarkers(), 372, 0)?.id).toBe('c');
    expect(nextMarker(pastEndMarkers(), 372)?.id).toBe('c');
  });
});

describe('previousMarker while playing', () => {
  it('uses its own grace period constant without widening FRAME_EPSILON', () => {
    expect(FRAME_EPSILON).toBe(0.05);
    expect(PREVIOUS_MARKER_GRACE_SECONDS).toBe(1.5);
  });

  it('walks back past marks 10/20/30 from 35 with 0.4s of playback between presses, then wraps', () => {
    const markers = abcMarkers();
    expect(previousMarker(markers, 35, 40, true)?.id).toBe('c');
    expect(previousMarker(markers, 30.4, 40, true)?.id).toBe('b');
    expect(previousMarker(markers, 20.4, 40, true)?.id).toBe('a');
    expect(previousMarker(markers, 10.4, 40, true)?.id).toBe('c');
  });

  it('returns the mark just passed beyond the 1.5s grace period', () => {
    const markers = abcMarkers();
    expect(previousMarker(markers, 32, 40, true)?.id).toBe('c');
    expect(previousMarker(markers, 31.51, 40, true)?.id).toBe('c');
    expect(previousMarker(markers, 31.5, 40, true)?.id).toBe('b');
  });

  it('skips marks sharing one instant as a group while playing', () => {
    const markers = deriveLabels([
      marker('a', 10),
      marker('b1', 20),
      marker('b2', 20),
      marker('c', 30),
    ]);
    expect(previousMarker(markers, 20.4, 40, true)?.id).toBe('a');
  });

  it('steps back to the preceding mark when marks are closer than the grace period', () => {
    const markers = deriveLabels([marker('a', 10), marker('b', 11), marker('c', 20)]);
    expect(previousMarker(markers, 11.4, 40, true)?.id).toBe('a');
  });

  it('walks back past markers stored past the recording end while playing', () => {
    const markers = deriveLabels([marker('a', 10), marker('b', 20), marker('c', 4800), marker('d', 5000)]);
    expect(previousMarker(markers, 372, 372, true)?.id).toBe('b');
  });

  it('wraps to the last marker when before every marker while playing', () => {
    expect(previousMarker(abcMarkers(), 0, 40, true)?.id).toBe('c');
  });

  it('keeps paused behaviour unchanged when playing is false', () => {
    const markers = abcMarkers();
    expect(previousMarker(markers, 30.4, 40, false)?.id).toBe('c');
    expect(previousMarker(markers, 20.4, 40, false)?.id).toBe('b');
  });
});
