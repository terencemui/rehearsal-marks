/**
 * The YouTube playback backend — the AudioController's second target. It owns
 * the IFrame API surface end to end: the API script lifecycle, the embedded
 * player (which stays visible, per the API's terms), playhead polling, the
 * 0–1 → 0–100 volume mapping, and the shared ruler. The IFrame API is
 * referenced nowhere outside this module; its unit tests drive a faked
 * `window.YT`, the same containment the rest of the audio layer gets.
 */

import { parseYouTubeLink } from '../domain';
import { renderRuler } from '../playback/renderRuler';
import type { LoadResult } from './controller';
import { YouTubePlaybackError } from './errors';
import './youtube.css';

/** The IFrame API's player-state numbers this backend reads. */
const PLAYER_STATE_ENDED = 0;
const PLAYER_STATE_PLAYING = 1;
const PLAYER_STATE_PAUSED = 2;
const PLAYER_STATE_BUFFERING = 3;

/** How often the playhead is read from the embed — the API clock's granularity. */
const POLL_INTERVAL_MS = 250;

/**
 * How long a seek holds its requested playhead while waiting for the embed's
 * clock to catch up. Measured embed lag runs up to ~280ms; one second covers
 * slow buffering while ensuring a later seek made in the embed's own controls
 * comes through promptly if the requested target is never reached.
 */
const SEEK_HOLD_MS = 1_000;

/**
 * Maximum behind-target tolerance (seconds) that still counts as landed.
 * Matches FRAME_EPSILON (0.05s) so releasing on a slightly-early frame never
 * drops the active row behind a mark, and stays strictly smaller than a 0.1s
 * nudge so an un-moved or prior-nudge reading cannot release the hold.
 */
const SEEK_ARRIVAL_TOLERANCE_S = 0.05;

interface SeekHold {
  /** The position requested by the latest seek. */
  target: number;
  /** The embed's raw reading just before that seek was issued. */
  before: number | null;
  /** Wall-clock ms when the hold began (for forward-playback drift budget). */
  startedAt: number;
  /** Wall-clock ms after which the embed's own clock is trusted again. */
  deadline: number;
}

/**
 * Whether an embed's reported clock reading proves the pending seek has landed.
 * Nearness alone is not enough: a 0.1s nudge starts near its target, so the
 * tolerance is capped below the jump distance and a stale pre-seek reading
 * (including forward playback from `before` during a backward seek) cannot
 * release the hold.
 */
function hasSeekLanded(
  reported: number,
  hold: SeekHold,
  playing: boolean,
  now: number,
): boolean {
  const { target, before, startedAt } = hold;
  const gap = before !== null ? Math.abs(target - before) : Infinity;
  const tol = Math.min(SEEK_ARRIVAL_TOLERANCE_S, gap * 0.4);

  if (reported < target - tol) return false;
  if (before !== null && target < before && reported >= before - tol) return false;

  const elapsedSec = Math.max(0, (now - startedAt) / 1_000);
  const aheadBudget = playing ? elapsedSec * 2 + tol : tol;
  return reported <= target + aheadBudget;
}

/**
 * How many polls a ready player gets to report its duration. The embed's
 * metadata lands shortly after ready, not at it — this budget (40 × 250ms =
 * ten seconds, the same as the script deadline) lets it arrive while a
 * duration that never does still fails the load honestly.
 */
const METADATA_POLL_LIMIT = 40;

/** How long the API script may take before the load fails honestly. */
const API_SCRIPT_TIMEOUT_MS = 10_000;

/**
 * How long a constructed player may take to fire `onReady` or `onError` before
 * the load fails honestly. Separate from the script deadline so a slow embed
 * is not failed early, while a dead iframe never hangs the page forever.
 */
const PLAYER_READY_TIMEOUT_MS = 30_000;

/**
 * How long after a Tab / Shift+Tab keydown a window blur into the embed still
 * counts as keyboard navigation. Real browsers blur the window synchronously or
 * within a frame of the keydown; half a second leaves headroom under load while
 * a non-iframe `focusin` clears the marker as soon as Tab lands elsewhere.
 */
const TAB_FOCUS_WINDOW_MS = 500;

/** The IFrame API script; injected once per page. */
const API_SCRIPT_URL = 'https://www.youtube.com/iframe_api';

/** The IFrame API's player surface — the only IFrame API reference in the app. */
interface YouTubePlayer {
  getCurrentTime(): number;
  getDuration(): number;
  getPlayerState(): number;
  playVideo(): void;
  pauseVideo(): void;
  seekTo(seconds: number, allowSeekAhead: boolean): void;
  setVolume(volume: number): void;
  destroy(): void;
}

/**
 * The event shape the modern widgetapi delivers: every embed event arrives
 * wrapped in `{target, data}` — the raw value the classic builds passed is
 * the `data` field now. Older builds still pass the value bare, so the
 * backend reads either.
 */
interface YouTubeEvent<T> {
  data: T;
}

/**
 * The payload of an embed event, unwrapped: `{data: 1}` becomes `1`, and a
 * bare value passes through — which shape arrives is the widgetapi build's
 * call, not the app's, and both have been observed.
 */
function eventData(payload: unknown): unknown {
  if (payload !== null && typeof payload === 'object' && 'data' in payload) {
    return (payload as YouTubeEvent<unknown>).data;
  }
  return payload;
}

/** The `window.YT` namespace the API script installs. */
interface YouTubeApi {
  Player: new (
    host: HTMLElement,
    options: {
      /** The video id — the embed is built with it, never cued after. */
      videoId: string;
      playerVars?: { origin?: string; disablekb?: 0 | 1 };
      events: {
        onReady?: () => void;
        onStateChange?: (event: YouTubeEvent<number>) => void;
        onError?: (event: YouTubeEvent<number>) => void;
      };
    },
  ) => YouTubePlayer;
}

declare global {
  interface Window {
    /** The IFrame API surface, set by the injected script (initially a loading stub). */
    YT?: Partial<YouTubeApi>;
    /** The API's ready callback; every waiting load chains onto it. */
    onYouTubeIframeAPIReady?: () => void;
  }
}

/** What the backend publishes through the controller's playback store. */
interface YouTubeStateChanges {
  currentTime?: number;
  playing?: boolean;
  duration?: number;
}

export interface YouTubeSourceOptions {
  /** The canonical YouTube URL — the recording identity. */
  url: string;
  /** The store's current volume (0–1), applied once the player is ready. */
  volume: number;
  /** The element the video and ruler render into. */
  container: HTMLElement;
  /**
   * The stored duration — the record's known length. A video that cannot
   * play reports nothing, so its failure state renders the timeline from
   * this instead of a bare zero tick.
   */
  duration: number;
  /** Publishes playback-state changes into the controller's store. */
  onState: (changes: YouTubeStateChanges) => void;
}

/** A live YouTube backend: the controller dispatches onto it and tears it down. */
export interface YouTubeSession {
  /** Settles with the load outcome once the player is ready, errors, or dies. */
  ready: Promise<LoadResult>;
  toggle(): void;
  seek(time: number): void;
  setVolume(volume: number): void;
  getCurrentTime(): number | null;
  destroy(): void;
}

/**
 * Whether `window.YT` is the finished IFrame API rather than `iframe_api`'s
 * initial `{ loading, loaded }` stub.
 */
function isApiReady(yt: unknown): yt is YouTubeApi {
  return (
    typeof yt === 'object' &&
    yt !== null &&
    typeof (yt as Partial<YouTubeApi>).Player === 'function'
  );
}

/**
 * Drops the partial state left behind when the API script deadline fires:
 * the `iframe_api` tag, any `www-widgetapi` tag it injected, and the
 * incomplete `window.YT` stub (whose `loading: 1` flag would otherwise stop a
 * re-injected `iframe_api` from fetching `www-widgetapi` again). A complete
 * API (one carrying `YT.Player`) is never removed.
 */
function cleanupIncompleteApi(): void {
  if (isApiReady(window.YT)) return;
  document
    .querySelectorAll(`script[src="${API_SCRIPT_URL}"], script[src*="www-widgetapi"]`)
    .forEach((tag) => tag.remove());
  try {
    delete window.YT;
  } catch {
    // A global `var YT` from `iframe_api` is non-configurable in browsers, so
    // strict-mode `delete` throws; clearing its value still makes
    // `!window['YT']` true when the script is re-injected.
  }
  if (window.YT !== undefined) {
    window.YT = undefined;
  }
}

/** Resolves with the API surface, injecting the script the first time. */
function whenApiReady(): Promise<YouTubeApi> {
  if (isApiReady(window.YT)) return Promise.resolve(window.YT);
  return new Promise((resolve) => {
    if (document.querySelector(`script[src="${API_SCRIPT_URL}"]`) === null) {
      const script = document.createElement('script');
      script.src = API_SCRIPT_URL;
      script.async = true;
      document.head.appendChild(script);
    }
    // Loads may overlap (a reload); each waiting backend keeps its own slot
    // in the callback chain instead of stealing it from the others.
    const previous = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previous?.();
      // The API assigns window.YT.Player before calling back.
      if (isApiReady(window.YT)) resolve(window.YT);
    };
  });
}

function clampToDuration(time: number, duration: number): number {
  const nonNegative = Math.max(0, time);
  return duration > 0 ? Math.min(nonNegative, duration) : nonNegative;
}

export function loadYouTubeSource({
  url,
  volume,
  container,
  duration: storedDuration,
  onState,
}: YouTubeSourceOptions): YouTubeSession {
  let settled = false;
  let disposed = false;
  /**
   * Set once the embed has reported ready and a playable duration — before
   * this, the IFrame API's player methods are not negotiated yet, so no method
   * on `player` may be called by seek, toggle, volume, or getCurrentTime.
   */
  let playerReady = false;
  /**
   * Set when the load ended in failure: a dead source must not report life,
   * and the API is known to emit state events around error teardown.
   */
  let dead = false;
  let player: YouTubePlayer | null = null;
  let pollId: number | null = null;
  /** Latest requested seek before the player becomes ready; the last one wins. */
  let pendingSeek: number | null = null;
  /** Latest requested volume (0–1), applied once the embed is ready. */
  let currentVolume = volume;
  /**
   * The requested seek currently held over the embed's lagging clock, or null
   * when the embed's own reading is trusted directly.
   */
  let seekHold: SeekHold | null = null;
  /**
   * Whether a jump's pause is still owed. seekTo starts the recording from
   * every state but PAUSED, so a jump into a screen that is not already paused
   * or playing starts playback the student only asked to jump in. The pause
   * cannot be issued where the seek is — pausing an embed that has never loaded
   * blanks it and leaves it with no frame to render — so it waits for the embed
   * to report PLAYING, the first moment there is a video to stop. Waiting for
   * less does not work: paying it on BUFFERING, to spare the student the sound
   * of the load, blanks the player the same way and leaves every later jump
   * with nothing to move (tried; see #160). It carries no time: the jump's own
   * seek puts the playhead where the student aimed, and the pause only stops
   * the recording there.
   */
  let owesPause = false;
  /** The metadata wait's poll, armed when ready reports no duration yet. */
  let durationPollId: number | null = null;
  let settle: (result: LoadResult) => void;
  const ready = new Promise<LoadResult>((resolve) => {
    settle = resolve;
  });
  let apiTimeout: number | null = null;
  let readyTimeout: number | null = null;
  /** Whether the pointer is currently over the embed frame. */
  let pointerOverEmbed = false;
  /** Timestamp of the latest Tab / Shift+Tab keydown, cleared once consumed. */
  let lastTabAt: number | null = null;
  /**
   * Whether the embed currently holds pointer-driven focus waiting to return
   * to the page once playback toggles or the pointer leaves the embed.
   */
  let pendingFocusReturn = false;
  /**
   * Last settled play/pause posture reported by the embed (`playing` vs
   * `paused`), ignoring transient `BUFFERING` states so scrubbing does not
   * look like a play/pause click.
   */
  let lastTransportState: 'playing' | 'paused' | null = null;
  /** Aborts every focus-handoff listener on teardown. */
  const focusListeners = new AbortController();

  /**
   * The duration the failure paths render from: the record's stored length.
   * A dead embed reports no duration of its own, so the timeline and the
   * marks that ride on it keep the last honest number the app has.
   */
  const knownDuration =
    typeof storedDuration === 'number' && Number.isFinite(storedDuration) && storedDuration > 0
      ? storedDuration
      : 0;

  function clearApiTimeout(): void {
    if (apiTimeout !== null) {
      window.clearTimeout(apiTimeout);
      apiTimeout = null;
    }
  }

  function clearReadyTimeout(): void {
    if (readyTimeout !== null) {
      window.clearTimeout(readyTimeout);
      readyTimeout = null;
    }
  }

  function destroyPlayer(): void {
    if (player === null) return;
    const instance = player;
    player = null;
    try {
      instance.destroy();
    } catch {
      // A dead embed's teardown may throw; the session is already done with it.
    }
  }

  function finish(result: LoadResult): void {
    if (settled) return;
    settled = true;
    clearApiTimeout();
    clearReadyTimeout();
    if (durationPollId !== null) {
      window.clearInterval(durationPollId);
      durationPollId = null;
    }
    settle(result);
  }

  // The video is the main item; the shared ruler sits below it. `embedFrame`
  // wraps `playerHost` because `YT.Player` replaces `playerHost` with the
  // iframe in real browsers — keeping a stable wrapper gives pointer tracking
  // and programmatic focus return a connected host that survives construction.
  container.replaceChildren();
  const embedFrame = document.createElement('div');
  embedFrame.className = 'rm-youtube-frame';
  embedFrame.tabIndex = -1;
  const playerHost = document.createElement('div');
  playerHost.className = 'rm-youtube-player';
  embedFrame.append(playerHost);
  const rulerHost = document.createElement('div');
  rulerHost.className = 'rm-youtube-ruler';
  container.append(embedFrame, rulerHost);

  function getEmbedIframe(): HTMLIFrameElement | null {
    return embedFrame.querySelector('iframe');
  }

  function isEmbedFocused(): boolean {
    const iframe = getEmbedIframe();
    return iframe !== null && document.activeElement === iframe;
  }

  function isPointerOverEmbed(): boolean {
    if (pointerOverEmbed) return true;
    try {
      return embedFrame.matches(':hover');
    } catch {
      return false;
    }
  }

  /**
   * Moves focus back from the cross-origin iframe to `embedFrame` without
   * scrolling or drawing a focus ring, so page-level keyboard shortcuts work
   * again on the next keypress.
   */
  function returnFocusToPage(): void {
    pendingFocusReturn = false;
    if (disposed || document.hidden || document.fullscreenElement != null) return;
    if (!isEmbedFocused()) return;
    embedFrame.focus({ preventScroll: true });
  }

  /** The shared ruler over the embed, driving seeks straight into it. */
  function renderTimeline(timelineDuration: number): void {
    renderRuler(rulerHost, timelineDuration, (time) => {
      seek(time);
      // The API reports the landed position on its own clock — the poll picks
      // it up; the requested (clamped) time is honest until then.
      return time;
    });
  }

  /** Settles a failed load, keeping any pre-failure seek clamped to knownDuration. */
  function failLoad(code: number, cause?: unknown): void {
    dead = true;
    seekHold = null;
    const preserved = pendingSeek !== null ? clampToDuration(pendingSeek, knownDuration) : 0;
    pendingSeek = null;
    renderTimeline(knownDuration);
    // The store must agree with the rendered timeline — a reader that sees a
    // full ruler and a zero duration would clamp every seek against the wrong
    // length, and any seek requested before the failure stays in place.
    onState({ duration: knownDuration, currentTime: preserved, playing: false });
    finish({ duration: knownDuration, error: new YouTubePlaybackError(code, cause) });
  }

  // A load that never settles is a silent failure — the API script not
  // arriving (offline, a blocked origin, or a blocked www-widgetapi) surfaces
  // as its own error result.
  apiTimeout = window.setTimeout(() => {
    apiTimeout = null;
    if (disposed || settled) return;
    // Drop the dead script tags and any incomplete stub so the failure card's
    // Retry starts clean instead of waiting on the same corpse or hitting
    // YT.loading === 1 on re-injection.
    cleanupIncompleteApi();
    failLoad(0);
  }, API_SCRIPT_TIMEOUT_MS);

  // The video id drives the embed. The API negotiates the player's method
  // surface with the embed, and only once a real video is behind it — a
  // player built empty has no cue or play methods to call, so every load
  // would die on the first one. The canonical URL is the domain's identity;
  // the backend derives the id it embeds. A URL the domain would reject
  // settles here, before any script or embed exists.
  let videoId: string;
  try {
    videoId = parseYouTubeLink(url).videoId;
  } catch {
    dead = true;
    renderTimeline(0);
    finish({ duration: 0, error: new YouTubePlaybackError(2) });
    return { ready, toggle, seek, setVolume, getCurrentTime, destroy };
  }

  const { signal } = focusListeners;

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      lastTabAt = Date.now();
    }
  }

  function onDocumentFocusIn(event: FocusEvent): void {
    if (event.target !== getEmbedIframe()) {
      // Tab landed on another page element, so consume the marker and drop any
      // stale pending return from an earlier embed interaction.
      lastTabAt = null;
      pendingFocusReturn = false;
    }
  }

  function onWindowFocus(): void {
    pendingFocusReturn = false;
  }

  function onPointerEnter(): void {
    pointerOverEmbed = true;
  }

  function onPointerLeave(event: MouseEvent): void {
    pointerOverEmbed = false;
    // While a button is still held (dragging the bottom progress bar or volume
    // slider past the video edge), wait for release so the drag is uninterrupted.
    if (event.buttons !== 0) return;
    if (pendingFocusReturn) {
      returnFocusToPage();
    }
  }

  function onPointerOut(event: MouseEvent): void {
    if (event.relatedTarget instanceof Node && embedFrame.contains(event.relatedTarget)) {
      return;
    }
    onPointerLeave(event);
  }

  function onPointerUp(): void {
    if (!pointerOverEmbed && pendingFocusReturn) {
      returnFocusToPage();
    }
  }

  function onWindowBlur(): void {
    if (disposed || document.hidden || document.fullscreenElement != null) return;
    if (!isEmbedFocused()) return;
    const recentTab = lastTabAt !== null && Date.now() - lastTabAt <= TAB_FOCUS_WINDOW_MS;
    if (recentTab) {
      lastTabAt = null;
      pendingFocusReturn = false;
      return;
    }
    if (!isPointerOverEmbed()) {
      // Unclear how focus entered the embed (no pointer over it, no recent
      // Tab): leave focus alone rather than guessing.
      pendingFocusReturn = false;
      return;
    }
    // Defer the return until playback toggles play/pause or the pointer leaves
    // the embed, so pointer clicks on Settings, captions, volume, or scrubber
    // drags are never interrupted.
    pendingFocusReturn = true;
  }

  embedFrame.addEventListener('pointerenter', onPointerEnter, { signal });
  embedFrame.addEventListener('mouseenter', onPointerEnter, { signal });
  embedFrame.addEventListener('pointerover', onPointerEnter, { signal });
  embedFrame.addEventListener('mouseover', onPointerEnter, { signal });
  embedFrame.addEventListener('pointerleave', onPointerLeave, { signal });
  embedFrame.addEventListener('mouseleave', onPointerLeave, { signal });
  embedFrame.addEventListener('pointerout', onPointerOut, { signal });
  embedFrame.addEventListener('mouseout', onPointerOut, { signal });
  // Capture phase so a handler stopping propagation cannot hide a Tab press.
  window.addEventListener('keydown', onKeyDown, { capture: true, signal });
  window.addEventListener('pointerup', onPointerUp, { signal });
  window.addEventListener('mouseup', onPointerUp, { signal });
  window.addEventListener('blur', onWindowBlur, { signal });
  window.addEventListener('focus', onWindowFocus, { signal });
  document.addEventListener('focusin', onDocumentFocusIn, { signal });

  function readPlayerTime(): number | null {
    if (player === null) return null;
    const time = player.getCurrentTime();
    return typeof time === 'number' && Number.isFinite(time) ? time : null;
  }

  function seek(time: number): void {
    if (disposed) return;
    if (dead) {
      // After a failed load the embed reports nothing of its own; move the
      // stored playhead clamped to the known duration so ruler clicks and
      // controller seeks agree.
      onState({ currentTime: clampToDuration(time, knownDuration) });
      return;
    }
    if (!playerReady || player === null) {
      // Remember the latest requested position (last one wins) and show it at
      // once without touching any method on an unready player.
      pendingSeek = Math.max(0, time);
      onState({ currentTime: pendingSeek });
      return;
    }
    // seekTo plays the video from every state but PAUSED, so a jump disturbs
    // nothing only where the recording is already playing, already fetching a
    // play, or already paused. Every other state — never started, cued, and
    // ended alike — starts the recording the student only asked to jump in, so
    // the pause is owed. Naming the states to spare rather than the states to
    // catch keeps a cold screen covered however the API spells it.
    const state = player.getPlayerState();
    const wouldPlay =
      state !== PLAYER_STATE_PLAYING &&
      state !== PLAYER_STATE_BUFFERING &&
      state !== PLAYER_STATE_PAUSED;
    // Only a pause settles the debt, so a second jump taken before the first
    // has landed leaves it owed: the seek below is the one the embed plays out,
    // and the stop lands where the student aimed last.
    if (wouldPlay) owesPause = true;
    const before = readPlayerTime();
    // allowSeekAhead=true: exact landings, even beyond the buffered range —
    // a marking tool prefers precision over the API's faster approximation.
    player.seekTo(time, true);
    const now = Date.now();
    const hold: SeekHold = {
      target: time,
      before,
      startedAt: now,
      deadline: now + SEEK_HOLD_MS,
    };
    const after = readPlayerTime();
    // An instant seek (already at target immediately after seekTo) needs no
    // hold; an asynchronous embed holds the requested time until it lands.
    seekHold = after !== null && hasSeekLanded(after, hold, false, now) ? null : hold;
    onState({ currentTime: time });
  }

  function toggle(): void {
    if (disposed || dead || !playerReady || player === null) return;
    // The student's own transport outranks a pause a jump still owes, whichever
    // way it goes: their play must not be cancelled by it, and their pause has
    // already done the stopping, so the debt has nothing left to pay.
    owesPause = false;
    const state = player.getPlayerState();
    if (state === PLAYER_STATE_PLAYING || state === PLAYER_STATE_BUFFERING) {
      player.pauseVideo();
    } else {
      player.playVideo();
    }
  }

  function setVolume(nextVolume: number): void {
    currentVolume = nextVolume;
    if (disposed || dead || !playerReady || player === null) return;
    // The app's 0–1 slider maps to the API's 0–100 scale (the controller
    // clamps to 0–1 before it gets here).
    player.setVolume(Math.round(nextVolume * 100));
  }

  function getCurrentTime(): number | null {
    if (disposed || dead || !playerReady || player === null) return null;
    const reported = readPlayerTime();
    if (seekHold !== null) {
      const now = Date.now();
      if (now >= seekHold.deadline) {
        seekHold = null;
      } else if (
        reported !== null &&
        hasSeekLanded(
          reported,
          seekHold,
          player.getPlayerState() === PLAYER_STATE_PLAYING,
          now,
        )
      ) {
        seekHold = null;
      } else {
        return seekHold.target;
      }
    }
    return reported;
  }

  function startPolling(): void {
    if (pollId !== null) return;
    pollId = window.setInterval(() => {
      const time = getCurrentTime();
      if (time !== null) onState({ currentTime: time });
    }, POLL_INTERVAL_MS);
  }

  /** The load's successful settlement, once the duration is known. */
  function settleReady(known: number): void {
    playerReady = true;
    const requested = pendingSeek !== null ? clampToDuration(pendingSeek, known) : null;
    pendingSeek = null;
    renderTimeline(known);
    onState({ duration: known, currentTime: requested ?? 0, playing: false });
    // The store may hold a volume from a previous session; the fresh embed
    // starts at 100 and must be brought to it, like the other backends do.
    setVolume(currentVolume);
    if (requested !== null) seek(requested);
    startPolling();
    finish({ duration: known });
  }

  function onReady(): void {
    if (disposed || settled || player === null) return;
    clearReadyTimeout();
    const known = player.getDuration();
    if (typeof known === 'number' && Number.isFinite(known) && known > 0) {
      settleReady(known);
      return;
    }
    if (durationPollId !== null) return;
    // The embed's metadata lands shortly after ready, not at it — a cued
    // video reports its duration a beat later. Poll for it, while onError
    // keeps its authority to fail the load first; a duration that never
    // arrives fails honestly instead of hanging the transport.
    let attempts = 0;
    durationPollId = window.setInterval(() => {
      if (player === null || settled) return;
      const duration = player.getDuration();
      if (typeof duration === 'number' && Number.isFinite(duration) && duration > 0) {
        settleReady(duration);
        return;
      }
      attempts += 1;
      if (attempts >= METADATA_POLL_LIMIT) {
        // A duration that never arrives is the same failure as onError: the
        // source is dead, and the ruler and the store keep the stored
        // duration so existing marks stay visible.
        failLoad(0);
      }
    }, POLL_INTERVAL_MS);
  }

  function onStateChange(payload: number | YouTubeEvent<number>): void {
    // A dead source must not report life: a late state event after a failure
    // (the API emits them around error teardown) would flip the store to
    // "playing" over an embed that is not. After a successful ready, state
    // events are the session's own clock and flow through.
    if (disposed || dead) return;
    const state = eventData(payload);
    let playPauseChanged = false;
    if (state === PLAYER_STATE_PLAYING) {
      playPauseChanged = lastTransportState !== 'playing';
      lastTransportState = 'playing';
    } else if (state === PLAYER_STATE_PAUSED) {
      playPauseChanged = lastTransportState !== 'paused';
      lastTransportState = 'paused';
    } else if (state === PLAYER_STATE_ENDED) {
      lastTransportState = 'paused';
    }
    onState({ playing: state === PLAYER_STATE_PLAYING });
    // The pause a jump owes, now that there is a video to stop. It is paid on
    // the first playing after the jump and never seeks: the jump already put
    // the playhead where the student aimed, and a seek posted from the playing
    // state this event reports would start the recording up again with the debt
    // already spent.
    if (state === PLAYER_STATE_PLAYING && owesPause && player !== null) {
      owesPause = false;
      lastTransportState = 'paused';
      player.pauseVideo();
      // The store is told at once. Waiting on the embed's own pause event
      // leaves it reporting a recording that the pause has already stopped.
      onState({ playing: false });
      return;
    }
    if (playPauseChanged && pendingFocusReturn) {
      returnFocusToPage();
    }
  }

  function onError(payload: number | YouTubeEvent<number>): void {
    if (disposed || settled || dead) return;
    const code = eventData(payload);
    // The embed is dead: no later state event may report it as playing, and
    // the ruler and the store keep the stored duration — the last honest
    // number the app has — so existing marks stay visible. A payload the
    // unwrap cannot read is still a failure — its code is just unknown, like
    // the API script that never arrived.
    failLoad(typeof code === 'number' ? code : 0);
  }

  function destroy(): void {
    disposed = true;
    pendingFocusReturn = false;
    focusListeners.abort();
    clearApiTimeout();
    clearReadyTimeout();
    if (durationPollId !== null) {
      window.clearInterval(durationPollId);
      durationPollId = null;
    }
    if (pollId !== null) {
      window.clearInterval(pollId);
      pollId = null;
    }
    destroyPlayer();
    // A destroyed load has no outcome to report — `ready` simply never
    // settles, and the disposed guards keep a late API from creating one.
  }

  void whenApiReady().then((api) => {
    if (disposed || settled) return;
    // Constructed with the video id, not cued after: the API negotiates the
    // player's method surface with the embed, and a player built empty has
    // no cue or play methods to call. Construction cues it — playback still
    // waits for the user's gesture, as browsers and the API require.
    try {
      player = new api.Player(playerHost, {
        videoId,
        // `disablekb: 1` turns off YouTube's own single-key shortcuts (such as
        // `M` for mute) while leaving the embed's buttons keyboard-operable via
        // Tab / Enter / Space.
        playerVars: { origin: window.location.origin, disablekb: 1 },
        events: { onReady, onStateChange, onError },
      });
    } catch (error) {
      failLoad(0, error);
      return;
    }
    // The script deadline is cleared only once the player has been constructed.
    clearApiTimeout();
    if (disposed || settled) return;
    // A separate deadline covers construction to readiness: a dead iframe that
    // fires neither onReady nor onError fails honestly and is torn down.
    readyTimeout = window.setTimeout(() => {
      readyTimeout = null;
      if (disposed || settled) return;
      dead = true;
      destroyPlayer();
      failLoad(0);
    }, PLAYER_READY_TIMEOUT_MS);
  });

  return {
    ready,
    toggle,
    seek,
    setVolume,
    getCurrentTime,
    destroy,
  };
}
