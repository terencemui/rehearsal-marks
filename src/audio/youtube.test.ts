import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAudioController } from './controller';
import type { AudioController } from './controller';
import { YouTubePlaybackError } from './errors';

const youtubeCss = readFileSync('src/audio/youtube.css', 'utf8');

/**
 * The YouTube backend's tests drive a faked `window.YT` global — the IFrame
 * API surface, faked like the rest of the audio layer's seams: no real iframe
 * loading, no network. The seam stays the controller's public interface: every
 * test loads through `load` and reads the same playback state the player
 * subscribes to.
 */

/** The canonical URL form every YouTube project stores. */
const CANONICAL_URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

/** The IFrame API's player-state numbers this backend reads (and the fake emits). */
const ENDED = 0;
const UNSTARTED = -1;
const PLAYING = 1;
const PAUSED = 2;
const BUFFERING = 3;
const CUED = 5;

interface FakePlayerOptions {
  videoId?: string;
  playerVars?: { origin?: string; disablekb?: 0 | 1 };
  events: {
    onReady?: () => void;
    /** Either the bare value classic builds pass or the modern `{data}` wrap. */
    onStateChange?: (payload: number | { data: number }) => void;
    onError?: (payload: number | { data: number }) => void;
  };
}

/**
 * A stand-in for the IFrame API's player: records the calls the backend makes
 * on it and lets tests fire the API's events. The constructor appends a real
 * (inert) iframe to the host, mirroring what `YT.Player` does in the browser.
 */
class FakeYouTubePlayer {
  private readonly options: FakePlayerOptions;
  readonly iframe: HTMLIFrameElement;
  /**
   * The video id the backend constructed with. The real API negotiates its
   * method surface with the embed only once a real video is behind the
   * player, so the id must exist at construction — the fake records it so a
   * regression to the cue-after pattern cannot pass silently.
   */
  readonly videoId: string | undefined;
  /** The playerVars passed at construction (origin, disablekb). */
  readonly playerVars: FakePlayerOptions['playerVars'];
  currentTime = 0;
  duration = 0;
  playerState = -1;
  /**
   * Optional delay (ms) before `seekTo` updates `currentTime`, modeling the
   * IFrame API's asynchronous postMessage round trip. Zero applies inline so
   * existing tests without fake timers stay unchanged; `Infinity` models an
   * embed that never reaches the requested time.
   */
  seekLagMs = 0;
  private pendingSeeks: number[] = [];

  constructor(host: HTMLElement, options: FakePlayerOptions) {
    this.options = options;
    this.videoId = options.videoId;
    this.playerVars = options.playerVars;
    this.iframe = document.createElement('iframe');
    host.appendChild(this.iframe);
    players.push(this);
  }

  getCurrentTime = vi.fn(() => this.currentTime);
  getDuration = vi.fn(() => this.duration);
  getPlayerState = vi.fn(() => this.playerState);
  playVideo = vi.fn(() => {
    this.playerState = PLAYING;
    this.dispatch('onStateChange', PLAYING);
  });
  pauseVideo = vi.fn(() => {
    this.playerState = PAUSED;
    this.dispatch('onStateChange', PAUSED);
  });
  seekTo = vi.fn((time: number) => {
    // A seek starts the embed fetching — and from any state but PAUSED the API
    // plays the recording, which is the behaviour every cold-jump test below
    // turns on. The state moves here; the PLAYING event arrives later, as it
    // does in the browser, so the tests fire it.
    if (this.playerState !== PAUSED) this.playerState = BUFFERING;
    if (this.seekLagMs === 0) {
      this.currentTime = time;
    } else if (Number.isFinite(this.seekLagMs)) {
      const id = window.setTimeout(() => {
        this.currentTime = time;
      }, this.seekLagMs);
      this.pendingSeeks.push(id);
    }
  });
  setVolume = vi.fn();
  destroy = vi.fn(() => {
    for (const id of this.pendingSeeks) window.clearTimeout(id);
    this.pendingSeeks.length = 0;
    this.iframe.remove();
  });

  /** Fires one of the API's events, exactly as the browser would. */
  dispatch(
    event: 'onReady' | 'onStateChange' | 'onError',
    arg?: number | { data: number },
  ): void {
    const handler = this.options.events[event] as
      | ((arg?: number | { data: number }) => void)
      | undefined;
    handler?.(arg);
  }
}

const players: FakeYouTubePlayer[] = [];
/** Controllers created by the load helper — destroyed after each test so a
 * running poll interval never outlives its test. */
const created: AudioController[] = [];
/** Mounted containers added to document.body by focus tests — removed after each test. */
const mounted: HTMLElement[] = [];

beforeEach(() => {
  players.length = 0;
  created.length = 0;
  mounted.length = 0;
  vi.stubGlobal('YT', { Player: FakeYouTubePlayer });
});

afterEach(() => {
  for (const controller of created) controller.destroy();
  for (const el of mounted) el.remove();
  mounted.length = 0;
  document
    .querySelectorAll('script[src="https://www.youtube.com/iframe_api"], script[src*="www-widgetapi"]')
    .forEach((tag) => tag.remove());
  delete window.onYouTubeIframeAPIReady;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Flushes the microtask queue, so the promise chains behind `load` settle. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** Loads a YouTube source through the public seam; returns the created fake. */
async function loadYouTube(container: HTMLElement, url: string = CANONICAL_URL, duration = 0) {
  const controller = createAudioController();
  created.push(controller);
  const pending = controller.load({ source: 'youtube', url, container, duration });
  await flush();
  const player = players.at(-1)!;
  return { controller, pending, player };
}

/** Brings the player to its ready state at a known duration and settles load. */
async function loadReady(container: HTMLElement, duration = 42) {
  const loaded = await loadYouTube(container);
  loaded.player.duration = duration;
  loaded.player.dispatch('onReady');
  const result = await loaded.pending;
  return { ...loaded, result };
}

describe('AudioController YouTube playback', () => {
  it('loads the URL into an embedded player and renders the shared ruler', async () => {
    const container = document.createElement('div');
    const { result, player } = await loadReady(container);

    expect(result).toEqual({ duration: 42 });
    // The video stays visible inside the container, per the API's terms.
    expect(container.querySelector('.rm-youtube-player iframe')).not.toBeNull();
    // The embed is constructed with the video id from the canonical URL. The
    // API negotiates the player's method surface with the embed only once a
    // real video is behind it, so cueing after construction is not an option
    // the modern API offers.
    expect(player.videoId).toBe('dQw4w9WgXcQ');
    // The shared ruler sits below the video.
    expect(container.querySelector('.rm-youtube-ruler .rm-ruler')).not.toBeNull();
  });

  it('publishes the metadata duration through the playback state', async () => {
    const container = document.createElement('div');
    const { controller } = await loadReady(container);

    expect(controller.getPlaybackState()).toMatchObject({
      duration: 42,
      playing: false,
      currentTime: 0,
    });
  });

  it('togglePlay plays and pauses the embed, tracking state', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    controller.togglePlay();
    expect(player.playVideo).toHaveBeenCalledTimes(1);
    expect(controller.getPlaybackState().playing).toBe(true);

    controller.togglePlay();
    expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    expect(controller.getPlaybackState().playing).toBe(false);
  });

  it('treats buffering as active — toggle pauses instead of re-playing', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    player.playerState = 3; // buffering
    controller.togglePlay();
    expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    expect(player.playVideo).not.toHaveBeenCalled();
  });

  it('publishes playing from the API state changes, including the end', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    player.dispatch('onStateChange', PLAYING);
    expect(controller.getPlaybackState().playing).toBe(true);

    player.dispatch('onStateChange', PAUSED);
    expect(controller.getPlaybackState().playing).toBe(false);

    player.dispatch('onStateChange', 0); // ended
    expect(controller.getPlaybackState().playing).toBe(false);
  });

  it('reads the wrapped state events the modern API delivers', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    // The current widgetapi wraps every event as {target, data} — the raw
    // number the classic builds passed is the `data` field now.
    player.dispatch('onStateChange', { data: PLAYING });
    expect(controller.getPlaybackState().playing).toBe(true);

    player.dispatch('onStateChange', { data: PAUSED });
    expect(controller.getPlaybackState().playing).toBe(false);
  });

  it('reads the wrapped error codes the modern API delivers', async () => {
    const container = document.createElement('div');
    const { pending, player } = await loadYouTube(container);

    player.dispatch('onError', { data: 101 });
    const result = await pending;

    expect(result).toMatchObject({ duration: 0 });
    expect(result.error).toBeInstanceOf(YouTubePlaybackError);
    expect(result.error?.code).toBe(101);
  });

  it('seek clamps to the recording and calls seekTo with exact landings', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    controller.seek(10);
    expect(player.seekTo).toHaveBeenCalledWith(10, true);
    expect(controller.getPlaybackState().currentTime).toBe(10);

    controller.seek(10_000);
    expect(player.seekTo).toHaveBeenLastCalledWith(42, true);

    controller.seek(-5);
    expect(player.seekTo).toHaveBeenLastCalledWith(0, true);
  });

  it('a ruler click seeks the embed and the playhead', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);
    const ruler = container.querySelector('.rm-ruler') as HTMLElement;
    Object.defineProperty(ruler, 'getBoundingClientRect', {
      value: () => ({ left: 0, width: 200, right: 200, top: 0, bottom: 96 }),
    });

    ruler.dispatchEvent(new MouseEvent('click', { clientX: 100 }));

    expect(player.seekTo).toHaveBeenCalledWith(21, true);
    expect(controller.getPlaybackState().currentTime).toBe(21);
  });

  it('pauses a cold jump as soon as there is a video to pause', async () => {
    // A cold screen opens cued — the player is constructed with the video id —
    // and unstarted is the instant before that; ended still restarts the
    // recording from a seek. seekTo plays from all three, so the pause is owed;
    // it waits for PLAYING because pausing an embed that has never loaded
    // blanks it and leaves every later seek nothing to move.
    for (const state of [UNSTARTED, ENDED, CUED]) {
      const container = document.createElement('div');
      const { controller, player } = await loadReady(container);
      player.playerState = state;

      controller.seek(10);
      expect(player.pauseVideo).not.toHaveBeenCalled();

      // The real embed's pause event arrives a round trip after the command, so
      // the store must not be left waiting on it for the truth.
      player.pauseVideo.mockImplementation(() => {});
      player.dispatch('onStateChange', PLAYING);

      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      expect(controller.getPlaybackState().playing).toBe(false);
      // The jump landed where it asked — the pause stops the recording there
      // rather than seeking it back, which from the state PLAYING reports would
      // start it playing again.
      expect(player.seekTo).toHaveBeenCalledTimes(1);
      expect(player.currentTime).toBe(10);
      expect(controller.getPlaybackState().currentTime).toBe(10);

      // That one pause settles the debt: the next playing is the student's own,
      // and a jump's pause is not owed on it.
      player.dispatch('onStateChange', PLAYING);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    }
  });

  it('lands the owed pause on the latest jump, not the first', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);
    player.playerState = CUED;

    controller.seek(10); // owes a pause here
    // The first seek left the embed fetching, so the second jump arrives with
    // the debt still unpaid — and it is the one the student aimed last.
    controller.seek(30);

    player.dispatch('onStateChange', PLAYING);

    expect(player.pauseVideo).toHaveBeenCalledTimes(1);
    expect(player.currentTime).toBe(30);
    expect(controller.getPlaybackState().currentTime).toBe(30);
  });

  it('the play the student asks for outranks the pause a jump owes', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);
    player.playerState = CUED;
    controller.seek(10); // owes a pause
    player.playerState = CUED; // still cued: the embed has not started it yet

    controller.togglePlay(); // the student presses Space
    expect(player.playVideo).toHaveBeenCalledTimes(1);

    player.dispatch('onStateChange', PLAYING);

    expect(player.pauseVideo).not.toHaveBeenCalled();
    expect(controller.getPlaybackState().playing).toBe(true);
  });

  it('a jump on a player that has already played only seeks', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);
    player.playVideo();

    controller.seek(10);
    player.dispatch('onStateChange', PLAYING);

    expect(player.pauseVideo).not.toHaveBeenCalled();
    expect(controller.getPlaybackState().playing).toBe(true);
  });

  it('setVolume maps the 0–1 slider to the API 0–100 scale', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    controller.setVolume(0.4);
    expect(player.setVolume).toHaveBeenCalledWith(40);
    expect(controller.getPlaybackState().volume).toBe(0.4);

    controller.setVolume(9);
    expect(player.setVolume).toHaveBeenLastCalledWith(100);
  });

  it('applies the stored volume to the fresh embed once it is ready', async () => {
    const container = document.createElement('div');
    const controller = createAudioController();
    created.push(controller);
    controller.setVolume(0.4); // carried over from the user's last session

    const pending = controller.load({ source: 'youtube', url: CANONICAL_URL, container, duration: 0 });
    await flush();
    const player = players.at(-1)!;
    // The embed starts at the API's default; nothing has played to apply it to.
    expect(player.setVolume).not.toHaveBeenCalled();

    player.duration = 42;
    player.dispatch('onReady');
    await pending;

    expect(player.setVolume).toHaveBeenCalledWith(40);
  });

  it('polls the playhead from the embed and publishes time updates', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    player.currentTime = 7.5;
    await vi.advanceTimersByTimeAsync(250);

    expect(controller.getPlaybackState().currentTime).toBe(7.5);
  });

  it('stops polling and destroys the iframe on teardown — safely repeated', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    controller.destroy();
    expect(player.destroy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('iframe')).toBeNull();

    // The poll is dead: a moving embed clock no longer reaches the store.
    const callsAfterDestroy = player.getCurrentTime.mock.calls.length;
    player.currentTime = 99;
    await vi.advanceTimersByTimeAsync(500);
    expect(player.getCurrentTime.mock.calls.length).toBe(callsAfterDestroy);

    // Repeated teardown is a no-op, not a crash.
    expect(() => controller.destroy()).not.toThrow();
  });

  it('reads the live playhead from the embed for keyboard navigation', async () => {
    const container = document.createElement('div');
    const { controller, player } = await loadReady(container);

    player.currentTime = 33.3;
    expect(controller.getCurrentTime()).toBe(33.3);
  });

  it('surfaces an embed error through the load result, with a zero ruler', async () => {
    const container = document.createElement('div');
    const { pending, player } = await loadYouTube(container);

    player.dispatch('onError', 101);
    const result = await pending;

    expect(result).toMatchObject({ duration: 0 });
    expect(result.error).toBeInstanceOf(YouTubePlaybackError);
    expect(result.error?.code).toBe(101);
    // The ruler still renders (a single zero tick) — the timeline survives.
    expect(container.querySelector('.rm-ruler')).not.toBeNull();
  });

  it('renders the ruler from the stored duration when the embed errors — marks stay visible', async () => {
    const container = document.createElement('div');
    // The record's duration: from the server row or persisted from an
    // earlier load. The dead embed reports nothing, so this is the only
    // honest timeline left.
    const { controller, pending, player } = await loadYouTube(container, CANONICAL_URL, 604.2);

    player.dispatch('onError', 101);
    const result = await pending;

    expect(result).toMatchObject({ duration: 604.2 });
    expect(result.error?.code).toBe(101);
    expect(controller.getPlaybackState().duration).toBe(604.2);
    // A real timeline, not the zero tick: multiple labeled ticks render.
    const ticks = container.querySelectorAll('.rm-ruler-tick');
    expect(ticks.length).toBeGreaterThan(1);
  });

  it('waits for the error when ready reports no playable duration', async () => {
    const container = document.createElement('div');
    const { pending, player } = await loadYouTube(container);
    let outcome: unknown = 'pending';
    void pending.then((result) => {
      outcome = result;
    });

    player.dispatch('onReady'); // duration 0 — metadata still in flight
    await flush();
    expect(outcome).toBe('pending');

    player.dispatch('onError', 100);
    await flush();
    expect(outcome).toMatchObject({ duration: 0 });
    expect((outcome as { error: YouTubePlaybackError }).error.code).toBe(100);
  });

  it('settles once the metadata duration lands after ready had none', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const { controller, pending, player } = await loadYouTube(container);
    let outcome: unknown = 'pending';
    void pending.then((result) => {
      outcome = result;
    });

    player.dispatch('onReady'); // duration 0 — metadata still in flight
    await flush();
    expect(outcome).toBe('pending');

    player.duration = 42;
    await vi.advanceTimersByTimeAsync(250);

    expect(outcome).toMatchObject({ duration: 42 });
    expect(controller.getPlaybackState().duration).toBe(42);
  });

  it('fails honestly when the metadata duration never arrives after ready', async () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    const { pending, player } = await loadYouTube(container);

    player.dispatch('onReady'); // duration 0, and it never improves
    await vi.advanceTimersByTimeAsync(10_100);

    const result = await pending;
    expect(result).toMatchObject({ duration: 0 });
    expect(result.error).toBeInstanceOf(YouTubePlaybackError);
    expect(result.error?.code).toBe(0);
  });

  it('rejects a URL the domain would reject, before any embed exists', async () => {
    const container = document.createElement('div');
    const { pending } = await loadYouTube(container, 'not a youtube link');

    const result = await pending;
    expect(result).toMatchObject({ duration: 0 });
    expect(result.error).toBeInstanceOf(YouTubePlaybackError);
    expect(result.error?.code).toBe(2);
    expect(players).toHaveLength(0); // no embed was ever constructed
    expect(container.querySelector('.rm-ruler')).not.toBeNull();
  });

  it('ignores an error that arrives after a successful ready', async () => {
    const container = document.createElement('div');
    const { pending, player, result } = await loadReady(container);

    player.dispatch('onError', 150);
    expect(await pending).toEqual(result);
  });

  it('injects the iframe_api script when the API is absent and loads once it arrives', async () => {
    // This test owns the script lifecycle — no preloaded YT global.
    vi.unstubAllGlobals();
    const container = document.createElement('div');
    const { pending } = await loadYouTube(container);

    expect(
      document.head.querySelector('script[src="https://www.youtube.com/iframe_api"]'),
    ).not.toBeNull();
    expect(players).toHaveLength(0); // nothing to embed until the API lands

    vi.stubGlobal('YT', { Player: FakeYouTubePlayer });
    window.onYouTubeIframeAPIReady?.();
    await flush();
    const player = players.at(-1)!;
    player.duration = 42;
    player.dispatch('onReady');

    expect(await pending).toEqual({ duration: 42 });
  });

  it('surfaces a load failure when the API never arrives', async () => {
    vi.useFakeTimers();
    // No preloaded YT global: the backend waits on the script that never loads.
    vi.unstubAllGlobals();
    const container = document.createElement('div');
    const { pending } = await loadYouTube(container);

    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;

    expect(result).toMatchObject({ duration: 0 });
    expect(result.error).toBeInstanceOf(YouTubePlaybackError);
    expect(result.error?.code).toBe(0);
    expect(container.querySelector('.rm-ruler')).not.toBeNull();
  });

  it('a retry after the API timeout re-injects a fresh script instead of waiting on the dead one', async () => {
    vi.useFakeTimers();
    // No preloaded YT global: the backend waits on the script that never loads.
    vi.unstubAllGlobals();
    const container = document.createElement('div');

    // First attempt: the API never arrives; the deadline fires.
    const first = createAudioController();
    created.push(first);
    const firstLoad = first.load({
      source: 'youtube',
      url: CANONICAL_URL,
      container,
      duration: 604.2,
    });
    const injected = document.head.querySelector(
      'script[src="https://www.youtube.com/iframe_api"]',
    );
    expect(injected).not.toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    const firstResult = await firstLoad;
    expect(firstResult.error?.code).toBe(0);
    // The timeout publishes the stored duration too — the store and the
    // rendered timeline agree on the recording's length.
    expect(firstResult.duration).toBe(604.2);
    expect(first.getPlaybackState().duration).toBe(604.2);
    // The dead script tag is gone — the corpse was the reason the API never
    // arrived, and Retry must not wait on it for another full deadline.
    expect(
      document.head.querySelector('script[src="https://www.youtube.com/iframe_api"]'),
    ).toBeNull();

    // Retry: a fresh script is injected for the next attempt.
    const second = createAudioController();
    created.push(second);
    const secondLoad = second.load({
      source: 'youtube',
      url: CANONICAL_URL,
      container,
      duration: 604.2,
    });
    await flush();
    const reinjected = document.head.querySelector(
      'script[src="https://www.youtube.com/iframe_api"]',
    );
    expect(reinjected).not.toBeNull();
    expect(reinjected).not.toBe(injected);

    vi.stubGlobal('YT', { Player: FakeYouTubePlayer });
    window.onYouTubeIframeAPIReady?.();
    await flush();
    const player = players.at(-1)!;
    player.duration = 604.2;
    player.dispatch('onReady');

    expect(await secondLoad).toEqual({ duration: 604.2 });
  });

  it('stops the API deadline once the API arrives, however slow the player is', async () => {
    vi.useFakeTimers();
    // No preloaded YT global: the backend waits on the script, which arrives
    // just before the deadline; the player itself then reports ready late.
    vi.unstubAllGlobals();
    const container = document.createElement('div');
    const { pending } = await loadYouTube(container);

    await vi.advanceTimersByTimeAsync(9_000);
    vi.stubGlobal('YT', { Player: FakeYouTubePlayer });
    window.onYouTubeIframeAPIReady?.();
    await flush();
    const player = players.at(-1)!;

    await vi.advanceTimersByTimeAsync(5_000);
    player.duration = 42;
    player.dispatch('onReady');

    expect(await pending).toEqual({ duration: 42 });
  });

  describe('playhead hold during seek lag (T116)', () => {
    it('holds the requested time across getCurrentTime and polls until the embed catches up', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const { controller, player } = await loadReady(container, 120);
      player.playerState = PAUSED;
      player.seekLagMs = 300;

      controller.seek(20);
      expect(controller.getCurrentTime()).toBe(20);
      expect(controller.getPlaybackState().currentTime).toBe(20);

      // A 250ms poll lands while the embed still reports 0 — neither
      // getCurrentTime nor the store may snap back to the stale reading.
      await vi.advanceTimersByTimeAsync(250);
      expect(player.currentTime).toBe(0);
      expect(controller.getCurrentTime()).toBe(20);
      expect(controller.getPlaybackState().currentTime).toBe(20);

      // Once the embed lands at 20, its clock is trusted again — a later seek
      // made in the embed's own controls comes straight through.
      await vi.advanceTimersByTimeAsync(50);
      expect(player.currentTime).toBe(20);
      expect(controller.getCurrentTime()).toBe(20);

      player.currentTime = 55;
      await vi.advanceTimersByTimeAsync(250);
      expect(controller.getCurrentTime()).toBe(55);
      expect(controller.getPlaybackState().currentTime).toBe(55);
    });

    it('does not release the hold on a 0.1s nudge when the embed still reports the old time', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const { controller, player } = await loadReady(container, 120);
      player.playerState = PAUSED;
      player.currentTime = 20;
      player.seekLagMs = 300;

      // Forward 0.1s nudge: the old reading (20.0) is already close to 20.1,
      // but nearness alone must not release the hold.
      controller.seek(20.1);
      await vi.advanceTimersByTimeAsync(250);
      expect(player.currentTime).toBe(20);
      expect(controller.getCurrentTime()).toBe(20.1);
      expect(controller.getPlaybackState().currentTime).toBe(20.1);

      // Wait for landing, then verify the same for a backward 0.1s nudge.
      await vi.advanceTimersByTimeAsync(50);
      expect(controller.getCurrentTime()).toBe(20.1);

      controller.seek(20.0);
      await vi.advanceTimersByTimeAsync(250);
      expect(player.currentTime).toBe(20.1);
      expect(controller.getCurrentTime()).toBe(20.0);
      expect(controller.getPlaybackState().currentTime).toBe(20.0);
    });

    it('replaces the active hold on a second seek and ignores an intermediate landing', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const { controller, player } = await loadReady(container, 120);
      player.playerState = PAUSED;
      player.currentTime = 20;
      player.seekLagMs = 300;

      controller.seek(20.1);
      await vi.advanceTimersByTimeAsync(250);
      expect(controller.getCurrentTime()).toBe(20.1);

      // Second nudge lands during the first seek's lag.
      controller.seek(20.2);
      expect(controller.getCurrentTime()).toBe(20.2);

      // At t=300ms the first seek's reply (20.1) lands, while the second seek
      // (20.2) is still in flight — 20.1 must not release the hold for 20.2.
      await vi.advanceTimersByTimeAsync(50);
      expect(player.currentTime).toBe(20.1);
      expect(controller.getCurrentTime()).toBe(20.2);
      expect(controller.getPlaybackState().currentTime).toBe(20.2);

      // At t=550ms the second seek lands at 20.2 and releases the hold.
      await vi.advanceTimersByTimeAsync(250);
      expect(player.currentTime).toBe(20.2);
      expect(controller.getCurrentTime()).toBe(20.2);
    });

    it('releases the hold while playing once the embed lands and advances forward', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const { controller, player } = await loadReady(container, 120);
      player.playVideo();
      player.seekLagMs = 150;

      controller.seek(30);
      // While the seek is still in flight, stale forward playback from 0 does
      // not release the hold.
      player.currentTime = 0.1;
      await vi.advanceTimersByTimeAsync(100);
      expect(controller.getCurrentTime()).toBe(30);

      // Seek lands at t=150ms, playback resumes and advances to 30.15 by t=250ms.
      await vi.advanceTimersByTimeAsync(50);
      player.playerState = PLAYING;
      player.currentTime = 30.15;
      await vi.advanceTimersByTimeAsync(100);
      expect(controller.getCurrentTime()).toBe(30.15);
      expect(controller.getPlaybackState().currentTime).toBe(30.15);
    });

    it('does not release a backward 0.1s nudge while playing on stale forward playback', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const { controller, player } = await loadReady(container, 120);
      player.playVideo();
      player.currentTime = 20;
      player.seekLagMs = 300;

      controller.seek(19.9);
      player.playerState = PLAYING;
      // Stale playback keeps advancing past 20.0 while the seek is in flight.
      player.currentTime = 20.1;
      await vi.advanceTimersByTimeAsync(250);
      expect(controller.getCurrentTime()).toBe(19.9);
      expect(controller.getPlaybackState().currentTime).toBe(19.9);

      // Once the seek lands at 19.9, the hold releases.
      await vi.advanceTimersByTimeAsync(50);
      expect(controller.getCurrentTime()).toBe(19.9);
    });

    it('trusts the embed clock again after the ~1s deadline if the target is never reached', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const { controller, player } = await loadReady(container, 120);
      player.playerState = PAUSED;
      player.currentTime = 5;
      player.seekLagMs = Infinity;

      controller.seek(40);
      await vi.advanceTimersByTimeAsync(750);
      expect(controller.getCurrentTime()).toBe(40);
      expect(controller.getPlaybackState().currentTime).toBe(40);

      // Past the one-second deadline, the embed's own reading wins again.
      player.currentTime = 12;
      await vi.advanceTimersByTimeAsync(250);
      expect(controller.getCurrentTime()).toBe(12);
      expect(controller.getPlaybackState().currentTime).toBe(12);
    });
  });

  describe('before-ready seeks and player method guards (T116)', () => {
    it('remembers a seek before ready without calling any player method, shows it at once, and applies it paused on ready', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      const { controller, pending, player } = await loadYouTube(container, CANONICAL_URL, 120);
      player.playerState = CUED;
      player.seekLagMs = 300;

      // Two seeks arrive before onReady — the last one wins, shows immediately,
      // and touches no method on the unready player.
      controller.seek(15);
      controller.seek(30);
      expect(controller.getPlaybackState().currentTime).toBe(30);
      expect(controller.getCurrentTime()).toBe(30);
      expect(player.seekTo).not.toHaveBeenCalled();
      expect(player.getPlayerState).not.toHaveBeenCalled();
      expect(player.getCurrentTime).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(player.setVolume).not.toHaveBeenCalled();

      // Once ready, the remembered seek is applied (not reset to 0) and held
      // through the embed's lag.
      player.duration = 120;
      player.dispatch('onReady');
      await pending;

      expect(player.seekTo).toHaveBeenCalledTimes(1);
      expect(player.seekTo).toHaveBeenCalledWith(30, true);
      expect(controller.getPlaybackState().currentTime).toBe(30);
      expect(controller.getCurrentTime()).toBe(30);

      // A poll during lag still holds 30.
      await vi.advanceTimersByTimeAsync(250);
      expect(controller.getPlaybackState().currentTime).toBe(30);

      // The cold jump still owes its pause — when the embed starts playing it
      // is paused at 30 rather than left running.
      player.pauseVideo.mockImplementation(() => {});
      player.dispatch('onStateChange', PLAYING);
      expect(player.pauseVideo).toHaveBeenCalledTimes(1);
      expect(controller.getPlaybackState().playing).toBe(false);
    });

    it('clamps a pre-ready seek to the measured duration on ready', async () => {
      const container = document.createElement('div');
      const { controller, pending, player } = await loadYouTube(container);
      player.playerState = CUED;

      controller.seek(999);
      expect(controller.getPlaybackState().currentTime).toBe(999);

      player.duration = 42;
      player.dispatch('onReady');
      await pending;

      expect(player.seekTo).toHaveBeenCalledWith(42, true);
      expect(controller.getPlaybackState().currentTime).toBe(42);
    });

    it('calls no player method from seek, togglePlay, setVolume, or getCurrentTime before ready', async () => {
      const container = document.createElement('div');
      const { controller, pending, player } = await loadYouTube(container);

      controller.seek(12);
      controller.togglePlay();
      controller.setVolume(0.3);
      expect(controller.getCurrentTime()).toBe(12);

      expect(player.seekTo).not.toHaveBeenCalled();
      expect(player.getPlayerState).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(player.setVolume).not.toHaveBeenCalled();
      expect(player.getCurrentTime).not.toHaveBeenCalled();

      // The volume set before ready is applied once the player settles.
      player.duration = 60;
      player.dispatch('onReady');
      await pending;

      expect(player.setVolume).toHaveBeenCalledWith(30);
    });

    it('does not throw if the pre-ready player object has no negotiated methods yet', async () => {
      // Mirrors the real YouTube IFrame API before onReady: the constructor
      // returns an object whose playback methods are attached only when the
      // embed finishes its handshake and fires onReady.
      const seekTo = vi.fn();
      const setVolume = vi.fn();
      let fireReady: (() => void) | undefined;
      vi.stubGlobal('YT', {
        Player: class BarePreReadyPlayer {
          constructor(_host: HTMLElement, options: FakePlayerOptions) {
            fireReady = () => {
              Object.assign(this, {
                getCurrentTime: vi.fn(() => 0),
                getDuration: vi.fn(() => 100),
                getPlayerState: vi.fn(() => CUED),
                playVideo: vi.fn(),
                pauseVideo: vi.fn(),
                seekTo,
                setVolume,
              });
              options.events.onReady?.();
            };
          }
          destroy = vi.fn();
        },
      });

      const container = document.createElement('div');
      const controller = createAudioController();
      created.push(controller);
      const pending = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 100,
      });
      await flush();

      expect(() => controller.seek(25)).not.toThrow();
      expect(() => controller.togglePlay()).not.toThrow();
      expect(() => controller.setVolume(0.5)).not.toThrow();
      expect(controller.getCurrentTime()).toBe(25);
      expect(controller.getPlaybackState().currentTime).toBe(25);

      fireReady?.();
      await pending;

      expect(seekTo).toHaveBeenCalledWith(25, true);
      expect(setVolume).toHaveBeenCalledWith(50);
    });
  });

  describe('failed-load playhead behaviour (T116)', () => {
    it('uses the stored playhead after onError and lets seeks move it without calling player methods', async () => {
      const container = document.createElement('div');
      const { controller, pending, player } = await loadYouTube(container, CANONICAL_URL, 120);

      player.dispatch('onError', 101);
      await pending;

      // The dead embed reports 0; the controller must ignore it and track the
      // stored playhead as seeks arrive.
      controller.seek(20);
      expect(controller.getPlaybackState().currentTime).toBe(20);
      expect(controller.getCurrentTime()).toBe(20);

      // Stepping +5s twice from getCurrentTime() advances 20 -> 25 -> 30.
      controller.seek(controller.getCurrentTime() + 5);
      expect(controller.getCurrentTime()).toBe(25);
      controller.seek(controller.getCurrentTime() + 5);
      expect(controller.getCurrentTime()).toBe(30);

      // Seeks clamp to the known duration; transport calls touch no dead method.
      controller.seek(500);
      expect(controller.getCurrentTime()).toBe(120);
      controller.togglePlay();
      controller.setVolume(0.5);

      expect(player.getCurrentTime).not.toHaveBeenCalled();
      expect(player.seekTo).not.toHaveBeenCalled();
      expect(player.getPlayerState).not.toHaveBeenCalled();
      expect(player.playVideo).not.toHaveBeenCalled();
      expect(player.pauseVideo).not.toHaveBeenCalled();
      expect(player.setVolume).not.toHaveBeenCalled();
    });

    it('keeps a seek requested before onError, clamped to the known duration', async () => {
      const container = document.createElement('div');
      const { controller, pending, player } = await loadYouTube(container, CANONICAL_URL, 120);

      controller.seek(35);
      player.dispatch('onError', 150);
      await pending;

      expect(controller.getPlaybackState().currentTime).toBe(35);
      expect(controller.getCurrentTime()).toBe(35);

      // A pre-failure seek beyond the known duration clamps to it.
      const container2 = document.createElement('div');
      const second = await loadYouTube(container2, CANONICAL_URL, 120);
      second.controller.seek(500);
      second.player.dispatch('onError', 150);
      await second.pending;

      expect(second.controller.getPlaybackState().currentTime).toBe(120);
      expect(second.controller.getCurrentTime()).toBe(120);
    });

    it('keeps a pre-failure seek clamped to known duration on metadata timeout and API timeout', async () => {
      vi.useFakeTimers();

      // Metadata timeout path: onReady fires with duration 0 and never updates.
      const container1 = document.createElement('div');
      const meta = await loadYouTube(container1, CANONICAL_URL, 90);
      meta.controller.seek(45);
      meta.player.dispatch('onReady');
      await vi.advanceTimersByTimeAsync(10_100);
      await meta.pending;

      expect(meta.controller.getPlaybackState().currentTime).toBe(45);
      expect(meta.controller.getCurrentTime()).toBe(45);

      // API script timeout path: script never arrives.
      vi.unstubAllGlobals();
      const container2 = document.createElement('div');
      const api = await loadYouTube(container2, CANONICAL_URL, 90);
      api.controller.seek(150);
      await vi.advanceTimersByTimeAsync(10_000);
      await api.pending;

      expect(api.controller.getPlaybackState().currentTime).toBe(90);
      expect(api.controller.getCurrentTime()).toBe(90);
    });
  });

  describe('recording load terminal state (T117)', () => {
    it('waits when an incomplete window.YT stub is in place and succeeds once YT.Player appears', async () => {
      // Mirrors iframe_api having run (setting the loading stub) before
      // www-widgetapi.js has attached YT.Player and invoked the ready callback.
      const stub: Record<string, unknown> = { loading: 1, loaded: 0 };
      vi.stubGlobal('YT', stub);

      const container = document.createElement('div');
      const controller = createAudioController();
      created.push(controller);
      const pending = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 120,
      });
      await flush();

      // No player built yet and no error thrown against the incomplete stub.
      expect(players).toHaveLength(0);

      // Once www-widgetapi finishes, YT.Player is attached and the callback runs.
      stub.Player = FakeYouTubePlayer;
      stub.loaded = 1;
      window.onYouTubeIframeAPIReady?.();
      await flush();

      expect(players).toHaveLength(1);
      const player = players[0];
      player.duration = 120;
      player.dispatch('onReady');

      expect(await pending).toEqual({ duration: 120 });
    });

    it('removes the incomplete stub, iframe_api tag, and www-widgetapi tag on script deadline so Retry starts clean', async () => {
      vi.useFakeTimers();
      vi.unstubAllGlobals();
      const container = document.createElement('div');
      const controller = createAudioController();
      created.push(controller);

      const firstLoad = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 604.2,
      });
      const firstScript = document.head.querySelector(
        'script[src="https://www.youtube.com/iframe_api"]',
      );
      expect(firstScript).not.toBeNull();

      // Simulate iframe_api having executed (installing its loading stub and
      // injecting www-widgetapi.js) while www-widgetapi.js is blocked.
      vi.stubGlobal('YT', { loading: 1, loaded: 0 });
      const widgetScript = document.createElement('script');
      widgetScript.src =
        'https://www.youtube.com/s/player/abc123/www-widgetapi.vflset/www-widgetapi.js';
      document.head.appendChild(widgetScript);

      await vi.advanceTimersByTimeAsync(10_000);
      const firstResult = await firstLoad;

      expect(firstResult.error).toBeInstanceOf(YouTubePlaybackError);
      expect(firstResult.error?.code).toBe(0);
      expect(firstResult.duration).toBe(604.2);
      expect(controller.getPlaybackState().duration).toBe(604.2);

      // Every piece of the partial load is gone so a re-injected iframe_api
      // fetches www-widgetapi fresh instead of seeing YT.loading === 1.
      expect(window.YT).toBeUndefined();
      expect(
        document.querySelector('script[src="https://www.youtube.com/iframe_api"]'),
      ).toBeNull();
      expect(document.querySelector('script[src*="www-widgetapi"]')).toBeNull();

      // Retry on the same controller injects a fresh script and succeeds.
      const retryLoad = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 604.2,
      });
      await flush();
      const secondScript = document.head.querySelector(
        'script[src="https://www.youtube.com/iframe_api"]',
      );
      expect(secondScript).not.toBeNull();
      expect(secondScript).not.toBe(firstScript);

      vi.stubGlobal('YT', { Player: FakeYouTubePlayer });
      window.onYouTubeIframeAPIReady?.();
      await flush();

      const player = players.at(-1)!;
      player.duration = 604.2;
      player.dispatch('onReady');

      expect(await retryLoad).toEqual({ duration: 604.2 });
    });

    it('never removes a complete window.YT API when a script deadline fires', async () => {
      vi.useFakeTimers();
      vi.unstubAllGlobals();
      const container = document.createElement('div');
      const { pending } = await loadYouTube(container, CANONICAL_URL, 120);

      // A complete API appears without triggering this load's ready callback.
      const completeApi = { Player: FakeYouTubePlayer };
      vi.stubGlobal('YT', completeApi);
      const widgetScript = document.createElement('script');
      widgetScript.src =
        'https://www.youtube.com/s/player/abc123/www-widgetapi.vflset/www-widgetapi.js';
      document.head.appendChild(widgetScript);

      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;

      expect(result.error).toBeInstanceOf(YouTubePlaybackError);
      expect(result.error?.code).toBe(0);
      expect(window.YT).toBe(completeApi);
      expect(
        document.querySelector('script[src="https://www.youtube.com/iframe_api"]'),
      ).not.toBeNull();
      expect(document.querySelector('script[src*="www-widgetapi"]')).toBe(widgetScript);
    });

    it('settles as a failure with no unhandled rejection when YT.Player throws, keeping stored duration', async () => {
      vi.useFakeTimers();
      const boom = new Error('embed construction failed');
      const brokenApi = {
        Player: class ThrowingPlayer {
          constructor() {
            throw boom;
          }
        },
      };
      vi.stubGlobal('YT', brokenApi);

      const container = document.createElement('div');
      const controller = createAudioController();
      created.push(controller);
      const pending = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 240,
      });

      const result = await pending;

      expect(result.duration).toBe(240);
      expect(result.error).toBeInstanceOf(YouTubePlaybackError);
      expect(result.error?.code).toBe(0);
      expect(result.error?.cause).toBe(boom);
      expect(controller.getPlaybackState().duration).toBe(240);
      expect(container.querySelectorAll('.rm-ruler-tick').length).toBeGreaterThan(1);
      // A complete API is never removed, even when construction throws.
      expect(window.YT).toBe(brokenApi);

      // The script deadline was cancelled on failure — advancing past 10s is a no-op.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(window.YT).toBe(brokenApi);
    });

    it('fails 30s after construction when neither onReady nor onError fires, destroys the dead player, ignores late events, and lets Retry succeed', async () => {
      vi.useFakeTimers();
      vi.unstubAllGlobals();
      const container = document.createElement('div');
      const controller = createAudioController();
      created.push(controller);

      const firstLoad = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 604.2,
      });
      let outcome: unknown = 'pending';
      void firstLoad.then((result) => {
        outcome = result;
      });

      // The API arrives 8s in — construction happens here, so the 30s deadline
      // runs from t = 8s (expiring at t = 38s), not from load().
      await vi.advanceTimersByTimeAsync(8_000);
      const completeApi = { Player: FakeYouTubePlayer };
      vi.stubGlobal('YT', completeApi);
      window.onYouTubeIframeAPIReady?.();
      await flush();

      expect(players).toHaveLength(1);
      const deadPlayer = players[0];
      controller.seek(35);

      // Just before 30s after construction: still waiting, player still alive.
      await vi.advanceTimersByTimeAsync(29_999);
      expect(outcome).toBe('pending');
      expect(deadPlayer.destroy).not.toHaveBeenCalled();

      // At 30s after construction: fails honestly, keeps stored duration and
      // pre-failure seek, and destroys the dead player.
      await vi.advanceTimersByTimeAsync(1);
      const firstResult = await firstLoad;

      expect(firstResult.duration).toBe(604.2);
      expect(firstResult.error).toBeInstanceOf(YouTubePlaybackError);
      expect(firstResult.error?.code).toBe(0);
      expect(controller.getPlaybackState()).toMatchObject({
        duration: 604.2,
        currentTime: 35,
        playing: false,
      });
      expect(deadPlayer.destroy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('iframe')).toBeNull();
      expect(window.YT).toBe(completeApi);

      // Late events from the dead player are ignored.
      deadPlayer.duration = 604.2;
      deadPlayer.currentTime = 99;
      deadPlayer.dispatch('onReady');
      deadPlayer.dispatch('onStateChange', PLAYING);
      deadPlayer.dispatch('onError', 150);
      await vi.advanceTimersByTimeAsync(500);
      expect(controller.getPlaybackState()).toMatchObject({
        duration: 604.2,
        currentTime: 35,
        playing: false,
      });

      // Retry builds a new player and succeeds.
      const retryLoad = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 604.2,
      });
      await flush();

      expect(players).toHaveLength(2);
      const freshPlayer = players[1];
      expect(deadPlayer.destroy).toHaveBeenCalledTimes(1);
      freshPlayer.duration = 604.2;
      freshPlayer.dispatch('onReady');

      expect(await retryLoad).toEqual({ duration: 604.2 });
    });

    it('loads normally when the player becomes ready 20s after construction', async () => {
      vi.useFakeTimers();
      vi.unstubAllGlobals();
      const container = document.createElement('div');
      const { pending } = await loadYouTube(container, CANONICAL_URL, 120);

      await vi.advanceTimersByTimeAsync(9_000);
      vi.stubGlobal('YT', { Player: FakeYouTubePlayer });
      window.onYouTubeIframeAPIReady?.();
      await flush();

      const player = players.at(-1)!;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(player.destroy).not.toHaveBeenCalled();

      player.duration = 42;
      player.dispatch('onReady');
      expect(await pending).toEqual({ duration: 42 });

      // Advancing past 30s from construction does not touch the live player.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(player.destroy).not.toHaveBeenCalled();
    });

    it('settles two overlapping loads started while the API is still arriving', async () => {
      vi.unstubAllGlobals();
      const firstContainer = document.createElement('div');
      const secondContainer = document.createElement('div');

      const first = createAudioController();
      const second = createAudioController();
      created.push(first, second);

      const firstLoad = first.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container: firstContainer,
        duration: 60,
      });

      // iframe_api has installed its stub, but www-widgetapi has not landed yet
      // when the second load begins.
      const stub: Record<string, unknown> = { loading: 1, loaded: 0 };
      vi.stubGlobal('YT', stub);

      const secondLoad = second.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container: secondContainer,
        duration: 90,
      });
      await flush();

      // Only one iframe_api tag is injected and neither load has thrown or built yet.
      expect(
        document.querySelectorAll('script[src="https://www.youtube.com/iframe_api"]'),
      ).toHaveLength(1);
      expect(players).toHaveLength(0);

      // Once YT.Player appears and the ready callback fires, both loads construct
      // their players and settle.
      stub.Player = FakeYouTubePlayer;
      stub.loaded = 1;
      window.onYouTubeIframeAPIReady?.();
      await flush();

      expect(players).toHaveLength(2);
      players[0].duration = 60;
      players[0].dispatch('onReady');
      players[1].duration = 90;
      players[1].dispatch('onReady');

      expect(await firstLoad).toEqual({ duration: 60 });
      expect(await secondLoad).toEqual({ duration: 90 });
    });

    it('never builds a player for a load destroyed before the API arrives', async () => {
      vi.useFakeTimers();
      vi.unstubAllGlobals();

      const firstContainer = document.createElement('div');
      const secondContainer = document.createElement('div');

      const first = createAudioController();
      const second = createAudioController();
      created.push(first, second);

      void first.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container: firstContainer,
        duration: 60,
      });
      const secondLoad = second.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container: secondContainer,
        duration: 90,
      });

      // Destroy the first load before the API arrives.
      first.destroy();

      vi.stubGlobal('YT', { Player: FakeYouTubePlayer });
      window.onYouTubeIframeAPIReady?.();
      await flush();

      // Only the surviving load constructed a player.
      expect(players).toHaveLength(1);
      expect(firstContainer.querySelector('iframe')).toBeNull();
      expect(secondContainer.querySelector('iframe')).not.toBeNull();

      players[0].duration = 90;
      players[0].dispatch('onReady');
      expect(await secondLoad).toEqual({ duration: 90 });

      // Advancing past both deadlines causes no side effects from the destroyed load.
      await vi.advanceTimersByTimeAsync(40_000);
      expect(players).toHaveLength(1);
      expect(players[0].destroy).not.toHaveBeenCalled();
    });
  });

  describe('embed keyboard and focus handoff (T118)', () => {
    /** Mounts a container on document.body so jsdom allows focusing its iframe. */
    function mountContainer(): HTMLDivElement {
      const container = document.createElement('div');
      document.body.appendChild(container);
      mounted.push(container);
      return container;
    }

    /** Simulates a pointer moving over the embed and clicking into its iframe. */
    function clickEmbed(iframe: HTMLIFrameElement): void {
      iframe.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      iframe.focus();
      window.dispatchEvent(new Event('blur'));
    }

    it('constructs the player with disablekb: 1 while keeping origin', async () => {
      const container = document.createElement('div');
      const { player } = await loadReady(container);

      expect(player.playerVars).toEqual({
        origin: window.location.origin,
        disablekb: 1,
      });
    });

    it('suppresses any focus ring on the programmatic focus-return wrapper', () => {
      expect(youtubeCss).toMatch(/\.rm-youtube-frame:focus\s*\{[^}]*outline:\s*none;/);
    });

    it('returns focus on play/pause change after a pointer click without scrolling, and works on repeated clicks while hovered', async () => {
      const container = mountContainer();
      const { player } = await loadReady(container);
      const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');

      clickEmbed(player.iframe);
      // Before playback toggles (or pointer leaves), focus stays in the embed
      // so pointer clicks on Settings or drags on the scrubber are uninterrupted.
      expect(document.activeElement).toBe(player.iframe);

      // Click started playback: focus returns to the page with preventScroll,
      // even though the pointer has not left the embed.
      player.dispatch('onStateChange', PLAYING);
      expect(document.activeElement).not.toBe(player.iframe);
      expect(focusSpy).toHaveBeenLastCalledWith({ preventScroll: true });
      const returnedTo = document.activeElement as HTMLElement;
      expect(returnedTo.tabIndex).toBe(-1);

      // Clicking again without moving the pointer off the embed pauses and
      // returns focus again.
      player.iframe.focus();
      window.dispatchEvent(new Event('blur'));
      expect(document.activeElement).toBe(player.iframe);

      player.dispatch('onStateChange', PAUSED);
      expect(document.activeElement).not.toBe(player.iframe);
      expect(focusSpy).toHaveBeenLastCalledWith({ preventScroll: true });

      focusSpy.mockRestore();
    });

    it('waits through non-toggle buffering/same-state events (scrubbing) and returns focus when the pointer leaves the embed', async () => {
      const container = mountContainer();
      const { player } = await loadReady(container);

      // Start playback first so PLAYING is the established transport state.
      player.dispatch('onStateChange', PLAYING);

      clickEmbed(player.iframe);
      expect(document.activeElement).toBe(player.iframe);

      // Scrubbing while playing emits BUFFERING then PLAYING — not a play/pause
      // toggle, so focus stays put until the pointer leaves the embed.
      player.dispatch('onStateChange', BUFFERING);
      expect(document.activeElement).toBe(player.iframe);
      player.dispatch('onStateChange', PLAYING);
      expect(document.activeElement).toBe(player.iframe);

      // Leaving the embed returns focus to the page.
      player.iframe.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
      );
      expect(document.activeElement).not.toBe(player.iframe);
    });

    it('does not interrupt a pointer drag that crosses the embed edge until the button is released', async () => {
      const container = mountContainer();
      const { player } = await loadReady(container);

      clickEmbed(player.iframe);
      expect(document.activeElement).toBe(player.iframe);

      // Cursor crosses outside the iframe while primary mouse button is still
      // held down (e.g. dragging the bottom scrubber or volume slider).
      player.iframe.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, buttons: 1, relatedTarget: document.body }),
      );
      expect(document.activeElement).toBe(player.iframe);

      // Releasing the mouse button outside the embed returns focus to the page.
      window.dispatchEvent(new MouseEvent('mouseup'));
      expect(document.activeElement).not.toBe(player.iframe);
    });

    it('tracks pointer and returns focus when YT.Player replaces the host div with the iframe (real browser DOM)', async () => {
      let replacedIframe: HTMLIFrameElement | null = null;
      let fireReady: (() => void) | undefined;
      let fireState: ((state: number) => void) | undefined;
      vi.stubGlobal('YT', {
        Player: class ReplacingPlayer {
          constructor(host: HTMLElement, options: FakePlayerOptions) {
            const iframe = document.createElement('iframe');
            iframe.className = host.className;
            host.replaceWith(iframe);
            replacedIframe = iframe;
            fireReady = () => options.events.onReady?.();
            fireState = (state: number) => options.events.onStateChange?.({ data: state });
          }
          getCurrentTime = vi.fn(() => 0);
          getDuration = vi.fn(() => 60);
          getPlayerState = vi.fn(() => CUED);
          playVideo = vi.fn();
          pauseVideo = vi.fn();
          seekTo = vi.fn();
          setVolume = vi.fn();
          destroy = vi.fn(() => {
            replacedIframe?.remove();
          });
        },
      });

      const container = mountContainer();
      const controller = createAudioController();
      created.push(controller);
      const pending = controller.load({
        source: 'youtube',
        url: CANONICAL_URL,
        container,
        duration: 60,
      });
      await flush();
      fireReady?.();
      await pending;

      expect(replacedIframe).not.toBeNull();
      clickEmbed(replacedIframe!);
      expect(document.activeElement).toBe(replacedIframe);

      fireState?.(PLAYING);
      expect(document.activeElement).not.toBe(replacedIframe);
    });

    it('keeps focus in the iframe after Tab or Shift+Tab, even while hovered and across play/pause and pointer leave', async () => {
      for (const shiftKey of [false, true]) {
        const container = mountContainer();
        const { player } = await loadReady(container);

        // Pointer happens to be resting over the embed, then the user tabs in.
        player.iframe.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey }));
        player.iframe.focus();
        window.dispatchEvent(new Event('blur'));

        expect(document.activeElement).toBe(player.iframe);

        // Activating Play inside the embed or moving the pointer off it must
        // not steal keyboard focus away from the embed.
        player.dispatch('onStateChange', PLAYING);
        expect(document.activeElement).toBe(player.iframe);

        player.iframe.dispatchEvent(
          new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
        );
        expect(document.activeElement).toBe(player.iframe);
      }
    });

    it('still returns focus on a pointer click after Tab landed on a different page control', async () => {
      const container = mountContainer();
      const button = document.createElement('button');
      document.body.appendChild(button);
      mounted.push(button);
      const { player } = await loadReady(container);

      // User tabs onto a normal page button, then immediately clicks the video.
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
      button.focus();

      clickEmbed(player.iframe);
      player.dispatch('onStateChange', PLAYING);
      expect(document.activeElement).not.toBe(player.iframe);
    });

    it('does not take focus back when evidence is unclear (no pointer over embed, no Tab)', async () => {
      const container = mountContainer();
      const { player } = await loadReady(container);

      // Focus enters the iframe without pointer hover and without Tab.
      player.iframe.focus();
      window.dispatchEvent(new Event('blur'));
      expect(document.activeElement).toBe(player.iframe);

      player.dispatch('onStateChange', PLAYING);
      expect(document.activeElement).toBe(player.iframe);

      player.iframe.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
      );
      expect(document.activeElement).toBe(player.iframe);
    });

    it('does not steal focus when window blurs onto another app while the pointer hovers the embed', async () => {
      const container = mountContainer();
      const input = document.createElement('input');
      document.body.appendChild(input);
      mounted.push(input);
      const { player } = await loadReady(container);

      input.focus();
      player.iframe.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      window.dispatchEvent(new Event('blur'));

      player.dispatch('onStateChange', PLAYING);
      expect(document.activeElement).toBe(input);

      player.iframe.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
      );
      expect(document.activeElement).toBe(input);
    });

    it('cancels a pending focus return once focus moves back to another page control', async () => {
      const container = mountContainer();
      const input = document.createElement('input');
      document.body.appendChild(input);
      mounted.push(input);
      const { player } = await loadReady(container);

      // Pointer click arms a pending return (e.g. user clicked Settings).
      clickEmbed(player.iframe);
      expect(document.activeElement).toBe(player.iframe);

      // User clicks an input on the page before moving off the embed.
      input.focus();
      window.dispatchEvent(new Event('focus'));

      // Even if focus later returns to the iframe without a pointer click (e.g.
      // via keyboard), the old pending return is gone and must not steal focus.
      player.iframe.focus();
      player.dispatch('onStateChange', PLAYING);
      expect(document.activeElement).toBe(player.iframe);

      player.iframe.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
      );
      expect(document.activeElement).toBe(player.iframe);
    });

    it('removes all window, document, and embed focus listeners when destroyed', async () => {
      const windowAdd = vi.spyOn(window, 'addEventListener');
      const documentAdd = vi.spyOn(document, 'addEventListener');

      const container = mountContainer();
      const { controller, player } = await loadReady(container);

      const addedWindowSignals = windowAdd.mock.calls
        .map(([, , options]) =>
          typeof options === 'object' && options !== null ? options.signal : undefined,
        )
        .filter((s): s is AbortSignal => s !== undefined);
      const addedDocSignals = documentAdd.mock.calls
        .map(([, , options]) =>
          typeof options === 'object' && options !== null ? options.signal : undefined,
        )
        .filter((s): s is AbortSignal => s !== undefined);

      expect(addedWindowSignals.length).toBeGreaterThan(0);
      expect(addedDocSignals.length).toBeGreaterThan(0);
      for (const signal of [...addedWindowSignals, ...addedDocSignals]) {
        expect(signal.aborted).toBe(false);
      }

      const embedFrame = container.querySelector('.rm-youtube-frame') as HTMLElement;
      const frameFocusSpy = vi.spyOn(embedFrame, 'focus');

      // Arm a pending focus return, then destroy the session.
      clickEmbed(player.iframe);
      controller.destroy();

      for (const signal of [...addedWindowSignals, ...addedDocSignals]) {
        expect(signal.aborted).toBe(true);
      }

      // Events after teardown do nothing.
      embedFrame.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
      );
      window.dispatchEvent(new Event('blur'));
      expect(frameFocusSpy).not.toHaveBeenCalled();

      windowAdd.mockRestore();
      documentAdd.mockRestore();
    });
  });
});
