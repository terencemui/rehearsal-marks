import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAudioController } from '../audio';
import { createAutosave } from '../projects/autosave';
import { renderApp } from '../test/app-fixture';
import { mockAuth } from '../test/auth-fixture';
import { marker } from '../test/marker-fixture';
import { fakeProjectsApi } from '../test/projects-fixture';
import { serverProject } from '../test/server-project-fixture';
import { waitForPlayerSettled } from '../test/settle-player';
import { Player } from './Player';

/**
 * End-to-end checks for T118 at the surface seams: the real `AudioController`
 * and YouTube backend mounted inside `Player` and `MarkingsPage`, verifying
 * that after a pointer-driven focus of the embed's iframe, focus returns to
 * the page and shortcuts (`↓`, `Space`, `M`) act on the recording immediately,
 * while a `Tab`-driven focus stays in the iframe.
 */

const PLAYING = 1;
const PAUSED = 2;
const CUED = 5;

interface FakeEmbedOptions {
  videoId?: string;
  playerVars?: { origin?: string; disablekb?: 0 | 1 };
  events: {
    onReady?: () => void;
    onStateChange?: (payload: number | { data: number }) => void;
    onError?: (payload: number | { data: number }) => void;
  };
}

class FakeEmbedPlayer {
  private readonly options: FakeEmbedOptions;
  readonly iframe: HTMLIFrameElement;
  currentTime = 0;
  duration = 120;
  playerState = CUED;

  constructor(host: HTMLElement, options: FakeEmbedOptions) {
    this.options = options;
    this.iframe = document.createElement('iframe');
    this.iframe.className = host.className;
    // Mirror the real IFrame API replacing the host div with the iframe.
    host.replaceWith(this.iframe);
    embeds.push(this);
  }

  getCurrentTime = vi.fn(() => this.currentTime);
  getDuration = vi.fn(() => this.duration);
  getPlayerState = vi.fn(() => this.playerState);
  playVideo = vi.fn(() => {
    this.playerState = PLAYING;
    this.options.events.onStateChange?.({ data: PLAYING });
  });
  pauseVideo = vi.fn(() => {
    this.playerState = PAUSED;
    this.options.events.onStateChange?.({ data: PAUSED });
  });
  seekTo = vi.fn((time: number) => {
    this.currentTime = time;
  });
  setVolume = vi.fn();
  destroy = vi.fn(() => {
    this.iframe.remove();
  });

  fireReady(): void {
    this.options.events.onReady?.();
  }

  fireState(state: number): void {
    this.playerState = state;
    this.options.events.onStateChange?.({ data: state });
  }
}

const embeds: FakeEmbedPlayer[] = [];

beforeEach(() => {
  embeds.length = 0;
  vi.stubGlobal('YT', { Player: FakeEmbedPlayer });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Simulates a pointer moving over the embed and clicking into its iframe. */
function clickEmbed(iframe: HTMLIFrameElement): void {
  iframe.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
  iframe.focus();
  window.dispatchEvent(new Event('blur'));
}

describe('Clicking the video leaves the keyboard shortcuts working (T118)', () => {
  it('returns focus after clicking the video on the practice surface so ↓ walks to the next mark and Space pauses', async () => {
    const user = userEvent.setup();
    const record = serverProject({
      duration: 120,
      markers: [marker('m1', 10), marker('m2', 25)],
    });
    const autosave = createAutosave(record, { save: vi.fn(async (next) => next) });
    const controller = createAudioController();

    const { unmount } = render(<Player autosave={autosave} controller={controller} />);
    await waitFor(() => expect(embeds).toHaveLength(1));
    const embed = embeds[0];
    act(() => embed.fireReady());
    await waitForPlayerSettled();

    // Click the video to start playback — focus returns once PLAYING lands.
    act(() => {
      clickEmbed(embed.iframe);
      embed.fireState(PLAYING);
    });
    expect(document.activeElement).not.toBe(embed.iframe);

    // ↓ walks through the markers; Space toggles playback back to paused.
    await user.keyboard('{ArrowDown}');
    expect(embed.seekTo).toHaveBeenLastCalledWith(10, true);

    await user.keyboard('{ArrowDown}');
    expect(embed.seekTo).toHaveBeenLastCalledWith(25, true);

    await user.keyboard(' ');
    expect(embed.pauseVideo).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('returns focus after clicking the video on the Markings page so M places a mark and ↓ walks marks', async () => {
    const user = userEvent.setup();
    const record = serverProject({
      id: 'p1',
      name: 'Brahms Op. 118 No. 2',
      visibility: 'private',
      duration: 120,
      markers: [marker('m1', 30)],
    });
    const api = fakeProjectsApi();
    api.seed(record);
    const auth = mockAuth({ id: 'u1', name: 'Ava Cellist', email: 'ava@example.com' });
    const controller = createAudioController();

    const { container, unmount } = renderApp({
      initialEntry: '/projects/p1/markings',
      api,
      auth,
      controller,
    });
    await waitFor(() => expect(embeds).toHaveLength(1));
    const embed = embeds[0];
    act(() => embed.fireReady());
    await waitForPlayerSettled();

    // Click the video to play at 12.5s — focus returns to the page.
    embed.currentTime = 12.5;
    act(() => {
      clickEmbed(embed.iframe);
      embed.fireState(PLAYING);
    });
    expect(document.activeElement).not.toBe(embed.iframe);

    // Pressing M places a marker at the playhead instead of being swallowed.
    const countBefore = container.querySelectorAll('.markings-row:not(.markings-movement-header)').length;
    await user.keyboard('m');
    expect(container.querySelectorAll('.markings-row:not(.markings-movement-header)')).toHaveLength(
      countBefore + 1,
    );

    // Pressing ↓ walks to the next marker at 30s.
    await user.keyboard('{ArrowDown}');
    expect(embed.seekTo).toHaveBeenLastCalledWith(30, true);

    // A non-toggle pointer interaction (e.g. Settings) returns focus when the
    // pointer leaves, and M works again right after.
    embed.currentTime = 45;
    act(() => {
      clickEmbed(embed.iframe);
      embed.iframe.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }),
      );
    });
    expect(document.activeElement).not.toBe(embed.iframe);

    await user.keyboard('m');
    expect(container.querySelectorAll('.markings-row:not(.markings-movement-header)')).toHaveLength(
      countBefore + 2,
    );

    unmount();
  });

  it('keeps focus in the embed iframe when reached via Tab', async () => {
    const record = serverProject({
      duration: 120,
      markers: [marker('m1', 10)],
    });
    const autosave = createAutosave(record, { save: vi.fn(async (next) => next) });
    const controller = createAudioController();

    const { unmount } = render(<Player autosave={autosave} controller={controller} />);
    await waitFor(() => expect(embeds).toHaveLength(1));
    const embed = embeds[0];
    act(() => embed.fireReady());
    await waitForPlayerSettled();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab' }));
      embed.iframe.focus();
      window.dispatchEvent(new Event('blur'));
      embed.fireState(PLAYING);
    });
    expect(document.activeElement).toBe(embed.iframe);

    unmount();
  });
});
