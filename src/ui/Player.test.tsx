import { readFileSync } from 'node:fs';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAudioController } from '../audio';
import type { LoadOptions, LoadResult } from '../audio';
import { YouTubePlaybackError } from '../audio/errors';
import { canonicalYouTubeUrl } from '../domain';
import { createAutosave, createDurationSave, createProjectSave } from '../projects/autosave';
import type { Autosave } from '../projects/autosave';
import type { ServerProject } from '../projects/types';
import { fakeProjectsApi } from '../test/projects-fixture';
import { mockController } from '../test/controller-fixture';
import { marker } from '../test/marker-fixture';
import { fireResizeObservers, getObservedTargets } from '../test/resize-observer';
import { boxRect, stubRevealGeometry } from '../test/reveal-fixture';
import { waitForPlayerSettled } from '../test/settle-player';
import { serverProject } from '../test/server-project-fixture';
import { Player } from './Player';
// jsdom computes no layout, so the layout facts are CSS text — the narrow
// viewport and console-row tests pin them by reading the stylesheet from disk
// (vitest stubs CSS imports, raw or not, to an empty string). The shared page
// rail moved to the shell stylesheet (T44), so the rail's fact is read there.
const playerCss = readFileSync('src/ui/player.css', 'utf8');
const appCss = readFileSync('src/ui/app.css', 'utf8');
// The document is where the two faces are *requested* — the one fact about
// them that is not a stylesheet fact.
const indexHtml = readFileSync('index.html', 'utf8');

/**
 * The opening brace of every rule whose selector list names `selector`, in the
 * order the stylesheet names them.
 *
 * The selector is matched whole, at the start of a line, so a pin on
 * `.player-practice-mark` reads the base rule and not the descendant rule
 * `.player-practice-now .player-practice-mark` that follows it: the two differ
 * in exactly the declarations a pin is asking about, and a substring match
 * would merge them and pass on the wrong rule's text. Whole means the name
 * stands alone on its line — what follows it is the next comma of the selector
 * list or the rule's own brace, never more selector text — which is what lets a
 * grouped rule (the fold's focus rule groups all of its stops on one block) be
 * found the same way a rule with one selector is.
 *
 * A selector that was never written throws rather than yielding the empty
 * string. A negative pin (`expect(box).not.toContain('background:')`) would
 * otherwise pass on nothing at all, and would keep passing after the fold
 * dropped the rule entirely — the failure this reader exists to catch.
 */
function ruleOpens(stylesheet: string, selector: string): number[] {
  const needle = `\n${selector}`;
  const opens: number[] = [];
  for (let at = stylesheet.indexOf(needle); at !== -1; at = stylesheet.indexOf(needle, at + 1)) {
    const after = at + needle.length;
    if (!/^(,|[ \t]*\{)/.test(stylesheet.slice(after))) continue;
    const open = stylesheet.indexOf('{', after);
    if (open === -1) throw new Error(`Unterminated rule: ${selector}`);
    opens.push(open);
  }
  if (opens.length === 0) throw new Error(`No rule for ${selector} in the stylesheet`);
  return opens;
}

/** The declaration blocks `ruleOpens` found, joined — the text a pin matches. */
function ruleText(stylesheet: string, selector: string): string {
  return ruleOpens(stylesheet, selector)
    .map((open) => {
      const close = stylesheet.indexOf('}', open);
      if (close === -1) throw new Error(`Unterminated rule: ${selector}`);
      return stylesheet.slice(open + 1, close);
    })
    .join('\n');
}

/**
 * The whole selector list of the first rule naming `selector`, in the order the
 * stylesheet names it — so a grouped rule that lost one of its stops fails a
 * pin, rather than passing on the stops that are left.
 */
function ruleSelectors(stylesheet: string, selector: string): string[] {
  const open = ruleOpens(stylesheet, selector)[0];
  const before = stylesheet.slice(0, open);
  const start = Math.max(before.lastIndexOf('}'), before.lastIndexOf('{')) + 1;
  return before
    .slice(start)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
}

/**
 * The autosave every player test runs on. Save is a spy: persistence is the
 * ProjectPage's wire (createProjectSave), tested at the autosave seam and in
 * the duration tests below — the player itself just mutates and flushes.
 */
function testAutosave(record: ServerProject): { autosave: Autosave; save: ReturnType<typeof vi.fn> } {
  const save = vi.fn(async (record: ServerProject) => record);
  const autosave = createAutosave(record, { save });
  return { autosave, save };
}

/**
 * Renders a loaded player whose load result matches the record's duration —
 * the same render the marking tests use, surfaced with the autosave handle
 * for the tests that only need the controller and the view.
 */
async function renderLoadedPlayer(record = serverProject(), seconds = RECORD_SECONDS) {
  const { autosave, ...rest } = await renderSettledPlayer(record, seconds);
  return { ...rest, autosave };
}

describe('Player', () => {
  it('loads the canonical URL through the controller and shows the project name', async () => {
    const controller = mockController({
      load: vi.fn(async () => ({ duration: 123.456 })),
    });
    const record = serverProject();
    const { autosave } = testAutosave(record);

    render(<Player autosave={autosave} controller={controller} />);

    expect(screen.getByRole('heading', { name: 'Brahms Op. 118 No. 2' })).toBeInTheDocument();

    expect(controller.load).toHaveBeenCalledTimes(1);
    const options = youtubeLoad(vi.mocked(controller.load).mock.calls[0][0]);
    expect(options.url).toBe(canonicalYouTubeUrl(record.videoId));
    expect(options.container).toBeInstanceOf(HTMLDivElement);
    expect(document.body.contains(options.container)).toBe(true);
    // Settle the async load inside act before the test ends.
    await waitForPlayerSettled();
  });

  it('carries no navigation of its own — the shell’s navbar is the only chrome (T45)', async () => {
    const record = serverProject();
    const { autosave } = testAutosave(record);

    render(<Player autosave={autosave} controller={mockController()} />);

    // The in-player Projects control and its nav bar are retired (T45):
    // navigation is the shell's — the persistent navbar frames the player, so
    // the player renders none of its own.
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Projects' })).not.toBeInTheDocument();

    // The title band is still the player's — the record's name over the split.
    expect(screen.getByRole('heading', { name: 'Brahms Op. 118 No. 2' })).toBeInTheDocument();
    // Settle the async load inside act before the test ends.
    await waitForPlayerSettled();
  });

  it('persists the media duration learned from the load — correcting a bare project\'s placeholder on its own', async () => {
    // A bare project's 0 is corrected by a standalone duration-only write
    // without dirtying the autosave (T122).
    const api = fakeProjectsApi();
    const record = serverProject({ duration: 0 });
    const autosave = createAutosave(record, {
      save: createProjectSave(api, record),
      correctDuration: createDurationSave(api, record.id),
    });
    const controller = mockController({ load: vi.fn(async () => ({ duration: 42 })) });

    const { unmount } = render(<Player autosave={autosave} controller={controller} />);
    await waitForPlayerSettled();
    expect(autosave.get().duration).toBe(42);
    expect(autosave.status()).toBe('idle');
    await waitFor(() => expect(api.saveProject).toHaveBeenCalledWith(record.id, { duration: 42 }));
    unmount();

    expect(api.saveProject).toHaveBeenCalledTimes(1);
    expect(controller.destroy).toHaveBeenCalled();
  });

  it('shows the failure card when loading rejects', async () => {
    const controller = mockController({
      load: vi.fn(async () => {
        throw new Error('media element failed');
      }),
    });
    const record = serverProject();
    const { autosave } = testAutosave(record);

    render(<Player autosave={autosave} controller={controller} />);

    const card = await screen.findByRole('alert');
    expect(card).toHaveTextContent(/couldn’t be played/i);
    // There is no transport left to disable, and no precision note to lie
    // beside the card.
    expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Playing from YouTube/)).not.toBeInTheDocument();
  });

  it('does not mutate over sub-millisecond duration noise — nothing to save', async () => {
    const record = serverProject();
    const { autosave, save } = testAutosave(record);
    const controller = mockController({ load: vi.fn(async () => ({ duration: 123.4560004 })) });

    const { unmount } = render(<Player autosave={autosave} controller={controller} />);
    await waitForPlayerSettled();
    await new Promise((resolve) => setTimeout(resolve, 600));

    // The noise is below the stamp's epsilon, so no mutation ever fires — and
    // a flush has nothing to write.
    expect(autosave.get().duration).toBe(123.456);
    unmount();
    await waitFor(() => expect(save).not.toHaveBeenCalled());
  });
});

describe('Player — read-only (T50)', () => {
  it('plays a public project without writing anything — no duration stamp, no unmount flush', async () => {
    const record = serverProject({ duration: 0 });
    const { autosave, save } = testAutosave(record);
    const controller = mockController({ load: vi.fn(async () => ({ duration: 42 })) });

    const { unmount } = render(<Player autosave={autosave} controller={controller} readOnly />);
    await waitForPlayerSettled();

    // The read-only player renders and settles, but the duration the load
    // measured is never stamped into the record — nothing about a stranger's
    // project may be written by a viewer.
    expect(autosave.get().duration).toBe(0);

    // Unmount flushes the session's write in the editing player; a read-only
    // session has no write, so the save callback never fires.
    unmount();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(save).not.toHaveBeenCalled();
    expect(controller.destroy).toHaveBeenCalled();
  });
});

describe('Player — playback-only (T39)', () => {
  it('renders no posture toggle, transport, Add marker, inspector, or undo', async () => {
    const { container } = await renderLoadedPlayer();

    expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Playback' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Label' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add marker' })).not.toBeInTheDocument();
    expect(screen.queryByRole('slider', { name: 'Volume' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: /Marker [A-Z]/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    // Matched loosely on purpose: the control's name carries the marker's own
    // label (`Delete marker A`), so an exact `Delete marker` matches nothing
    // however the panel changes — which is no guard at all (T66).
    expect(screen.queryByRole('button', { name: /Delete marker/ })).not.toBeInTheDocument();
    // And no correction step on any row (T71): the decks belong to the surface
    // that may change a marker, and this one may not. Matched on the shape every
    // step reads as — `−0.5s`, `+1s` — so a deck arriving under a new name is
    // still caught.
    expect(screen.queryByRole('button', { name: /^[−+][0-9.]+s$/ })).not.toBeInTheDocument();
    // The marker rows themselves survive — they are the navigable map of the marks.
    expect(markerRows(container)).toHaveLength(2);
  });

  it('renders no save-status line and no explanatory note', async () => {
    await renderLoadedPlayer();

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText(/Playing from YouTube/)).not.toBeInTheDocument();
  });

  it('moves the strip’s playhead with playback time', async () => {
    // The strip is the stave now (T79), so what grows with the playhead is the
    // pencil rule rather than a fill — the same fact, drawn the direction's way.
    const { controller, container } = await renderLoadedPlayer();
    const playhead = container.querySelector('.player-stave-playhead') as HTMLElement;
    expect(playhead).not.toBeNull();
    expect(playhead.style.left).toBe('0%');

    act(() => controller.emitPlayback({ currentTime: 5, duration: 10 }));
    expect(playhead.style.left).toBe('50%');

    act(() => controller.emitPlayback({ currentTime: 15 }));
    expect(playhead.style.left).toBe('100%');
  });

  it('toggles with Space, except while a button has focus', async () => {
    const user = userEvent.setup();
    const controller = mockController({
      load: vi.fn(async () => ({ duration: 0, error: new YouTubePlaybackError(150) })),
    });
    const record = serverProject();
    const { autosave } = testAutosave(record);
    const { unmount } = render(<Player autosave={autosave} controller={controller} />);
    await screen.findByRole('alert');

    // With focus on the body, Space is the player's play/pause.
    await user.keyboard(' ');
    expect(controller.togglePlay).toHaveBeenCalledTimes(1);

    // A focused button owns Space through native activation — the window
    // handler must not double-toggle playback on top. The failure card's Retry
    // is the player's only focus stop (the card's URL link precedes it).
    await user.tab();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus();
    await user.keyboard(' ');
    expect(controller.togglePlay).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('gives up focus after clicking a movement header so Space toggles playback (T132)', async () => {
    const user = userEvent.setup();
    const controller = mockController({ load: vi.fn(async () => ({ duration: 180 })) });
    const record = serverProject({
      duration: 180,
      markers: [marker('m1', 10), marker('m2', 80)],
      movements: [{ id: 'mv1', name: 'I. Allegro', start: 5 }],
    });
    const { autosave } = testAutosave(record);
    const { unmount } = render(<Player autosave={autosave} controller={controller} />);
    await waitForPlayerSettled();

    const headerButton = screen.getByRole('button', { name: /I\. Allegro/ });
    await user.click(headerButton);
    expect(controller.seek).toHaveBeenCalledTimes(1);
    expect(headerButton).not.toHaveFocus();

    await user.keyboard(' ');
    expect(controller.togglePlay).toHaveBeenCalledTimes(1);
    expect(controller.seek).toHaveBeenCalledTimes(1);

    unmount();
  });
});

describe('Player — the practice console (T36)', () => {
  const readout = () => screen.getByRole('region', { name: 'Practice readout' });

  it('reads Start with the 00:00 timestamp before the first mark', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 4 }));

    const region = readout();
    expect(within(region).getByText('Start')).toBeInTheDocument();
    expect(within(region).getByText('00:00')).toBeInTheDocument();
    expect(within(region).getByText('A')).toBeInTheDocument();
    expect(within(region).getByText('00:10')).toBeInTheDocument();
  });

  it('shows the passed marker with letter and first alias, and the next marker', async () => {
    const { controller } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10, ['Recap']), marker('m2', 20)] }),
    );
    act(() => controller.emitPlayback({ currentTime: 15 }));

    const region = readout();
    // The slot reads `A — Recap`: the mark in its own element, so the box the
    // direction rules around it (player.css) takes the whole mark, with the
    // alias running beside it outside the rule.
    const passed = region.querySelector('.player-practice-now');
    expect(passed?.textContent).toBe('A — Recap');
    expect(passed?.querySelector('.player-practice-mark')?.textContent).toBe('A');
    expect(within(region).getByText('B')).toBeInTheDocument();
  });

  it('renders a bare label when the passed marker has no alias', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 25 }));

    const region = readout();
    expect(within(region).getByText('B')).toBeInTheDocument();
    expect(within(region).queryByText(/—/)).not.toBeInTheDocument();
  });

  it('reads End with the recording duration after the last mark', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 35, duration: 40 }));

    const region = readout();
    expect(within(region).getByText('End')).toBeInTheDocument();
    expect(within(region).getByText('00:40')).toBeInTheDocument();
  });

  it('drives the progress bar from the live playhead', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    const bar = within(readout()).getByRole('slider', { name: /Progress to/ });
    expect(bar).toHaveAttribute('aria-valuenow', '0.5');
    expect(bar.querySelector('.player-practice-bar-fill')).toHaveStyle({ width: '50%' });
  });

  it('seeks within the anchor span when the bar is clicked', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    // Between A (10s) and B (20s): a click at a quarter of the bar's width
    // lands a quarter of the way through that span.
    const bar = within(readout()).getByRole('slider', { name: /Progress to/ }) as HTMLElement;
    Object.defineProperty(bar, 'getBoundingClientRect', {
      value: () => boxRect({ width: 200 }),
    });
    fireEvent.click(bar, { clientX: 50 });

    expect(controller.seek).toHaveBeenLastCalledWith(12.5);
  });

  it('seeks within the run-up to the first mark when the bar is clicked', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 4 }));

    // Start (0s) to A (10s): a click halfway across the bar lands at 5s.
    const bar = within(readout()).getByRole('slider', { name: /Progress to/ }) as HTMLElement;
    Object.defineProperty(bar, 'getBoundingClientRect', {
      value: () => boxRect({ width: 200 }),
    });
    fireEvent.click(bar, { clientX: 100 });

    expect(controller.seek).toHaveBeenLastCalledWith(5);
  });

  it('seeks within the run from the last mark to the end when the bar is clicked', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 25 }));

    // B (20s) to End (the recording's duration): a click halfway across the
    // bar lands halfway through that closing span.
    const bar = within(readout()).getByRole('slider', { name: /Progress to/ }) as HTMLElement;
    Object.defineProperty(bar, 'getBoundingClientRect', {
      value: () => boxRect({ width: 200 }),
    });
    fireEvent.click(bar, { clientX: 100 });

    expect(controller.seek).toHaveBeenLastCalledWith(20 + (RECORD_SECONDS - 20) / 2);
  });

  it('keeps both timestamps under the bar, at its two ends', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    const region = readout();
    const times = region.querySelector('.player-practice-times');
    expect(times).not.toBeNull();
    expect(within(times as HTMLElement).getByText('00:10')).toBeInTheDocument();
    expect(within(times as HTMLElement).getByText('00:20')).toBeInTheDocument();
    expect(region.querySelector('.player-practice-bar')).not.toBeNull();
  });

  it('orders the head so the passed marker leads the next — the layout basis', async () => {
    // jsdom computes no flex, so this pins the source order the metro head's
    // left/right arrangement rests on — the nearest observable proxy for
    // "passed marker left, next marker right". The CSS realizes the layout.
    const { controller } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10, ['Recap']), marker('m2', 20)] }),
    );
    act(() => controller.emitPlayback({ currentTime: 15 }));

    const head = readout().querySelector('.player-practice-head');
    expect(
      Array.from((head as HTMLElement).children).map((element) => element.textContent),
    ).toEqual(['A — Recap', 'B']);
  });

  it('leaves the next slot bare where the derived label names the marks', async () => {
    // The alias belongs to the mark the playhead has *reached*; the slot for
    // the one it is heading for has always read the bare label, and T72 does
    // not change that — a naming setting decides what a mark is called, not
    // how much of the name each slot of the head shows.
    const { controller } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10, ['Recap']), marker('m2', 20, ['Chorus'])] }),
    );
    act(() => controller.emitPlayback({ currentTime: 15 }));

    const head = readout().querySelector('.player-practice-head');
    expect(
      Array.from((head as HTMLElement).children).map((element) => element.textContent),
    ).toEqual(['A — Recap', 'B']);
  });

  it('spreads the head as a flex row, the now shrinkable and the next flush right', () => {
    // jsdom computes no flex, so pin the CSS rules that realize the row: the
    // head spreads its two values baseline-aligned, the now column shrinking
    // so a long alias wraps rather than shoving the next marker off the edge.
    expect(playerCss).toMatch(
      /\.player-practice-head\s*\{[^}]*display:\s*flex;[^}]*justify-content:\s*space-between;/,
    );
    expect(playerCss).toMatch(/\.player-practice-now\s*\{[^}]*min-width:\s*0;/);
    expect(playerCss).toMatch(/\.player-practice-next\s*\{[^}]*overflow-wrap:\s*anywhere;/);
  });

  it('shows the anchor times in whole seconds, never milliseconds', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    const region = readout();
    expect(within(region).queryByText(/\.\d{3}/)).not.toBeInTheDocument();
  });
});

describe('Player — the readout wears the direction (T73)', () => {
  // The readout is the smallest complete surface the practice player alone
  // renders, so the direction is established on it: the tokens here are the
  // ones every later surface of the fold consumes, and the boxed mark
  // established here is the mark they all draw.
  //
  // jsdom computes no layout, so the box the direction rules around a mark is
  // a stylesheet fact and is pinned as source text — the convention the
  // console and split tests above already use. Which mark the box is drawn on
  // is a DOM fact, though, and is asserted directly: the mark is its own
  // element, so what it holds can be read.

  it('declares the direction’s tokens once, and consumes them by name', () => {
    // The palette and the two type roles, each declared exactly once: a token
    // spelled twice is a token that can drift, and the fold's rule is that no
    // surface in scope repeats a hex value.
    const declared = [
      '--paper: #fcfcfa;',
      '--ink: #14161a;',
      '--ink-2: #5a6068;',
      '--rule: #d8dce1;',
      '--wash: #ecedef;',
      '--pencil: #1f4fa8;',
      '--editorial: #8c2f2f;',
    ];
    for (const declaration of declared) {
      expect(appCss.split(declaration)).toHaveLength(2);
    }

    // The direction's two type roles, each with the fallback stack that
    // catches a face which never arrives.
    expect(appCss).toContain("--serif: 'Source Serif 4', Georgia, 'Times New Roman', serif;");
    expect(appCss).toContain("--sans: 'Public Sans', system-ui, -apple-system, sans-serif;");
  });

  it('requests both faces in the document, with swap and both hosts preconnected', () => {
    // A criterion of its own: the faces are *loaded*, not merely named in a font
    // stack — so the document has to ask for them. Whether the request arrives
    // is the network's business and is deliberately not asserted; the fallback
    // stack beside each face is the guarantee that nothing moves if it does not,
    // and no geometry is derived from a face, so nothing can. What is asserted
    // is that the request exists at all: delete the link and the app ships on
    // fallbacks with every other test still green.
    const fonts = indexHtml.match(
      /<link[^>]+href="(https:\/\/fonts\.googleapis\.com\/css2\?[^"]+)"/,
    )?.[1];
    expect(fonts).toBeDefined();
    const request = new URL(fonts!);
    const families = request.searchParams.getAll('family').join(' & ');
    expect(families).toContain('Public Sans');
    expect(families).toContain('Source Serif 4');
    // Swap, so an unarrived face never holds its text invisible while it loads.
    expect(request.searchParams.get('display')).toBe('swap');
    // Both hosts are preconnected — the stylesheet's, then the second origin
    // the face files themselves come from.
    expect(indexHtml).toContain('<link rel="preconnect" href="https://fonts.googleapis.com" />');
    expect(indexHtml).toContain('<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />');
  });

  it('boxes the passed mark, filled, with the mark knocked out', () => {
    // The direction's signature, and the only place it spends boldness: the
    // mark the playhead has passed sits in a box ruled in the pencil and
    // filled with it, the mark showing in the sheet's paper.
    const box = ruleText(playerCss, '.player-practice-now .player-practice-mark');
    expect(box).toContain('border: 2px solid var(--pencil);');
    expect(box).toContain('background: var(--pencil);');
    expect(box).toContain('color: var(--paper);');
  });

  it('boxes the mark still ahead as a hollow box in ink', () => {
    // The two states are told apart without reading, which is the difference
    // a score draws: passed filled, ahead hollow. The box is drawn on the mark
    // element alone — the alias runs beside it, outside the rule, because a
    // score boxes the mark, not the name.
    const box = ruleText(playerCss, '.player-practice-mark');
    expect(box).toContain('border: 1.5px solid var(--ink);');
    expect(box).not.toContain('background:');
  });

  it('leaves Start and End unboxed — they name boundaries, not marks', async () => {
    // A boundary takes no box, and no box can be drawn for one: the component
    // emits no mark element in a placeholder slot, so there is nothing for the
    // box rule to match. That is a DOM fact and is read as one — a pin on an
    // absent modifier rule would pass on nothing at all.
    const { controller } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10, ['Recap']), marker('m2', 20)] }),
    );

    // Before the first mark: the passed slot reads Start, and the one ahead is
    // a real mark, so exactly one box is drawn.
    act(() => controller.emitPlayback({ currentTime: 4 }));
    const readout = () => screen.getByRole('region', { name: 'Practice readout' });
    const now = readout().querySelector('.player-practice-now');
    expect(now?.textContent).toBe('Start');
    expect(now?.querySelector('.player-practice-mark')).toBeNull();
    expect(readout().querySelectorAll('.player-practice-mark')).toHaveLength(1);
    expect(now?.className).toContain('practice-placeholder');

    // After the last mark: the passed slot is a real mark and the next slot
    // reads End, so again exactly one box is drawn — now the filled one.
    act(() => controller.emitPlayback({ currentTime: 25, duration: 40 }));
    const next = readout().querySelector('.player-practice-next');
    expect(next?.textContent).toBe('End');
    expect(next?.querySelector('.player-practice-mark')).toBeNull();
    expect(readout().querySelector('.player-practice-now .player-practice-mark')).not.toBeNull();

    // Start is named in the display type's own rule, so it has to be taken out
    // of that weight by a rule of its own — this one is load-bearing. End needs
    // none: the next slot's base rule is already the body weight in the
    // secondary ink, which is what a boundary reads in.
    const start = ruleText(playerCss, '.player-practice-now.practice-placeholder');
    expect(start).toContain('font-weight: 400;');
    expect(start).toContain('color: var(--ink-2);');
    expect(() => ruleText(playerCss, '.player-practice-next.practice-placeholder')).toThrow();
    expect(ruleText(playerCss, '.player-practice-next')).toContain('font: 400 24px/1.6 var(--serif);');
  });

  it('boxes a mark of more than one character whole', async () => {
    // A movement past 26 marks letters Z, AA, AB (bijective base-26) and a
    // numbered score counts 1, 2, … 12, so a mark is not one character. The
    // box takes the whole mark: it is drawn on the mark's own element, not on
    // a `::first-letter`, which reaches only the first character and would
    // draw `A` boxed with the last `A` beside it — a different mark.
    //
    // 27 markers carry the labels of a movement past Z: the 27th is `AA`.
    const markers = Array.from({ length: 27 }, (_, index) =>
      marker(`m${index}`, 10 + index * 10),
    );
    const { controller } = await renderLoadedPlayer(serverProject({ markers, duration: 400 }));
    const region = screen.getByRole('region', { name: 'Practice readout' });
    const boxed = (slot: string) => region.querySelector(`${slot} .player-practice-mark`)?.textContent;

    act(() => controller.emitPlayback({ currentTime: 15 }));
    expect(boxed('.player-practice-now')).toBe('A');

    // Just past the 26th mark: the one ahead is the 27th, and its label is two
    // characters, so the hollow box is the one being tested here.
    act(() => controller.emitPlayback({ currentTime: 265 }));
    expect(boxed('.player-practice-next')).toBe('AA');

    // Past it, the whole two-character mark sits in the filled box.
    act(() => controller.emitPlayback({ currentTime: 275 }));
    expect(boxed('.player-practice-now')).toBe('AA');
  });

  it('sets the readout in the two type roles of the direction', () => {
    // Content is the document's: the headline, the next mark and the anchor
    // times all read in the engraving serif, and the headline is display
    // size — the readout is legible from a stand at arm's length.
    expect(ruleText(playerCss, '.player-practice-now')).toContain('font: 600 48px/1.45 var(--serif);');
    expect(ruleText(playerCss, '.player-practice-next')).toContain('font: 400 24px/1.6 var(--serif);');
    expect(ruleText(playerCss, '.player-practice-times')).toContain('font-family: var(--serif);');
  });

  it('squares the readout’s bar and draws the passed run in pencil', () => {
    // No rounded corner, tinted band or teal accent survives on the readout:
    // the track is squared and ruled in the sheet's own rule colour, and what
    // the playhead has passed is pencilled rather than tealed.
    const track = ruleText(playerCss, '.player-practice-bar');
    expect(track).toContain('border-radius: 0;');
    expect(track).toContain('background: var(--wash);');
    expect(ruleText(playerCss, '.player-practice-bar-fill')).toContain('background: var(--pencil);');
    // The readout's own rules carry no literal colour at all — every ink and
    // rule on it is a token.
    const readoutRules = playerCss.slice(
      playerCss.indexOf('.player-practice-readout {'),
      playerCss.indexOf('.player-timeline-bar {'),
    );
    expect(readoutRules).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it('refuses to read a rule whose selector was never written', () => {
    // The reader above is only as good as this: a pin on a rule the fold
    // dropped must fail loudly rather than read as empty text a negative pin
    // would pass on, and the reader must not settle for a rule that merely
    // contains the selector.
    expect(() => ruleText(playerCss, '.player-practice-not-a-rule')).toThrow(
      'No rule for .player-practice-not-a-rule',
    );
    expect(() => ruleText(playerCss, 'player-practice-mark')).toThrow();
    expect(ruleText(playerCss, '.player-practice-bar')).not.toBe('');
  });
});

describe('Player — the markers panel wears the direction (T78)', () => {
  // The panel is one component on every surface that hosts a recording: the
  // practice player, the public view, and the markings page's authoring
  // column (T55). T78 drew the frame and the boxed mark for the practice
  // player alone, keyed on a scoping hook (`.practice-surface`) the fold
  // carried on `RecordingSurface`'s root; T95 retires that hook, since the
  // panel's frame, its scrollbar, its heading and its movement bands turned
  // out to belong to every surface, not just the practice one. What is left
  // keyed to nothing but its own selector (`.player-markings-open`,
  // `.player-marker-row`, `.player-marker-mark`) is the markup that can only
  // ever be the browsing panel's — the markings page renders none of it.
  //
  // jsdom computes no layout, so what a rule *draws* is a stylesheet fact and
  // is pinned as source text — the convention the tests above already use.
  // Which element the rules are drawn on is a DOM fact, and is asserted
  // directly.

  it('frames the panel in the sheet’s own rule colour, squared', () => {
    // The panel is a boxed window rather than an open run of rows: the heading
    // and the door are the window's title, so they render inside the frame the
    // title names. The frame is a hairline in the rule colour — one rule among
    // the hairlines it encloses — and it has no rounded corner, because the
    // direction has none anywhere.
    const frame = ruleText(playerCss, '.player-markers');
    expect(frame).toContain('border: 1px solid var(--rule);');
    expect(frame).not.toContain('border-radius');
  });

  it('puts the panel’s heading inside the frame — the panel’s own head, not the list’s', async () => {
    const { container } = await renderLoadedPlayer();
    const panel = container.querySelector('.player-markers');
    expect(panel).not.toBeNull();
    // The head is the panel's child: the frame is drawn around the title, not
    // around the list with the title left outside it.
    const head = panel!.querySelector('.player-markers-head');
    expect(head?.parentElement).toBe(panel);
    expect(head!.querySelector('.player-markers-heading')?.textContent).toBe('Markers');
  });

  it('keeps the list’s own inset, cap and scroll, and closes a practice list’s rows up', () => {
    // The frame is the panel's, so the list is not restyled to make room for
    // it: its inset, its cap and its scrolling are today's.
    const list = ruleText(playerCss, '.player-marker-list');
    expect(list).toContain('padding: 0 4px 0 0;');
    expect(list).toContain('max-height: 320px;');
    expect(list).toContain('overflow-y: auto;');
    // A list of browsing rows gives up the daylight between them — the
    // hairlines under each row do the separating instead (above). The
    // markings page's own row carries no such hairline yet (T96/T97's to
    // draw), so the gap stays put there: this `:has()` is the one place left
    // that still has to tell the two surfaces apart, now that the hook is
    // gone, because the two rows genuinely differ in what they can give up.
    expect(list).toContain('gap: 2px;');
    expect(ruleText(playerCss, '.player-marker-list:has(.player-marker-row)')).toContain(
      'gap: 0;',
    );
    expect(ruleText(playerCss, '.player-marker-movement')).toContain('position: sticky;');
  });

  it('boxes a row’s mark, and leaves the alias outside the box', async () => {
    const { container } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10, ['Recap']), marker('m2', 20)] }),
    );

    const rows = markerRows(container);
    // The reading is the one it was — the mark, the em dash, the alias — so a
    // pin on the row's text still reads the row.
    const title = rows[0].querySelector('.player-marker-title')!;
    expect(title.textContent).toBe('A — Recap');
    // The box is drawn on the mark alone: the mark is its own element and the
    // alias runs after it, outside the rule, which is what a score does.
    expect(title.querySelector('.player-marker-mark')?.textContent).toBe('A');
    expect(title.querySelectorAll('.player-marker-mark')).toHaveLength(1);
    // A mark without an alias is a bare box.
    expect(rows[1].querySelector('.player-marker-title')!.textContent).toBe('B');
    expect(rows[1].querySelector('.player-marker-mark')?.textContent).toBe('B');

    const box = ruleText(playerCss, '.player-marker-list .player-marker-mark');
    expect(box).toContain('display: inline-block;');
    expect(box).toContain('border: 1.25px solid var(--ink);');
    expect(box).toContain('font-weight: 600;');
    // Ahead, the box is hollow: the two states are told apart without reading.
    expect(box).not.toContain('background:');
  });

  it('fills the box of the mark the playhead has gone by, and brings the row to full ink', async () => {
    const { container, controller } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10, ['Recap']), marker('m2', 20)] }),
    );
    const rows = markerRows(container);

    act(() => controller.emitPlayback({ currentTime: 15 }));
    expect(rows[0].closest('li')).toHaveClass('passed');
    expect(rows[1].closest('li')).not.toHaveClass('passed');

    // The row: no tinted band and no pill — the ink comes up, and that is the
    // whole of the passed state.
    const passed = ruleText(playerCss, '.player-marker-list li.passed .player-marker-row');
    expect(passed).toContain('color: var(--ink);');
    expect(passed).not.toContain('background');

    // The box: the pencil has gone over it, so it is filled with the pencil and
    // the mark shows in the sheet's paper. It is the same object the practice
    // readout draws at display size — the panel's active row and the strip's
    // passed mark reading as one thing.
    const filled = ruleText(playerCss, '.player-marker-list li.passed .player-marker-mark');
    expect(filled).toContain('border-color: var(--pencil);');
    expect(filled).toContain('background: var(--pencil);');
    expect(filled).toContain('color: var(--paper);');
  });

  it('rules the rows with a hairline, squares them, and gives the last one up', () => {
    // The rule between two rows is the structure, so the row is not a pill: it
    // is square, it carries a hairline under it, and hovering brings the ink up
    // to the pencil rather than filling anything.
    const row = ruleText(playerCss, '.player-marker-list .player-marker-row');
    expect(row).toContain('border-bottom: 1px solid var(--rule);');
    expect(row).toContain('border-radius: 0;');
    expect(row).toContain('font: 400 15px/24px var(--serif);');
    expect(row).toContain('color: var(--ink-2);');
    const hover = ruleText(playerCss, '.player-marker-list .player-marker-row:hover');
    expect(hover).toContain('color: var(--pencil);');
    expect(hover).not.toContain('background');

    // The frame's bottom rule closes the list, so the last row's own rule would
    // land on it and read as one heavier line. The list keeps today's inset —
    // which has no bottom padding to hold them apart — so the last row is what
    // gives its rule up.
    expect(
      ruleText(playerCss, '.player-marker-list > li:last-child .player-marker-row'),
    ).toContain('border-bottom: 0;');
  });

  it('boxes a mark of more than one character whole', async () => {
    // A movement past 26 marks letters Z, AA, AB (bijective base-26) and a
    // numbered score counts 1, 2, … 12, so a mark is not one character. The box
    // takes the whole mark: it is drawn on the mark's own element, not on a
    // `::first-letter`, which reaches only the first character and would box
    // the `A` of `AA` with the last `A` standing beside it — a different mark.
    const markers = Array.from({ length: 27 }, (_, index) => marker(`m${index}`, 10 + index * 10));
    const { container } = await renderLoadedPlayer(serverProject({ markers, duration: 400 }));

    const rows = markerRows(container);
    expect(rows).toHaveLength(27);
    expect(rows[0].querySelector('.player-marker-mark')?.textContent).toBe('A');
    expect(rows[26].querySelector('.player-marker-mark')?.textContent).toBe('AA');

    // No rule in the stylesheet boxes a mark by its first letter. The comments
    // are stripped first: the panel's own rules say in prose why they do not.
    expect(playerCss.replace(/\/\*[\s\S]*?\*\//g, '')).not.toContain('::first-letter');
  });

  it('squares the panel’s scrollbar and draws it in the rule colour', () => {
    // A capped list whose rows simply stop is indistinguishable from a list
    // that has ended — the last visible row and the last row are the same thing
    // to the eye — so the bar is drawn rather than left to the platform.
    // Styling its parts is what replaces an overlay scrollbar (invisible until
    // it is scrolled, which is the moment the reader has stopped asking) with a
    // classic one. Squared, and in the sheet's own rule colour, so the bar
    // reads as one of the hairlines it runs beside.
    expect(ruleText(playerCss, '.player-marker-list::-webkit-scrollbar')).toContain(
      'width: 10px;',
    );
    expect(ruleText(playerCss, '.player-marker-list::-webkit-scrollbar-track')).toContain(
      'background: transparent;',
    );
    const thumb = ruleText(playerCss, '.player-marker-list::-webkit-scrollbar-thumb');
    expect(thumb).toContain('background: var(--rule);');
    expect(thumb).toContain('border-radius: 0;');
    // The paint is kept off the transparent border that reserves its inset, and
    // the `background-clip` comes after the shorthand that would reset it.
    expect(thumb).toContain('background-clip: content-box;');

    // A browser without the webkit pseudo-element gets the standard pair
    // instead — and only there: where a browser has both, the standard
    // properties win and hand back the overlay bar these rules exist to
    // replace. Guarded on the selector, not on the properties.
    const guarded = playerCss.match(
      /@supports not selector\(::-webkit-scrollbar\) \{[\s\S]*?\n\}/,
    )?.[0];
    expect(guarded).toBeDefined();
    expect(guarded).toContain('scrollbar-width: thin;');
    expect(guarded).toContain('scrollbar-color: var(--rule) transparent;');
  });

  it('keeps the movement band inside the list, padding and all', () => {
    // Found by rendering the panel: the list was showing a *horizontal*
    // scrollbar. The orphan divider over the marks before the first movement is
    // a `div`, and the app sets no global `box-sizing`, so the band's own rule
    // — `width: 100%` and 10px of side padding — put its padding outside its
    // width and made it 20px wider than the list it is in. The shipped band's
    // other variant is a `button`, which the UA stylesheet already makes
    // `border-box`, so the two disagreed. A list with `overflow-y: auto` has
    // `overflow-x: auto` computed alongside it, so those 20px came back as a
    // second scrollbar under the rows, in plain sight inside the frame.
    const band = ruleText(playerCss, '.player-marker-movement .player-movement-header');
    expect(band).toContain('box-sizing: border-box;');
    // The band is meant to span its group, so its padding is inside it: the
    // band's own opaque paper and ink rule are the direction's.
    expect(band).toContain('background: var(--paper);');
    expect(band).toContain('border-bottom: 1px solid var(--ink);');
  });

  it('keeps the band at paper under the pointer, and moves its name to the pencil', () => {
    // The shipped hover tinted the band by `#e2e8f0`; the direction's own
    // hover keeps it at paper and moves the name to the pencil instead, and
    // there is now one rule for it rather than a shipped one and an override.
    const hover = ruleText(
      playerCss,
      '.player-marker-movement button.player-movement-header:hover',
    );
    expect(hover).toContain('background: var(--paper);');
    expect(hover).toContain('color: var(--pencil);');
    expect(hover).not.toContain('#e2e8f0');
  });

  it('wears the direction on the markings page too', () => {
    // T95: the hook that kept these rules off the markings page is retired,
    // so the panel's own heading, clock and movement-name ink are the
    // direction's everywhere the panel renders — MarkingsPage.test.tsx never
    // pinned the shipped values, so there is no behaviour suite this leaves
    // behind.
    expect(ruleText(playerCss, '.player-markers-heading')).toContain('text-transform: none;');
    expect(ruleText(playerCss, '.player-marker-time')).toContain('color: var(--ink-2);');
    expect(ruleText(playerCss, '.player-marker-list li.passed .player-marker-title')).toContain(
      'font-weight: 600;',
    );
    expect(ruleText(playerCss, '.player-movement-name')).toContain('color: var(--ink);');
  });
});

/** The first of the focus rule's stops — the selector the rule is read by. */
const FOCUS_STOP = '.player-marker-list .player-marker-row:focus-visible';

describe('Player — the surface wears the direction (T77, T95)', () => {
  // The ground and the band. T77 drew these for the practice player alone,
  // keyed on a scoping hook (`.practice-surface`) the fold carried on
  // `RecordingSurface`'s root and withheld from the markings page. T95
  // retires that hook: the ground, the band, the failure card and the focus
  // rule turned out to belong to every surface that renders a recording, so
  // `RecordingSurface` no longer renders the class at all, and the rules
  // below are plain selectors. App.test.tsx drives all three routes and
  // checks that the Markings page now carries this same look.

  /**
   * Every rule this ticket adds, as its declarations — the surface's own text,
   * read for the two negative claims below (no literal ink, nothing that
   * moves). Rules are named here rather than sliced out of the file by offset,
   * so a rule that was dropped fails the reader instead of quietly leaving the
   * slice short. The focus rule is read like the rest: the reader above finds a
   * grouped rule by any of its stops, so none of this text lives twice.
   */
  function surfaceRules(): string[] {
    return [
      ruleText(playerCss, 'body:has(.player-title)'),
      ruleText(playerCss, '.player-title'),
      ruleText(playerCss, '.player-youtube-error'),
      ruleText(playerCss, '.player-youtube-error a'),
      ruleText(playerCss, '.player-youtube-error button'),
      ruleText(playerCss, FOCUS_STOP),
    ];
  }

  it('renders the band and the recording with no scoping class of its own', async () => {
    // T95 retired the hook: the surface the player renders carries no class
    // telling it apart from the one the markings page hosts (App.test.tsx
    // checks that the two now look alike).
    const { container } = await renderLoadedPlayer();
    expect(container.querySelector('.practice-surface')).toBeNull();
    expect(container.querySelector('.player-title')).not.toBeNull();
    expect(container.querySelector('.player-practice-split')).not.toBeNull();
  });

  it('grounds the page in the sheet, wherever a recording surface stands on it', () => {
    // The ground belongs to the page and not to the surface's box: the rail's
    // side padding, the page's own padding and the navbar's strip — which is
    // transparent (navbar.css), so the body's ground shows through it — are all
    // the one sheet. Keyed on the title band every recording surface draws
    // (`.player-title`) rather than on which kind of surface it is (T95) —
    // the markings page draws that band too, and now takes the ground with it.
    expect(ruleText(playerCss, 'body:has(.player-title)')).toContain('background: var(--paper);');
  });

  it('sets the project’s name in the document’s face over a heavy rule', () => {
    // The page opens like a part and not like a dashboard: the name is content,
    // so it takes the document's face, and the band under it is the one rule on
    // the page drawn heavy rather than hairline — 2px of ink, where every other
    // rule on the surface is 1px of the sheet's own rule colour.
    const band = ruleText(playerCss, '.player-title');
    expect(band).toContain('font: 600 27px/1.12 var(--serif);');
    expect(band).toContain('letter-spacing: -0.015em;');
    expect(band).toContain('color: var(--ink);');
    expect(band).toContain('padding-bottom: 14px;');
    expect(band).toContain('border-bottom: 2px solid var(--ink);');
  });

  it('draws the failure card as an editorial note in the alert colour', () => {
    // The recording's own failure is the document's business too: a note in the
    // direction's alert red, squared and un-filled, rather than the rounded
    // pink alert it has been. Its copy is chrome rather than content, so it
    // takes the chrome face. The card renders alike on both surfaces (T55), so
    // one rule now draws it rather than a shipped rule and a practice override.
    const card = ruleText(playerCss, '.player-youtube-error');
    expect(card).toContain('border: 1px solid var(--editorial);');
    expect(card).toContain('border-radius: 0;');
    expect(card).toContain('background: none;');
    expect(card).toContain('color: var(--editorial);');
    expect(card).toContain('font-family: var(--sans);');

    // The way out keeps the card's ink — the URL and the retry are the card's
    // own contents, not a second surface — and the retry is squared and ruled
    // in it rather than left a rounded button in an inherited grey.
    expect(ruleText(playerCss, '.player-youtube-error a')).toContain('color: var(--editorial);');
    const retry = ruleText(playerCss, '.player-youtube-error button');
    expect(retry).toContain('border: 1px solid currentColor;');
    expect(retry).toContain('border-radius: 0;');
    expect(retry).toContain('color: inherit;');
  });

  it('still offers its way out when the recording cannot play', async () => {
    // The card is restyled, not emptied: the URL stays reachable and Retry
    // still re-runs the load, so a video that comes back recovers without the
    // project being rebuilt. Asserted as behaviour because that is what the
    // styling could silently cost — a `display: none` on the way out would
    // leave every stylesheet pin above still green.
    const controller = mockController({
      load: vi.fn(async () => {
        throw new Error('media element failed');
      }),
    });
    const record = serverProject();
    const { autosave } = testAutosave(record);

    render(<Player autosave={autosave} controller={controller} />);

    const card = await screen.findByRole('alert');
    expect(within(card).getByRole('link')).toHaveAttribute(
      'href',
      canonicalYouTubeUrl(record.videoId),
    );
    expect(within(card).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('draws focus as an inset pencil rule, never the browser’s glow', () => {
    // The four stops carried the fold's practice-only hook; T95 drops it from
    // all four, since three of them (`.player-marker-row`, `.player-markings-open`,
    // and the leading divider's unfocusable `.player-movement-header`) can
    // only ever be reached on the markup the hook used to require anyway, and
    // the fourth (the failure card's retry) is shared markup the direction now
    // reaches on both surfaces regardless. Inset, because the rule is drawn
    // inside the control it marks rather than ringing it; the declarations are
    // read out of the stylesheet like every other rule on the surface.
    const focus = ruleText(playerCss, FOCUS_STOP);
    expect(focus).toContain('outline: 2px solid var(--pencil);');
    expect(focus).toContain('outline-offset: -2px;');
    expect(ruleSelectors(playerCss, FOCUS_STOP)).toEqual([
      FOCUS_STOP,
      '.player-movement-header:focus-visible',
      '.player-markings-open:focus-visible',
      '.player-youtube-error button:focus-visible',
    ]);
  });

  it('adds no transition, animation or reveal', () => {
    // A reader who has asked for reduced motion is owed this much: the fold is
    // a restyle, and nothing on it may move on its own. The claim is about the
    // rules this ticket adds — every one of them, so a motion arriving under a
    // selector the list above forgot still fails here.
    for (const body of surfaceRules()) {
      expect(body).not.toMatch(/transition|animation/i);
    }
  });

  it('spends no literal hex or colour function on the surface — every ink is a token', () => {
    // The tokens are declared once in the shell (app.css) and consumed by name
    // here. A hex or a colour function in one of these rules is a value that can
    // drift from the direction without any other test noticing — which is all
    // the two spellings the check names. (A colour's name is a third way to
    // spend one, and is not what this looks for.)
    for (const body of surfaceRules()) {
      expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    }
  });
});

describe('Player — the stave replaces the timeline (T79)', () => {
  // The strip below the split is the piece's shape now, and not a flat bar:
  // five hairlines ruled across the recording's whole length, a heavier line
  // where each movement begins, the playhead a pencil rule, and each movement's
  // name under the stretch it names. This is the drawing ADR-0003's reversal is
  // made of, and the marks themselves reach the strip one ticket later (T80) —
  // it reaches the surface through the *timeline slot*, which is the whole of
  // what keeps the markings page on the shipped bar.
  //
  // jsdom computes no layout, so what a rule draws is a stylesheet fact and is
  // pinned as source text, the convention the fold's other surfaces are pinned
  // by; every position on the stave is an inline percentage, and is read off
  // the DOM the player actually renders.

  /** The stave's own rules, as their declarations — every one this ticket adds. */
  function staveRules(): string[] {
    return [
      ruleText(playerCss, '.player-stave'),
      ruleText(playerCss, '.player-stave-marks'),
      ruleText(playerCss, '.player-stave-rules'),
      ruleText(playerCss, '.player-stave-line'),
      ruleText(playerCss, '.player-stave-bar'),
      ruleText(playerCss, '.player-stave-playhead'),
      ruleText(playerCss, '.player-stave-movements'),
      ruleText(playerCss, '.player-stave-movement'),
      ruleText(playerCss, '.player-stave-movement-name'),
      ruleText(playerCss, '.player-stave-clock'),
    ];
  }

  const stave = () => document.querySelector('.player-stave') as HTMLElement;
  /** The stave's parts, in the order the strip draws them. */
  const parts = (selector: string) =>
    Array.from(stave().querySelectorAll(selector)) as HTMLElement[];

  /**
   * A recording a hundred seconds long with two movements in it. Every
   * position on the stave is then the movement's own start — 25 and 60 — so
   * what the test reads off the DOM is the arithmetic the alignment rests on
   * rather than a rounded version of it.
   */
  function divided() {
    return serverProject({
      movements: [
        { id: 'mv1', name: 'I. Allegro', start: 25 },
        { id: 'mv2', name: 'II. Adagio', start: 60 },
      ],
    });
  }

  it('rules five hairlines across the recording’s whole length', async () => {
    const { container } = await renderLoadedPlayer(divided(), 100);
    const lines = Array.from(container.querySelectorAll('.player-stave-line')) as HTMLElement[];

    // Five, because that is what a stave is: the five lines the notes are
    // written on, ruled evenly across the band.
    expect(lines).toHaveLength(5);
    expect(lines.map((line) => line.style.top)).toEqual(['0%', '25%', '50%', '75%', '100%']);
    // And across the whole width of the strip, which is what makes them a stave
    // rather than ticks at the recording's ends.
    const rule = ruleText(playerCss, '.player-stave-line');
    expect(rule).toContain('left: 0;');
    expect(rule).toContain('right: 0;');
    expect(rule).toContain('height: 1px;');
  });

  it('stands a heavier bar line where each movement begins', async () => {
    const { container } = await renderLoadedPlayer(divided(), 100);
    const bars = Array.from(container.querySelectorAll('.player-stave-bar')) as HTMLElement[];

    // One per movement, at that movement's start.
    expect(bars.map((bar) => bar.style.left)).toEqual(['25%', '60%']);
    // Heavier than the hairlines by both measures the drawing has: thicker, and
    // ruled in the ink rather than in the stave's own lighter line colour. It
    // spans the band's full height, so a movement reads as a stretch of the
    // piece rather than as a tick on a track.
    const rule = ruleText(playerCss, '.player-stave-bar');
    expect(rule).toContain('width: 1.5px;');
    expect(rule).toContain('background: var(--ink);');
    expect(rule).toContain('top: 0;');
    expect(rule).toContain('bottom: 0;');
  });

  it('draws the playhead as a pencil rule at the elapsed fraction, tall enough to reach the marks band', async () => {
    const { controller } = await renderLoadedPlayer(divided(), 100);
    act(() => controller.emitPlayback({ currentTime: 25 }));

    expect(parts('.player-stave-playhead')[0].style.left).toBe('25%');

    // The height is the claim that needs the band to exist: the rule starts at
    // the marks band's top edge and runs to the stave's bottom, so the box it
    // is passing is unambiguous — which is the band T80 draws them in. The
    // band's height and the playhead's `top` are one number, stated twice and
    // here read together.
    expect(ruleText(playerCss, '.player-stave-marks')).toContain('height: 26px;');
    const playhead = ruleText(playerCss, '.player-stave-playhead');
    expect(playhead).toContain('top: -26px;');
    expect(playhead).toContain('bottom: 0;');
    expect(playhead).toContain('background: var(--pencil);');
  });

  it('puts each movement’s name under the stretch it names, its left edge on that movement’s bar line', async () => {
    const { container } = await renderLoadedPlayer(divided(), 100);
    const stretches = Array.from(
      container.querySelectorAll('.player-stave-movement'),
    ) as HTMLElement[];
    const bars = Array.from(container.querySelectorAll('.player-stave-bar')) as HTMLElement[];

    // The row tiles the recording from zero: the lead, then the two movements —
    // each item exactly its own stretch of the hundred seconds.
    expect(stretches.map((stretch) => stretch.style.flexBasis)).toEqual(['25%', '35%', '40%']);
    expect(stretches.map((stretch) => stretch.textContent)).toEqual([
      '',
      'I. Allegro',
      'II. Adagio',
    ]);

    // The alignment itself, in the two numbers the DOM carries: the shares
    // ahead of a movement's own stretch sum to exactly where that movement's
    // bar line is ruled — which is why the name's left edge lands on the line,
    // with nothing between the two but the arithmetic.
    let edge = 0;
    for (const [index, bar] of bars.entries()) {
      edge += Number.parseFloat(stretches[index].style.flexBasis);
      expect(`${edge}%`).toBe(bar.style.left);
    }

    // And the layout the arithmetic rests on: a flex row whose items are their
    // share and never grow — a growing item's own size is added to the share it
    // grows into, which would put every name after the first a padding to the
    // right of the line it names.
    expect(ruleText(playerCss, '.player-stave-movements')).toContain('display: flex;');
    const item = ruleText(playerCss, '.player-stave-movement');
    expect(item).toContain('flex: none;');
    expect(item).toContain('min-width: 0;');
  });

  it('cuts a narrow movement’s name with an ellipsis rather than overlapping the name beside it', () => {
    // The one thing proportional sizing cannot give a name: a stretch narrower
    // than the name in it. The name is cut, so two names are never drawn over
    // each other however narrow the window gets.
    const name = ruleText(playerCss, '.player-stave-movement-name');
    expect(name).toContain('overflow: hidden;');
    expect(name).toContain('white-space: nowrap;');
    expect(name).toContain('text-overflow: ellipsis;');
    // The item ends at its share: the 14px of air that keeps two names apart is
    // the inner span's, because a box may not be narrower than its own padding
    // — padding on the item would widen every narrow stretch, and put every
    // name after it to the right of the line it names.
    expect(ruleText(playerCss, '.player-stave-movement')).not.toContain('padding');
    expect(name).toContain('padding-right: 14px;');
  });

  it('draws the stretch before the first movement nameless, so the first name starts at its own bar line', async () => {
    // The list's own grouping drops a lead that holds no marks, and read onto
    // the strip that rule is a bug: shares of what is left begin at zero, so
    // the first name would start at the strip's left edge — a movement's start
    // to the left of the line that names it.
    const { container } = await renderLoadedPlayer(divided(), 100);
    const stretches = Array.from(
      container.querySelectorAll('.player-stave-movement'),
    ) as HTMLElement[];

    expect(stretches[0].textContent).toBe('');
    expect(stretches[0].style.flexBasis).toBe('25%');
    // The name is not merely empty in the DOM: nothing is drawn for the lead at
    // all, so the row carries no heading over a stretch nothing names.
    expect(stretches).toHaveLength(3);
  });

  it('draws no lead stretch when the recording begins at its first movement', async () => {
    // There is nothing between the strip's left edge and that bar line to hold
    // open, and the movement's own line is ruled at zero — so the name starts
    // at the left edge because that is where its line is.
    const { container } = await renderLoadedPlayer(
      serverProject({ movements: [{ id: 'mv1', name: 'I. Allegro', start: 0 }] }),
      100,
    );
    const stretches = Array.from(
      container.querySelectorAll('.player-stave-movement'),
    ) as HTMLElement[];

    expect(stretches).toHaveLength(1);
    expect(stretches[0].style.flexBasis).toBe('100%');
    expect(stretches[0].textContent).toBe('I. Allegro');
  });

  it('seeks to a click anywhere on the strip', async () => {
    const { container, controller } = await renderLoadedPlayer(divided(), 100);
    stubTrackBounds(container, 200);

    // Three quarters across a hundred seconds. The click lands on the stave
    // itself — the names, the rules and the clock are inside it — so anywhere
    // on the drawing is the seek surface.
    fireEvent.click(stave(), { clientX: 150 });
    expect(controller.seek).toHaveBeenLastCalledWith(75);

    fireEvent.click(parts('.player-stave-movement-name')[1], { clientX: 0 });
    expect(controller.seek).toHaveBeenLastCalledWith(0);
  });

  it('reads the elapsed time at the left end and the total duration at the right', async () => {
    const { controller } = await renderLoadedPlayer(divided(), 100);
    act(() => controller.emitPlayback({ currentTime: 25 }));

    expect(parts('.player-stave-clock span').map((span) => span.textContent)).toEqual([
      '00:25',
      '01:40',
    ]);
  });

  it('exposes the slider the timeline bar exposed, in the slot the bar exposed it in', async () => {
    // One control, with the bar's own role, name and values — a screen reader
    // hears the same thing it heard before the drawing changed. And it sits
    // where the bar's did: on the strip's own band, with the clock and the
    // movement names *beside* it rather than wrapped up in it, because a
    // slider's children are presentational and a slider around the whole stack
    // would flatten the duration and every name out of the tree — the exact
    // loss the swap is meant not to cost.
    const { controller } = await renderLoadedPlayer(divided(), 100);
    act(() => controller.emitPlayback({ currentTime: 25 }));

    const slider = screen.getByRole('slider', { name: 'Recording timeline' });
    expect(slider).toHaveClass('player-stave-rules');
    expect(slider.closest('.player-stave')).toBe(stave());
    expect(slider).toHaveAttribute('aria-valuemin', '0');
    expect(slider).toHaveAttribute('aria-valuemax', '100');
    expect(slider).toHaveAttribute('aria-valuenow', '25');

    // Readable, not swallowed: the clock and the names are outside the slider.
    expect(slider.contains(parts('.player-stave-clock')[0])).toBe(false);
    expect(slider.contains(parts('.player-stave-movement-name')[1])).toBe(false);

    // And it is a pointer surface rather than a tab stop, exactly as the bar
    // was: the fold adds no key, removes none and rebinds none.
    expect(slider).not.toHaveAttribute('tabindex');
  });

  it('draws every position inside the strip, however the record reads', async () => {
    // Two degenerate records the drawing still has to survive: a boundary at
    // the recording's very end (its stretch is nothing), and one past the end
    // this render knows — a boundary authored against a longer read of the
    // recording than the fallback the strip is dividing by. Neither may paint
    // outside the strip, and neither may break the shares' tiling, which is
    // what the names' alignment rests on: a stretch that has collapsed to
    // nothing takes a share of nothing.
    const { container } = await renderLoadedPlayer(
      serverProject({
        movements: [
          { id: 'mv1', name: 'I. Allegro', start: 25 },
          // A boundary placed at the recording's very end: its stretch is
          // nothing, and its name has nowhere to be drawn.
          { id: 'mv2', name: 'II. Adagio', start: 100 },
          // And one past the end this render knows.
          { id: 'mv3', name: 'III. Finale', start: 150 },
        ],
      }),
      100,
    );
    const stretches = Array.from(
      container.querySelectorAll('.player-stave-movement'),
    ) as HTMLElement[];
    const bars = Array.from(container.querySelectorAll('.player-stave-bar')) as HTMLElement[];

    // 25 + 75 + 0 + 0: the row is the recording's own width and no further.
    expect(stretches.map((stretch) => stretch.style.flexBasis)).toEqual([
      '25%',
      '75%',
      '0%',
      '0%',
    ]);
    expect(bars.map((bar) => bar.style.left)).toEqual(['25%', '100%', '100%']);
  });

  it('never draws the playhead before the recording’s start', async () => {
    // The elapsed time is clamped at the end above; the start needs its own
    // clamp, or a position below zero is drawn off the strip's left edge.
    const { controller } = await renderLoadedPlayer(divided(), 100);
    act(() => controller.emitPlayback({ currentTime: -5 }));

    expect(parts('.player-stave-playhead')[0].style.left).toBe('0%');
  });

  it('spends the stave’s own line colour, declared once in the shell', () => {
    // The stave is a drawing and not a table rule, so its five lines are a step
    // darker than the sheet's hairline — a colour the palette has and no other
    // surface spends, which is why it is a token and not a hex in this file.
    expect(appCss.split('--stave-line: #b9bec6;')).toHaveLength(2);
    for (const body of staveRules()) {
      expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    }
  });

  it('adds no transition, animation or reveal', () => {
    // A reader who has asked for reduced motion is owed this much: the strip is
    // redrawn, and nothing on it moves on its own.
    for (const body of staveRules()) {
      expect(body).not.toMatch(/transition|animation/i);
    }
  });
});

describe('Player — the stave carries the marks (T80)', () => {
  // The strip the marks were kept off (ADR-0003) carries them now: one box per
  // mark at the position it occupies, named the way the panel names it, filled
  // once the playhead has passed it — and the strip closes with a final
  // barline, the mark a score ends a piece with, so a stave that simply stops
  // is not a drawing that was cut off.
  //
  // The panel is untouched and stays the complete list: the strip's job is the
  // piece's shape, which is why it may overlap a crowded recording's boxes
  // above the narrow breakpoint and drops them below it.

  // The strip's parts are read off the container each test rendered rather
  // than off the document, so a test that renders twice — a project read in
  // letters beside the same marks read in numbers — reads the strip it means.
  /** The strip's parts, in the order the strip draws them. */
  const parts = (strip: ParentNode, selector: string): HTMLElement[] =>
    Array.from(strip.querySelectorAll(selector)) as HTMLElement[];

  /** The marks band's boxes, in the order the strip draws them. */
  const boxes = (strip: ParentNode): HTMLElement[] => parts(strip, '.player-stave-box');

  /** What each box holds, in the same order. */
  const boxTexts = (strip: ParentNode): (string | null)[] =>
    boxes(strip).map((box) => box.textContent);

  /**
   * Every rule this ticket adds, as its declarations — read for the two
   * negative claims below, the way the fold's other tickets read their own.
   * Named here rather than sliced out by offset, so a rule that was dropped
   * fails the reader instead of quietly leaving the slice short.
   */
  function markRules(): string[] {
    return [
      ruleText(playerCss, '.player-stave-box'),
      ruleText(playerCss, '.player-stave-box.passed'),
      ruleText(playerCss, '.player-stave-final-bar'),
      ruleText(playerCss, '.player-stave-final-bar::before'),
    ];
  }

  /**
   * A hundred seconds of recording with three marks in it — two close enough
   * together to overlap on a narrow strip, one out on its own. Every position
   * on the stave is then the mark's own time, so what the test reads off the
   * DOM is the arithmetic rather than a rounded version of it.
   */
  function marked() {
    return serverProject({
      markers: [marker('m1', 10), marker('m2', 20), marker('m3', 45)],
    });
  }

  it('draws one box per mark, centred on its time, in the band above the staff lines', async () => {
    const { container } = await renderLoadedPlayer(marked(), 100);
    const band = container.querySelector('.player-stave-marks') as HTMLElement;

    // One per mark, each at its own share of the recording's length — which is
    // what makes a cluster and a sparse passage visible as shapes.
    expect(boxes(container).map((box) => box.style.left)).toEqual(['10%', '20%', '45%']);
    // And every one of them in the band above the hairlines: a score puts its
    // rehearsal marks above the stave, and the band is where the playhead
    // reaches (T79) — the one place a box can be passed by it.
    expect(boxes(container).every((box) => box.parentElement === band)).toBe(true);
    // Centred on the time rather than hung from it, or every box names a
    // position its own width to the right of.
    expect(ruleText(playerCss, '.player-stave-box')).toContain('transform: translateX(-50%);');
  });

  it('holds the label the project derives, in the hand that project writes it', async () => {
    // A project read in letters letters its marks; one read in numbers counts
    // them. Both are the derived label, and the strip reads it from the same
    // place the panel does — so the box over a mark and the row beside it
    // cannot name it two ways.
    const letters = await renderLoadedPlayer(marked(), 100);
    expect(boxTexts(letters.container)).toEqual(['A', 'B', 'C']);

    const numbers = await renderLoadedPlayer(
      serverProject({ naming: 'numbers', markers: marked().markers }),
      100,
    );
    expect(boxTexts(numbers.container)).toEqual(['1', '2', '3']);
  });

  it('holds the owner’s own measure for a project read in measures, and draws no box for a mark they left unnamed', async () => {
    // Under `measures` the bar number *is* the mark's name and the derived
    // label is a rank the score does not use, so the box holds the alias —
    // and a mark with no alias has no name to draw. An empty box would be the
    // app saying a mark is called nothing; drawing none is the honest drawing,
    // exactly as the panel's row shows the blank its project has.
    const { container } = await renderLoadedPlayer(
      serverProject({
        naming: 'measures',
        markers: [marker('m1', 10, ['17']), marker('m2', 20), marker('m3', 45, ['42'])],
      }),
      100,
    );

    expect(boxTexts(container)).toEqual(['17', '42']);
    expect(boxes(container).map((box) => box.style.left)).toEqual(['10%', '45%']);
  });

  it('fills the mark the playhead has passed, and leaves the mark ahead hollow', async () => {
    const { container, controller } = await renderLoadedPlayer(marked(), 100);
    const filled = () => parts(container, '.player-stave-box.passed');

    // Before the first mark the playhead has passed nothing — the recording's
    // start is not a mark — so every box waits, hollow.
    expect(filled()).toHaveLength(0);

    act(() => controller.emitPlayback({ currentTime: 30 }));
    // The last mark behind the playhead, and that one alone: the strip says
    // where the playhead is, as the panel's passed row and the readout's
    // passed slot say it. A box that filled for every mark gone by would draw
    // a progress bar over the piece's shape instead of the mark being passed.
    expect(filled().map((box) => box.textContent)).toEqual(['B']);

    act(() => controller.emitPlayback({ currentTime: 90 }));
    expect(filled().map((box) => box.textContent)).toEqual(['C']);

    // Filled with the pencil and the letter knocked out of it — the same three
    // declarations the panel's passed row spends on its own box, so the
    // strip's passed mark and the panel's active row are one thing seen twice.
    const passed = ruleText(playerCss, '.player-stave-box.passed');
    expect(passed).toContain('border-color: var(--pencil);');
    expect(passed).toContain('background: var(--pencil);');
    expect(passed).toContain('color: var(--paper);');
    // And the mark ahead is a hollow box: the box's own rule draws the ink
    // rule around the sheet and no fill at all.
    const box = ruleText(playerCss, '.player-stave-box');
    expect(box).toContain('border: 1.25px solid var(--ink);');
    expect(box).toContain('background: var(--paper);');
  });

  it('closes the strip with a final barline — a hairline, a breath, then a heavy stroke flush with the right edge', async () => {
    // A stave that simply stops reads as a drawing that was cut off, not as a
    // recording that has ended: the mark a score closes a piece with is not a
    // bar line drawn at the end but the engraver's own — a hairline stroke, a
    // gap, then a heavy one on the strip's right edge.
    const { container } = await renderLoadedPlayer(
      serverProject({
        markers: marked().markers,
        movements: [{ id: 'mv1', name: 'I. Allegro', start: 25 }],
      }),
      100,
    );
    const drawn = parts(container, '.player-stave-rules > *');
    const final = parts(container, '.player-stave-final-bar');

    // One, and the last thing the stave draws but for the playhead: the heavy
    // stroke covers the hairlines' own ends, and the pencil goes over the
    // closed stave rather than under it.
    expect(final).toHaveLength(1);
    expect(drawn[drawn.length - 2]).toHaveClass('player-stave-final-bar');
    expect(drawn[drawn.length - 1]).toHaveClass('player-stave-playhead');

    // Flush with the right edge rather than placed at a percentage: the stave
    // ends where its lines stop, and 100% of the strip is half a stroke past
    // where they stop.
    expect(final[0].style.left).toBe('');
    const rule = ruleText(playerCss, '.player-stave-final-bar');
    expect(rule).toContain('right: 0;');
    // The heavy stroke is half a staff space — the 34px stave is four spaces,
    // so 4px — and it is the ink, as a movement's bar line is.
    expect(rule).toContain('width: 4px;');
    expect(rule).toContain('top: 0;');
    expect(rule).toContain('bottom: 0;');
    expect(rule).toContain('background: var(--ink);');

    // The hairline ahead of it: the thinnest mark a screen draws, and the gap
    // twice that — 6px from the heavy stroke's own right edge, less the
    // stroke's 4px, is the 2px of air between the two.
    const hairline = ruleText(playerCss, '.player-stave-final-bar::before');
    expect(hairline).toContain('right: 6px;');
    expect(hairline).toContain('width: 1px;');
    expect(hairline).toContain('background: var(--ink);');

    // And the staff lines stop at the heavy stroke rather than trailing past
    // it, which is what makes the stave read as closed: both run to the same
    // right edge, so the stroke is the last thing on the staff.
    expect(ruleText(playerCss, '.player-stave-line')).toContain('right: 0;');
  });

  it('draws every box where boxes collide rather than thinning a cluster', async () => {
    // Two marks half a second apart on a hundred-second recording are a tenth
    // of a percent apart — far closer than a box is wide, so their boxes
    // overlap. That is accepted on a crowded recording and not corrected: the
    // panel is the complete list, and the strip's job is the piece's shape, so
    // a cluster reads as a cluster. Nothing thins it — no mark is dropped,
    // merged or moved aside to make room.
    const { container } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10), marker('m2', 10.5)] }),
      100,
    );

    expect(boxes(container).map((box) => box.style.left)).toEqual(['10%', '10.5%']);
    expect(boxTexts(container)).toEqual(['A', 'B']);
  });

  it('drops the boxes below the narrow breakpoint, and keeps everything else', () => {
    // The one thing on the strip that must stay legible is the stave itself,
    // so a window too narrow for the boxes loses them and nothing else: the
    // five hairlines, the movement bar lines, the final barline, the playhead
    // and the names are all still drawn. Nothing is lost by it either — the
    // panel's list still carries every box, which is why the strip may drop
    // them where it cannot draw them legibly.
    const narrow = playerCss.match(/@media \(max-width: 760px\) \{[\s\S]*?\n\}/)?.[0];
    expect(narrow).toBeDefined();
    expect(narrow).toMatch(/\.player-stave-marks\s*\{\s*display:\s*none;/);
    // The playhead gives up the band it can no longer reach: its height is
    // measured from the band's top edge (T79), and the band is gone.
    expect(narrow).toMatch(/\.player-stave-playhead\s*\{\s*top:\s*0;/);
    // And nothing else about the strip goes with them.
    for (const kept of [
      '.player-stave-rules',
      '.player-stave-line',
      '.player-stave-bar',
      '.player-stave-final-bar',
      '.player-stave-movements',
      '.player-stave-movement-name',
      '.player-stave-clock',
    ]) {
      expect(narrow).not.toContain(kept);
    }
  });

  it('spends no literal hex or colour function on the marks — every ink is a token', () => {
    // The box is filled and knocked out in the pencil, bordered in the ink and
    // grounded in the sheet, and every one of those is a token the shell
    // declares once. A hex in this file is a value that can drift from the
    // direction with nothing else noticing.
    for (const body of markRules()) {
      expect(body).not.toMatch(/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i);
    }
  });

  it('adds no transition, animation or reveal', () => {
    // The marks arrive as the playhead goes by, and that is the playhead
    // moving rather than the strip animating: a reader who has asked for
    // reduced motion is owed nothing new that moves on its own.
    for (const body of markRules()) {
      expect(body).not.toMatch(/transition|animation/i);
    }
  });
});

describe('Player navigation — arrow jumps', () => {
  it('jumps ↓ to the next marker, ↑ back, wrapping at both ends', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    await user.keyboard('{ArrowDown}');
    expect(controller.seek).toHaveBeenLastCalledWith(20);

    await user.keyboard('{ArrowDown}');
    expect(controller.seek).toHaveBeenLastCalledWith(10);

    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(20);
  });

  it('wraps up from before the first marker to the last', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 1 }));

    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(20);
  });

  it('walks past a marker the seek landed a frame short of', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 9.999 }));

    await user.keyboard('{ArrowDown}');
    expect(controller.seek).toHaveBeenLastCalledWith(20);
  });

  it('keeps playing across a jump and never selects', async () => {
    const user = userEvent.setup();
    const { container, controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15, playing: true }));

    await user.keyboard('{ArrowDown}');

    expect(controller.togglePlay).not.toHaveBeenCalled();
    expect(controller.getPlaybackState().playing).toBe(true);
    expect(screen.queryByRole('region', { name: 'Marker B' })).not.toBeInTheDocument();
    expect(selectedMarkerRows(container)).toHaveLength(0);
  });

  it('anchors the jump at the live playhead, not the trailing store value', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 14 }));
    act(() => controller.emitPlayback({ currentTime: 17 }));

    // The store has raced ahead of the audible position; a press at 16.9s
    // should still jump to B, the marker past the *live* playhead.
    act(() => controller.emitPlayback({ currentTime: 17.0001 }));
    act(() => controller.emitPlayback({ currentTime: 17 }));
    await user.keyboard('{ArrowDown}');
    expect(controller.seek).toHaveBeenLastCalledWith(20);
  });

  it('does nothing when there are no markers, leaving the keys to the browser', async () => {
    const { controller } = await renderLoadedPlayer(serverProject({ markers: [] }));
    act(() => controller.emitPlayback({ currentTime: 5 }));

    expect(fireEvent.keyDown(document.body, { key: 'ArrowDown' })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'ArrowUp' })).toBe(true);
    expect(controller.seek).not.toHaveBeenCalled();
  });

  it('walks ↑ past the current mark while playing with 0.4s between presses, then wraps', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer(
      serverProject({
        duration: 40,
        markers: [marker('m1', 10), marker('m2', 20), marker('m3', 30)],
      }),
      40,
    );
    act(() => controller.emitPlayback({ currentTime: 35, duration: 40, playing: true }));

    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(30);

    act(() => controller.emitPlayback({ currentTime: 30.4 }));
    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(20);

    act(() => controller.emitPlayback({ currentTime: 20.4 }));
    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(10);

    act(() => controller.emitPlayback({ currentTime: 10.4 }));
    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(30);
  });

  it('returns ↑ to the mark just passed when playing past the grace period', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer(
      serverProject({
        duration: 40,
        markers: [marker('m1', 10), marker('m2', 20), marker('m3', 30)],
      }),
      40,
    );
    act(() => controller.emitPlayback({ currentTime: 32, duration: 40, playing: true }));

    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(30);
  });

  it('keeps ↑ paused behaviour returning to the mark just passed beyond a frame', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer(
      serverProject({
        duration: 40,
        markers: [marker('m1', 10), marker('m2', 20), marker('m3', 30)],
      }),
      40,
    );
    act(() => controller.emitPlayback({ currentTime: 30.4, duration: 40, playing: false }));

    await user.keyboard('{ArrowUp}');
    expect(controller.seek).toHaveBeenLastCalledWith(30);
  });
});

describe('Player navigation — letter keys are inert', () => {
  it('leaves letter keys alone — the A–Z jump is gone (ADR-0005)', async () => {
    const { controller } = await renderLoadedPlayer();

    // A–Z used to jump to the marker with that label — "take it from C" was
    // one keypress. With labels restarting per movement the jump became
    // ambiguous and left (ADR-0005); a letter key now does nothing to
    // playback, stays the browser's own, and never selects.
    expect(fireEvent.keyDown(document.body, { key: 'a' })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'b' })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'M' })).toBe(true);
    expect(controller.seek).not.toHaveBeenCalled();
  });
});

describe('Player navigation — seeking', () => {
  it('seeks ∓5s with plain ←/→ and blocks the page scroll', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 17.5 }));

    await user.keyboard('{ArrowLeft}');
    expect(controller.seek).toHaveBeenLastCalledWith(12.5);

    await user.keyboard('{ArrowRight}');
    expect(controller.seek).toHaveBeenLastCalledWith(17.5);

    expect(fireEvent.keyDown(document.body, { key: 'ArrowRight' })).toBe(false);
  });

  it('seeks while playing without pausing', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 30, playing: true }));

    await user.keyboard('{ArrowLeft}');

    expect(controller.togglePlay).not.toHaveBeenCalled();
    expect(controller.getPlaybackState().playing).toBe(true);
  });

  it('leaves Alt+arrows to the browser — Back works again', async () => {
    const { container, controller } = await renderLoadedPlayer();

    // The nudge is gone with the editing tools, so Alt+arrows are no longer
    // intercepted: Alt+← reverts to the browser's Back, an accepted
    // consequence of playback-only. dispatchEvent returns true when the
    // handler did not preventDefault.
    expect(fireEvent.keyDown(document.body, { key: 'ArrowLeft', altKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'ArrowRight', altKey: true })).toBe(true);
    expect(controller.seek).not.toHaveBeenCalled();
    expect(markerRows(container)).toHaveLength(2);
  });
});

describe('Player navigation — focus and gating', () => {
  it('acts once per press, ignoring the OS key-repeat', async () => {
    const user = userEvent.setup();
    const { container, controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    await user.keyboard('{ArrowDown}');
    expect(controller.seek).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document.body, { key: 'ArrowDown', repeat: true });
    fireEvent.keyDown(document.body, { key: 'ArrowRight', repeat: true });
    fireEvent.keyDown(document.body, { key: 'm', repeat: true });
    expect(controller.seek).toHaveBeenCalledTimes(1);
    expect(markerRows(container)).toHaveLength(2);
  });

  it('prevents default on repeats of Space, ←, →, ↑, ↓ and toggles Space once', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    expect(fireEvent.keyDown(document.body, { key: ' ' })).toBe(false);
    expect(controller.togglePlay).toHaveBeenCalledTimes(1);

    for (const key of [' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
      expect(fireEvent.keyDown(document.body, { key, repeat: true })).toBe(false);
    }
    expect(controller.togglePlay).toHaveBeenCalledTimes(1);
    expect(controller.seek).not.toHaveBeenCalled();
  });

  it('leaves repeats alone for keys the handler does not handle', async () => {
    const { controller } = await renderLoadedPlayer(serverProject({ markers: [] }));
    act(() => controller.emitPlayback({ currentTime: 5 }));

    expect(fireEvent.keyDown(document.body, { key: 'ArrowUp', repeat: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'ArrowDown', repeat: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'ArrowDown', shiftKey: true, repeat: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'ArrowLeft', altKey: true, repeat: true })).toBe(true);
    expect(controller.seek).not.toHaveBeenCalled();
    expect(controller.togglePlay).not.toHaveBeenCalled();
  });

  it('leaves Space repeat alone when a button has focus', async () => {
    const controller = mockController({
      load: vi.fn(async () => ({ duration: 0, error: new YouTubePlaybackError(150) })),
    });
    const record = serverProject();
    const { autosave } = testAutosave(record);
    render(<Player autosave={autosave} controller={controller} />);
    await screen.findByRole('alert');

    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    expect(fireEvent.keyDown(retry, { key: ' ', repeat: true })).toBe(true);
    expect(controller.togglePlay).not.toHaveBeenCalled();
  });

  it('leaves Shift+arrows to the browser', async () => {
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    expect(fireEvent.keyDown(document.body, { key: 'ArrowRight', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(document.body, { key: 'ArrowDown', shiftKey: true })).toBe(true);
    expect(controller.seek).not.toHaveBeenCalled();
  });

  it('ignores shortcuts before the recording settles', async () => {
    const user = userEvent.setup();
    const controller = mockController();
    controller.load = vi.fn(() => new Promise<LoadResult>(() => {})); // never resolves
    const record = serverProject();
    const { autosave } = testAutosave(record);
    render(<Player autosave={autosave} controller={controller} />);

    // Space is gated with the rest — a press during load is not swallowed
    // against a dead embed (spec #74, story 37).
    await user.keyboard('{ArrowRight}{ArrowDown}b ');

    expect(controller.seek).not.toHaveBeenCalled();
    expect(controller.togglePlay).not.toHaveBeenCalled();
  });

  it('keeps Space meaning play/pause after a marker row click', async () => {
    const user = userEvent.setup();
    const { container, controller } = await renderLoadedPlayer();

    fireEvent.click(markerRows(container)[1]); // jump to B — a single seek, no select
    expect(controller.seek).toHaveBeenLastCalledWith(20);

    await user.keyboard(' ');

    expect(controller.togglePlay).toHaveBeenCalledTimes(1);
    expect(controller.seek).toHaveBeenCalledTimes(1);
  });
});

describe('Player navigation — suppression in text inputs', () => {
  it('suppresses shortcuts while a text field has focus', async () => {
    const user = userEvent.setup();
    const { controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    // The player no longer contains a text field (T39), but the guard is
    // retained — cheap, correct, and future-proof. Focus a probe input to
    // prove the suppression still holds.
    const probe = document.createElement('input');
    document.body.appendChild(probe);
    try {
      probe.focus();
      await user.keyboard('{ArrowLeft}{ArrowRight}{ArrowDown}b');
      expect(controller.seek).not.toHaveBeenCalled();
    } finally {
      probe.remove();
    }
  });
});

/* The fixture record carries markers at 10s (m1) and 20s (m2) — the anchor
positions the navigation, bar, and markers tests divide by. */

/** The recording's duration — the bar's fill and the seek math divide by it. */
const RECORD_SECONDS = 123.456;

/**
 * Renders a settled player — the load has resolved (success path) and its
 * playback duration matches the record. The strip is not geometry-mocked:
 * jsdom reports no layout, so a click-ratio test stubs it for itself.
 *
 * `seconds` is the recording's length. A test that divides positions by it
 * passes a round number rather than the fixture's 123.456, so the stave's
 * percentages are the whole number the arithmetic says they are (T79).
 */
async function renderSettledPlayer(record = serverProject(), seconds = RECORD_SECONDS) {
  const controller = mockController();
  controller.load = vi.fn(async () => ({ duration: seconds }));
  // Settle the mount duration before the strip draws its positions.
  controller.emitPlayback({ duration: seconds });
  const { autosave } = testAutosave(record);
  const view = render(<Player autosave={autosave} controller={controller} />);
  await waitForPlayerSettled();
  return { ...view, controller, record, autosave };
}

/** The marker row buttons, in DOM order (which is time order). */
function markerRows(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('.player-marker-row'));
}

/**
 * The rows in the selected state. Selection ceased to exist with the editing
 * tools (T39), so a player test asserting selection would expect this empty —
 * the helper exists to make that "no row is ever pressed" assertion read.
 */
function selectedMarkerRows(container: HTMLElement): HTMLElement[] {
  return markerRows(container).filter((row) => row.getAttribute('aria-pressed') === 'true');
}

/** A track-sized DOMRect — jsdom has no layout, so tests own the geometry. */
function trackRect(width: number): DOMRect {
  return {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: width,
    bottom: 10,
    width,
    height: 10,
    toJSON: () => ({}),
  } as DOMRect;
}

/** Gives the strip a fixed box so clicks land at known ratios. */
function stubTrackBounds(container: HTMLElement, width: number): void {
  const track = container.querySelector('.player-stave') as HTMLElement;
  Object.defineProperty(track, 'getBoundingClientRect', {
    value: () => trackRect(width),
  });
}


/** The markers list, its rows' `<li>`s, and the movement header `<li>`. */
function markerListParts(container: HTMLElement) {
  const list = container.querySelector('.player-marker-list') as HTMLElement;
  const rows = markerRows(container).map((button) => button.closest('li') as HTMLElement);
  const movement = list.querySelector('.player-marker-movement') as HTMLElement;
  return { list, rows, movement };
}

/** Narrows a captured `load` call's options to the YouTube arm. */
function youtubeLoad(options: LoadOptions): Extract<LoadOptions, { source: 'youtube' }> {
  if (options.source !== 'youtube') throw new Error('Expected a YouTube load.');
  return options;
}

describe('Player — read-only over markers (T39)', () => {
  it('no keyboard gesture can create, move, rename, or delete a marker', async () => {
    const user = userEvent.setup();
    const { container, controller, autosave } = await renderLoadedPlayer();
    const original = autosave.get().markers;
    act(() => controller.emitPlayback({ currentTime: 15 }));

    // M: a 2-marker set has no marker M — nothing to jump to, and nothing is
    // added. Delete/Backspace: no selection, no delete. ArrowLeft: seeks −5s,
    // never moves a marker.
    await user.keyboard('m{Delete}{Backspace}{ArrowLeft}');

    expect(markerRows(container)).toHaveLength(2);
    expect(autosave.get().markers).toEqual(original);
    // The only effect was the seek.
    expect(controller.seek).toHaveBeenCalledTimes(1);
    expect(controller.seek).toHaveBeenLastCalledWith(10);
  });

  it('a marker row click jumps to the marker and never selects', async () => {
    const { container, controller } = await renderLoadedPlayer();

    fireEvent.click(markerRows(container)[1]); // B at 20s

    expect(controller.seek).toHaveBeenCalledWith(20);
    // Selection ceased to exist in the player: no inspector, no pressed row.
    expect(screen.queryByRole('region', { name: 'Marker B' })).not.toBeInTheDocument();
    expect(markerRows(container)[1]).not.toHaveAttribute('aria-pressed');
  });
});

describe('Player — the timeline strip and markers (T38)', () => {
  it('moves the clock out of the video column into a full-width strip below the split', async () => {
    const { container } = await renderLoadedPlayer();

    const split = container.querySelector('.player-practice-split') as HTMLElement;
    const strip = container.querySelector('.player-stave') as HTMLElement;
    expect(split.nextElementSibling).toBe(strip);

    const videoColumn = split.querySelector('.player-video-column') as HTMLElement;
    expect(videoColumn.querySelector('.player-ruler')).not.toBeNull();
    expect(videoColumn.querySelector('.player-marker-row')).toBeNull();

    // The strip carries none of the ruler's own drawing, and none of the
    // panel's rows: the ruler band was retired with the bar (T79), and the
    // strip draws the marks as its own boxes (T80) rather than as marker rows
    // — the panel beside it is what keeps the rows.
    expect(strip.querySelector('.rm-ruler')).toBeNull();
    expect(strip.querySelector('.player-playhead')).toBeNull();
    expect(strip.querySelectorAll('.player-marker-row')).toHaveLength(0);

    const sideColumn = split.querySelector('.player-side-column') as HTMLElement;
    expect(sideColumn.querySelector('.player-markers')).not.toBeNull();
    expect(sideColumn.querySelectorAll('.player-marker-row')).toHaveLength(2);
  });

  it('draws its seek surface from the strip, clean of ticks', async () => {
    const { container } = await renderLoadedPlayer();
    const strip = container.querySelector('.player-stave') as HTMLElement;

    // The slider is the strip's own band, as the bar's was its track — with the
    // clock beyond it rather than inside it, where a slider's presentational
    // children would swallow it (T79 states the arrangement in full).
    const slider = within(strip).getByRole('slider', { name: 'Recording timeline' });
    expect(slider).toHaveAttribute('aria-valuemin', '0');
    expect(slider).toHaveAttribute('aria-valuemax', String(RECORD_SECONDS));
    // The clean-bar decision (no marker dividers, no ticks) outlives the bar:
    // the stave rules its own lines, and the ruler engine's ticks reach neither.
    expect(strip.querySelector('.rm-ruler-tick')).toBeNull();
  });

  it('sizes by percentages only — no pixel offsets, no inline widths', async () => {
    const { container } = await renderLoadedPlayer();

    // The strip's surface and marker layers are gone entirely — the stave
    // carries no surface, no rows of the panel's, and no playhead of the
    // ruler's own. The marks it draws are its own boxes (T80), which are not
    // the panel's rows and are read as such above.
    expect(container.querySelector('.player-timeline-surface')).toBeNull();
    expect(container.querySelector('.player-stave .player-marker-row')).toBeNull();
    expect(container.querySelector('.player-playhead')).toBeNull();
    // Every position on the stave is an inline percentage: the five hairlines
    // by their band share, the bar lines and the playhead by their time.
    for (const part of container.querySelectorAll(
      // The final barline (T80) is the one part with no position to give: it
      // is pinned to the strip's right edge by the stylesheet rather than
      // placed at a percentage, because 100% of the stave is half a stroke
      // past where its lines stop. Its own test states that; here it is the
      // exception, and named rather than silently dropped from the walk.
      '.player-stave-rules > span:not(.player-stave-final-bar)',
    )) {
      expect((part as HTMLElement).style.left || (part as HTMLElement).style.top).toMatch(/%$/);
    }
  });

  it('shows the elapsed time under the left end and the duration under the right', async () => {
    const { container, controller } = await renderLoadedPlayer();
    act(() => controller.emitPlayback({ currentTime: 15 }));

    const times = container.querySelector('.player-stave-clock') as HTMLElement;
    expect(
      Array.from(times.querySelectorAll('span')).map((element) => element.textContent),
    ).toEqual(['00:15', '02:03']);
  });

  it('seeks anywhere on the strip, and a marker row click jumps without ever selecting', async () => {
    const { container, controller } = await renderLoadedPlayer();
    stubTrackBounds(container, 200);

    fireEvent.click(container.querySelector('.player-stave') as HTMLElement, {
      clientX: 50,
    });
    expect(controller.seek).toHaveBeenLastCalledWith((50 / 200) * RECORD_SECONDS);

    fireEvent.click(markerRows(container)[1]);
    expect(controller.seek).toHaveBeenLastCalledWith(20);
    expect(screen.queryByRole('region', { name: 'Marker B' })).not.toBeInTheDocument();
    expect(markerRows(container)[1]).not.toHaveAttribute('aria-pressed');
  });

  it('lists the markers — label — alias on the left, timestamp on the right — and highlights the passed row', async () => {
    const { container, controller } = await renderLoadedPlayer(
      serverProject({ markers: [marker('m1', 10, ['Recap']), marker('m2', 20)] }),
    );

    const rows = markerRows(container);
    expect(rows).toHaveLength(2);
    // The settled layout: the label — alias reads on the left, the timestamp
    // flush right in the shared clock column.
    expect(rows[0].querySelector('.player-marker-title')!.textContent).toBe('A — Recap');
    expect(rows[0].querySelector('.player-marker-time')!.textContent).toBe('00:10');
    expect(rows[1].querySelector('.player-marker-title')!.textContent).toBe('B');
    expect(rows[1].querySelector('.player-marker-time')!.textContent).toBe('00:20');
    expect(rows[0].closest('li')).not.toHaveClass('passed');
    expect(rows[1].closest('li')).not.toHaveClass('passed');

    act(() => controller.emitPlayback({ currentTime: 15 }));
    expect(rows[0].closest('li')).toHaveClass('passed');
    expect(rows[1].closest('li')).not.toHaveClass('passed');

    act(() => controller.emitPlayback({ currentTime: 25 }));
    expect(rows[1].closest('li')).toHaveClass('passed');
  });

  it('names the marks by measure — the alias alone — when the project is kept that way', async () => {
    // A score that boxes bar numbers: the owner writes `17` and `42` as the
    // aliases, and the derived letters never name those marks at all.
    const { container, controller } = await renderLoadedPlayer(
      serverProject({
        naming: 'measures',
        markers: [marker('m1', 10, ['17']), marker('m2', 20, ['42'])],
      }),
    );

    const rows = markerRows(container);
    expect(rows[0].querySelector('.player-marker-title')!.textContent).toBe('17');
    expect(rows[1].querySelector('.player-marker-title')!.textContent).toBe('42');

    // The practice readout names them the same way, both slots.
    act(() => controller.emitPlayback({ currentTime: 15 }));
    const region = screen.getByRole('region', { name: 'Practice readout' });
    expect(within(region).getByText('17')).toBeInTheDocument();
    expect(within(region).getByText('42')).toBeInTheDocument();
  });

  it('names the marks by number — 1, 2 — when the project counts rather than letters', async () => {
    const { container } = await renderLoadedPlayer(
      serverProject({
        naming: 'numbers',
        markers: [marker('m1', 10, ['Recap']), marker('m2', 20)],
      }),
    );

    const rows = markerRows(container);
    expect(rows[0].querySelector('.player-marker-title')!.textContent).toBe('1 — Recap');
    expect(rows[1].querySelector('.player-marker-title')!.textContent).toBe('2');
  });

  it('makes marker rows pointer targets, not tab stops — the letter keys navigate', async () => {
    const { container } = await renderLoadedPlayer();
    for (const row of markerRows(container)) {
      expect(row).toHaveAttribute('tabindex', '-1');
    }
  });

  it('renders no markers panel when the recording has no marks', async () => {
    const { container } = await renderLoadedPlayer(serverProject({ markers: [] }));
    expect(container.querySelector('.player-markers')).toBeNull();
  });

  it('groups markers under sticky movement headers and seeks when a header is clicked', async () => {
    const { container, controller } = await renderLoadedPlayer(
      serverProject({
        markers: [marker('a', 10), marker('b', 500), marker('c', 900), marker('d', 1700)],
        movements: [
          { id: 'm1', name: 'I. Allegro', start: 0 },
          { id: 'm2', name: 'II. Adagio', start: 831 },
          { id: 'm3', name: 'III. Finale', start: 1620 },
        ],
      }),
    );

    const headers = Array.from(container.querySelectorAll('.player-movement-header'));
    expect(headers.map((h) => h.querySelector('.player-movement-name')!.textContent)).toEqual([
      'I. Allegro',
      'II. Adagio',
      'III. Finale',
    ]);
    // Each header carries its movement's start in the shared clock column.
    expect(headers[1].querySelector('.player-marker-time')!.textContent).toBe('13:51');

    // Labels restart at A within each movement (ADR-0005).
    const rows = markerRows(container);
    expect(rows.map((r) => r.querySelector('.player-marker-title')!.textContent)).toEqual([
      'A',
      'B',
      'A',
      'A',
    ]);

    // A movement header click jumps to the movement's start — the fold-in
    // that the prototype only sketched with a playhead.
    fireEvent.click(headers[1]);
    expect(controller.seek).toHaveBeenLastCalledWith(831);
  });

  it('renders a flat list for a record saved before movements existed — the field is absent, not empty', async () => {
    // A project read before ADR-0005 carried no movements — the parser's older
    // rows keep their markers and lose nothing else. The panel must treat the
    // absent field as the empty, ungrouped list the contract describes instead
    // of crashing the render.
    const record = serverProject({
      markers: [marker('a', 10), marker('b', 831), marker('c', 1620)],
    }) as ServerProject & { movements?: unknown };
    delete (record as { movements?: unknown }).movements;

    const { container } = await renderLoadedPlayer(record as ServerProject);

    // No movement headers — the flat, pre-movement panel.
    expect(container.querySelectorAll('.player-movement-header')).toHaveLength(0);
    const rows = markerRows(container);
    expect(rows.map((r) => r.querySelector('.player-marker-title')!.textContent)).toEqual([
      'A',
      'B',
      'C',
    ]);
  });

  it('retires the zoom machinery: no scroll shell, no content-width fit', async () => {
    const { container } = await renderLoadedPlayer();

    expect(container.querySelector('.player-ruler-shell')).toBeNull();
    expect((container.querySelector('.player-ruler') as HTMLElement).style.width).toBe('');

    fireEvent.click(markerRows(container)[1]);
    expect((container.querySelector('.player-stave') as HTMLElement).scrollLeft).toBe(0);
  });

  it('renders the markers even when playback has failed', async () => {
    const controller = mockController({
      load: vi.fn(async () => ({ duration: 0, error: new YouTubePlaybackError(150) })),
    });
    controller.emitPlayback({ duration: RECORD_SECONDS });
    const record = serverProject({ duration: RECORD_SECONDS });
    const { autosave } = testAutosave(record);

    const { container } = render(<Player autosave={autosave} controller={controller} />);
    await screen.findByRole('alert');

    // The stored duration is the failure state's clock: the strip still draws
    // the recording's shape from it, and the markers panel still lists the
    // marks.
    expect(container.querySelectorAll('.player-marker-row')).toHaveLength(2);
    expect(markerRows(container)[0].textContent).toContain('00:10');
    expect(container.querySelectorAll('.player-stave-line')).toHaveLength(5);
    expect(container.querySelector('.player-stave-clock')).toHaveTextContent('02:03');
  });

  it('caps the list at the video’s bottom, scrolling instead of outrunning it', async () => {
    const { container } = await renderLoadedPlayer();
    const list = container.querySelector('.player-marker-list') as HTMLElement;
    const videoColumn = container.querySelector('.player-video-column') as HTMLElement;

    // jsdom reports no layout, so the initial measure sees no geometry and
    // leaves the stylesheet cap in charge — until the split's size changes.
    expect(list.style.maxHeight).toBe('');

    // Simulate the side-by-side split: the video's bottom sits 500px down,
    // with the list's top at 100px — a gap that would leave 392px, past the
    // design's tallest. A resize lands, and the list is capped to the
    // stylesheet ceiling (320px), never the full gap.
    Object.defineProperty(videoColumn, 'getBoundingClientRect', {
      value: () => boxRect({ top: 0, bottom: 500, height: 500 }),
    });
    Object.defineProperty(list, 'getBoundingClientRect', {
      value: () => boxRect({ top: 100, bottom: 500, height: 400 }),
    });
    act(() => fireResizeObservers());

    expect(list.style.maxHeight).toBe('320px');
  });

  it('floors the side-by-side list so a wrapped headline never squeezes it away', async () => {
    const { container } = await renderLoadedPlayer();
    const list = container.querySelector('.player-marker-list') as HTMLElement;
    const videoColumn = container.querySelector('.player-video-column') as HTMLElement;

    // A wrapped alias in the 48px readout pushes the list's top down toward the
    // video's bottom — leaving 32px of room (400 − 360 − 8). The shared floor
    // keeps the list at 120px instead of squeezing it down, letting the side
    // column run below the video rather than losing the markers.
    let listTop = 360;
    Object.defineProperty(videoColumn, 'getBoundingClientRect', {
      value: () => boxRect({ top: 0, bottom: 400, height: 400 }),
    });
    Object.defineProperty(list, 'getBoundingClientRect', {
      value: () => boxRect({ top: listTop, bottom: listTop + 120, height: 120 }),
    });
    act(() => fireResizeObservers());

    expect(list.style.maxHeight).toBe('120px');

    // Even closer — 4px above the video's bottom, where the 8px breath would
    // make the gap negative (previously collapsed to 0px).
    listTop = 396;
    act(() => fireResizeObservers());

    expect(list.style.maxHeight).toBe('120px');

    // Once the headline returns to a single line, the list goes back to
    // fitting inside the video's bottom (400 − 200 − 8 = 192px).
    listTop = 200;
    act(() => fireResizeObservers());

    expect(list.style.maxHeight).toBe('192px');
  });

  it('leaves the stacked list to the stylesheet, so scrolling never resizes it', async () => {
    const { container } = await renderLoadedPlayer();
    const list = container.querySelector('.player-marker-list') as HTMLElement;
    const videoColumn = container.querySelector('.player-video-column') as HTMLElement;
    const sideColumn = container.querySelector('.player-side-column') as HTMLElement;

    // Side by side first, so there is an inline cap for stacking to clear.
    let sideTop = 0;
    let listTop = 100;
    Object.defineProperty(videoColumn, 'getBoundingClientRect', {
      value: () => boxRect({ top: 0, bottom: 300, height: 300 }),
    });
    Object.defineProperty(sideColumn, 'getBoundingClientRect', {
      value: () => boxRect({ top: sideTop, bottom: sideTop + 600, height: 600 }),
    });
    Object.defineProperty(list, 'getBoundingClientRect', {
      value: () => boxRect({ top: listTop, bottom: listTop + 120, height: 120 }),
    });
    act(() => fireResizeObservers());
    expect(list.style.maxHeight).toBe('192px');

    // Stacked: the side column starts under the video. The list's place on
    // screen follows the scroll, so no inline cap may be read from it.
    sideTop = 332;
    for (listTop of [720, 400, 40, -200]) {
      act(() => fireResizeObservers());
      expect(list.style.maxHeight).toBe('');
    }
  });

  it('still caps to the viewport side by side when a failed video has no height', async () => {
    const { container } = await renderLoadedPlayer();
    const list = container.querySelector('.player-marker-list') as HTMLElement;
    const videoColumn = container.querySelector('.player-video-column') as HTMLElement;
    const sideColumn = container.querySelector('.player-side-column') as HTMLElement;

    // Both columns start at the same height, so this is not stacked, though
    // the empty video column ends where the side column starts. jsdom's window
    // is 768 tall: 768 − 600 − 8 = 160.
    Object.defineProperty(videoColumn, 'getBoundingClientRect', {
      value: () => boxRect({ top: 80, bottom: 80, height: 0 }),
    });
    Object.defineProperty(sideColumn, 'getBoundingClientRect', {
      value: () => boxRect({ top: 80, bottom: 880, height: 800 }),
    });
    Object.defineProperty(list, 'getBoundingClientRect', {
      value: () => boxRect({ top: 600, bottom: 900, height: 300 }),
    });
    act(() => fireResizeObservers());

    expect(list.style.maxHeight).toBe('160px');
  });

  it('sizes the stacked list from the small viewport height, between a floor and the cap', () => {
    expect(playerCss).toMatch(
      /@media \(max-width: 920px\) \{\s*\.player-marker-list\s*\{\s*max-height:\s*clamp\(120px, 50svh, 320px\);/,
    );
    // Equal specificity, so the override has to follow the base rule.
    expect(playerCss.indexOf('clamp(120px, 50svh, 320px)')).toBeGreaterThan(
      playerCss.search(/max-height:\s*320px;/),
    );
  });

  it('observes the columns that grow without moving the split, so the cap re-measures', async () => {
    const { container } = await renderLoadedPlayer();
    const videoColumn = container.querySelector('.player-video-column') as HTMLElement;
    const sideColumn = container.querySelector('.player-side-column') as HTMLElement;
    // The split's height is driven by whichever column is taller, so a column
    // growing beneath the other doesn't move the split — and the measure
    // wouldn't re-run. On first paint the embed's host is empty (the video
    // column is short and the cap falls back to the stylesheet); the column
    // grows to its 16:9 when the embed renders, and the side column grows as a
    // passed alias wraps or a mark is added. Each must be observed for the cap
    // to land. The side column is observed whole rather than by its readout:
    // the markings page (T55) shares the surface and has no readout, so the
    // column is the thing that is always there to grow.
    const observed = getObservedTargets();
    expect(observed).toContain(videoColumn);
    expect(observed).toContain(sideColumn);
  });

  it('scrolls the markers within their band, so a marker-heavy project never towers', () => {
    // jsdom cannot observe layout, so the scroll is a CSS fact — pin the rule
    // that caps the list and makes it scroll instead of growing the column.
    expect(playerCss).toMatch(
      /\.player-marker-list\s*\{[^}]*max-height:\s*320px;[^}]*overflow-y:\s*auto;/,
    );
  });

  it('keeps the page from scrolling sideways at a narrow viewport', () => {
    // jsdom cannot observe layout, so the overflow guards are CSS facts —
    // pin the rules that let the rail and the split shrink instead of forcing
    // a horizontal scrollbar: box-sizing on the shared page rail (now in the
    // shell stylesheet, app.css), minmax(0, …) columns in the split, and
    // min-width: 0 on the two columns.
    expect(appCss).toMatch(/\.page-rail\s*\{[^}]*box-sizing:\s*border-box;/);
    expect(playerCss).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+var\(--player-side-column\);/);
    expect(playerCss).toMatch(/\.player-video-column\s*\{\s*min-width:\s*0;/);
    expect(playerCss).toMatch(/\.player-side-column\s*\{\s*min-width:\s*0;/);
  });

  it('derives the page frame from the window height, so the recording fits the fold', () => {
    // The page's frame is the player's rail on every route (T84) — no longer
    // a player-only cap escaping the text pages' 1600px reading measure. It is
    // as wide as the split's 16:9 video may be without outgrowing the window.
    // The cap is only exact while the side column is the SAME expression in
    // the cap and in the split's track — which is why it is one custom
    // property read in both files rather than two literals — so pin the
    // property, both of its consumers, and the height the cap spends.
    expect(appCss).toMatch(/--player-side-column:\s*clamp\(280px,\s*26vw,\s*26rem\);/);
    expect(playerCss).toMatch(/grid-template-columns:[^;]*var\(--player-side-column\);/);
    expect(playerCss).toMatch(/gap:\s*var\(--player-gap\);/);
    // Structural rather than one exact regex: the calc is a wrapped
    // multi-line expression, and pinning its whitespace would break on any
    // reformat without catching anything real. Keyed off the calc itself, as
    // `.page-rail` also recurs in the media query below.
    const rail = appCss.match(/\.page-rail\s*\{[^}]*100vh[^}]*\}/)?.[0] ?? '';
    expect(rail).toContain('100vh');
    expect(rail).toContain('var(--player-chrome)');
    expect(rail).toContain('var(--player-side-column)');
    expect(rail).toContain('var(--player-gap)');
    // The rail's height bound has no reader once the split stacks — the video
    // is full width there — so the cap lifts at the split's own breakpoint.
    expect(appCss).toMatch(
      /@media \(max-width: 920px\) \{\s*\.page-rail\s*\{\s*max-width:\s*none;/,
    );
  });

  it('floors the page rail so a short window keeps a usable video column (T133)', () => {
    // jsdom computes no layout, so the rail floor is a CSS fact — pin the
    // minimum video width, the `max(...)` floor on `.page-rail` (paying for
    // both sides of `--rail-padding` because `box-sizing: border-box` sits
    // inside `max-width`), and the absence of any `min-width` that would force
    // horizontal scrolling on narrower windows.
    expect(appCss).toMatch(/--player-video-min:\s*560px;/);
    const rail = appCss.match(/\.page-rail\s*\{[^}]*100vh[^}]*\}/)?.[0] ?? '';
    const maxWidth = rail.match(/max-width:\s*max\(([\s\S]*?)\);/)?.[1] ?? '';
    expect(maxWidth).not.toBe('');
    const [heightDerived = '', floor = ''] = maxWidth.split(',');
    expect(heightDerived).toContain('100vh');
    expect(heightDerived).toContain('var(--player-chrome)');
    expect(floor).toContain('var(--player-video-min)');
    expect(floor).toContain('var(--player-side-column)');
    expect(floor).toContain('var(--player-gap)');
    expect(floor).toMatch(/2\s*\*\s*var\(--rail-padding\)/);
    expect(rail).not.toContain('min-width:');
  });
});

describe('Player — the markers panel follows the playhead', () => {
  // Only the grace-period tests fake timers, and the player's own async load
  // must settle on real ones first — so they install them after rendering and
  // this puts the clock back for whatever runs next.
  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Three markers inside one movement, so the list has a sticky header above
   * the rows and enough length for a jump to land off-band. The header's own
   * box is a stub the tests set where the inset matters.
   */
  function revealRecord() {
    return serverProject({
      markers: [marker('m1', 10), marker('m2', 20), marker('m3', 30)],
      movements: [{ id: 'mv1', name: 'I. Allegro', start: 5 }],
    });
  }

  it('brings the row a jump landed on to the top of the list', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows } = markerListParts(container);
    // The third row sits 400px below the list's top edge.
    stubRevealGeometry(list, rows[2], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 500,
      rowBottom: 530,
    });

    fireEvent.click(markerRows(container)[2]);

    // To the top, not merely into view: landing a row at the band's bottom
    // edge is the one place the reader can least see what comes next.
    expect(list.scrollTop).toBe(400);
  });

  it('scrolls past a row’s own sticky header, not just to the list’s edge', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows, movement } = markerListParts(container);
    // The row is inside the list's rect, but behind the 35px movement header
    // pinned over its top — so the band it must be brought to the top of
    // starts lower. Without the inset the answer would be 220, which leaves
    // the row hidden behind that header; the 35px is what makes this
    // assertion discriminate.
    Object.defineProperty(movement, 'getBoundingClientRect', {
      value: () => boxRect({ height: 35 }),
    });
    stubRevealGeometry(list, rows[0], {
      scrollTop: 200,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 120,
      rowBottom: 150,
    });

    fireEvent.click(markerRows(container)[0]);

    expect(list.scrollTop).toBe(185);
  });

  it('brings a row that is already in view to the top too', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows } = markerListParts(container);
    stubRevealGeometry(list, rows[0], {
      scrollTop: 200,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 300,
      rowBottom: 330,
    });

    fireEvent.click(markerRows(container)[0]);

    // Not "already visible, leave it": a reveal to the top, so the row 100px
    // into the band moves to its first line. The shortest-distance rule the
    // old reveal used would have answered 200 here.
    expect(list.scrollTop).toBe(400);
  });

  it('follows the playhead — a seek in the embedded player is not a jump this app sees', async () => {
    const { container, controller } = await renderLoadedPlayer(revealRecord());
    const { list, rows } = markerListParts(container);
    stubRevealGeometry(list, rows[2], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 500,
      rowBottom: 530,
    });

    // The playhead moves to the last marker with no click and no keypress —
    // which is exactly what a seek made on the YouTube embed's own controls
    // looks like from in here (its poll reports a new currentTime and nothing
    // else). The row highlights, and the panel follows it.
    act(() => controller.emitPlayback({ currentTime: 30 }));

    expect(rows[2].className).toBe('passed');
    expect(list.scrollTop).toBe(400);
  });

  it('reveals on an arrow-key jump too', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows, movement } = markerListParts(container);
    // The arrow keys are the one jump surface that is not a React event — the
    // listener is on the window — so this covers the path end-to-end, from the
    // key through the store to the row the jump reached.
    Object.defineProperty(movement, 'getBoundingClientRect', {
      value: () => boxRect({ height: 35 }),
    });
    stubRevealGeometry(list, rows[0], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 500,
      rowBottom: 530,
    });

    // ↓ walks from the playhead at 0 to the first marker, at 10s.
    act(() => {
      fireEvent.keyDown(window, { key: 'ArrowDown' });
    });

    expect(rows[0].className).toBe('passed');
    // 500 − (100 + 35): the row, at the top of the band the header leaves.
    expect(list.scrollTop).toBe(365);
  });

  it('holds off for the grace period when the reader has scrolled the list', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows } = markerListParts(container);
    stubRevealGeometry(list, rows[2], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 500,
      rowBottom: 530,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    // The reader drags the list down by hand — jsdom fires no scroll event on
    // its own, so this dispatches the one the browser would.
    list.scrollTop = 120;
    fireEvent.scroll(list);

    fireEvent.click(markerRows(container)[2]);

    // The click seeks and highlights, and the panel stays where the reader
    // put it: the list is theirs for the next few seconds.
    expect(rows[2].className).toBe('passed');
    expect(list.scrollTop).toBe(120);

    await vi.advanceTimersByTimeAsync(3000);

    // Then the reveal lands — from the position the reader left it at, on the
    // row the playhead is on by then: 120 + (500 − 100).
    expect(list.scrollTop).toBe(520);
  });

  it('leaves the list to the reader once the playhead has stopped moving', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows } = markerListParts(container);
    stubRevealGeometry(list, rows[2], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 500,
      rowBottom: 530,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    fireEvent.click(markerRows(container)[2]);
    expect(list.scrollTop).toBe(400);

    // The reader takes the list back — scrolls up to read what is ahead —
    // with the playhead sitting still on the row it just revealed.
    list.scrollTop = 120;
    fireEvent.scroll(list);

    await vi.advanceTimersByTimeAsync(10_000);

    // A scroll queues no reveal of its own: the playhead has not moved, so
    // there is nothing to follow, and the list is the reader's for as long as
    // they want it. (The grace period decides when a *pending* reveal lands,
    // not whether one is owed.)
    expect(list.scrollTop).toBe(120);
  });

  it('restarts the grace period when the reader scrolls again while one is waiting', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows } = markerListParts(container);
    stubRevealGeometry(list, rows[2], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 500,
      rowBottom: 530,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    list.scrollTop = 120;
    fireEvent.scroll(list);
    fireEvent.click(markerRows(container)[2]);
    // The jump queued a reveal against the scroll at t=0, three seconds out.
    await vi.advanceTimersByTimeAsync(2000);
    expect(list.scrollTop).toBe(120);

    // The reader scrolls again, at t=2s. That restarts the period: the reveal
    // must not land on the deadline the *first* scroll set.
    list.scrollTop = 150;
    fireEvent.scroll(list);
    await vi.advanceTimersByTimeAsync(2000);
    expect(list.scrollTop).toBe(150);

    // t=5.5s, past the re-armed deadline: now it lands, from where the reader
    // left it — 150 + (500 − 100).
    await vi.advanceTimersByTimeAsync(1500);
    expect(list.scrollTop).toBe(550);
  });

  it('keeps the list’s scrolling instant, which is what makes its own echo detectable', () => {
    // The panel tells its own writes from the reader's by comparing the
    // position a scroll event reports against the one it last wrote, which
    // only works while the assignment lands in a single step. A
    // `scroll-behavior: smooth` on this list would animate it and deliver a
    // stream of events at positions the panel never wrote — each one reading
    // as a hand scroll and starting a grace period. jsdom animates nothing, so
    // the fact is pinned as CSS text.
    const listRule = playerCss.match(/\.player-marker-list\s*\{[^}]*\}/)?.[0] ?? '';
    expect(listRule).not.toBe('');
    expect(listRule).not.toContain('scroll-behavior: smooth');
  });

  it('does not mistake its own scroll for the reader’s', async () => {
    const { container } = await renderLoadedPlayer(revealRecord());
    const { list, rows } = markerListParts(container);
    // One rect per row, so a second jump moves the list and the assertion can
    // see whether it moved at once. Each call also resets the list, so the
    // last one owns the position the test starts from.
    stubRevealGeometry(list, rows[0], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 100,
      rowBottom: 130,
    });
    stubRevealGeometry(list, rows[1], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 300,
      rowBottom: 330,
    });
    stubRevealGeometry(list, rows[2], {
      scrollTop: 0,
      clientHeight: 320,
      scrollHeight: 1000,
      listTop: 100,
      listBottom: 420,
      rowTop: 500,
      rowBottom: 530,
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    fireEvent.click(markerRows(container)[2]);
    expect(list.scrollTop).toBe(400);

    // The echo: the browser reports the panel's own write back as a scroll
    // event. Counting that as the reader would put the next reveal on a
    // three-second timer.
    fireEvent.scroll(list);

    fireEvent.click(markerRows(container)[1]);

    // Immediately, with no timers advanced: 400 + (300 − 100).
    expect(list.scrollTop).toBe(600);
  });
});

describe('Player — YouTube projects', () => {
  const CANONICAL = canonicalYouTubeUrl(serverProject().videoId);

  async function renderYouTubePlayer(duration = 200) {
    const controller = mockController({ load: vi.fn(async () => ({ duration })) });
    controller.emitPlayback({ duration });
    const record = serverProject({ name: 'Brahms — Intermezzo', duration });
    const { autosave } = testAutosave(record);
    const view = render(<Player autosave={autosave} controller={controller} />);
    await waitForPlayerSettled();
    return { ...view, controller, autosave };
  }

  it('plays the canonical URL through the YouTube arm of the seam', async () => {
    const { controller } = await renderYouTubePlayer();

    const options = youtubeLoad(vi.mocked(controller.load).mock.calls[0][0]);
    expect(options.url).toBe(CANONICAL);
    expect(options.container).toHaveClass('player-ruler');
  });

  it('shows the browsable-but-muted error card when the video cannot play', async () => {
    const controller = mockController({
      load: vi.fn(async () => ({ duration: 0, error: new YouTubePlaybackError(150) })),
    });
    const record = serverProject({ duration: 0 });
    const { autosave } = testAutosave(record);

    render(<Player autosave={autosave} controller={controller} />);

    const card = await screen.findByRole('alert');
    expect(card).toHaveTextContent(/couldn’t be played/i);
    const link = within(card).getByRole('link', { name: CANONICAL });
    expect(link).toHaveAttribute('href', CANONICAL);
  });

  it('retries the load from the error card and clears it on success', async () => {
    const user = userEvent.setup();
    const load = vi
      .fn<() => Promise<LoadResult>>()
      .mockResolvedValueOnce({ duration: 0, error: new YouTubePlaybackError(150) })
      .mockResolvedValueOnce({ duration: 604.2 });
    const controller = mockController({ load });
    const record = serverProject({ duration: 604.2 });
    const { autosave } = testAutosave(record);

    render(<Player autosave={autosave} controller={controller} />);
    await screen.findByRole('alert');

    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(load).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    // The load settled again on the success path — the root's marker, no
    // longer a lone `<main>` (the player is shell chrome now, T45).
    await waitForPlayerSettled();
  });

  it('cannot add marks while the video cannot play — M is a letter jump, nothing more', async () => {
    const user = userEvent.setup();
    const controller = mockController({
      load: vi.fn(async () => ({ duration: 604.2, error: new YouTubePlaybackError(150) })),
    });
    const record = serverProject({ duration: 604.2 });
    const { autosave } = testAutosave(record);

    render(<Player autosave={autosave} controller={controller} />);
    await screen.findByRole('alert');

    await user.keyboard('m');

    // No marker named M in the fixture set, so M jumps to nothing — and
    // nothing is added: the record's two marks are untouched.
    expect(autosave.get().markers).toHaveLength(2);
  });

  it('gives the timeline the full content width instead of zooming the embed off-screen', async () => {
    const { container } = await renderYouTubePlayer(200);

    const split = container.querySelector('.player-practice-split') as HTMLElement;
    const strip = container.querySelector('.player-stave') as HTMLElement;
    expect(split.nextElementSibling).toBe(strip);
    expect((container.querySelector('.player-ruler') as HTMLElement).style.width).toBe('');
  });

  it('leaves ctrl+scroll to the browser — there is no zoom to gesture at', async () => {
    const { container } = await renderYouTubePlayer(200);
    const strip = container.querySelector('.player-stave') as HTMLElement;

    const wheel = new WheelEvent('wheel', {
      deltaY: -300,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      strip.dispatchEvent(wheel);
    });

    expect((container.querySelector('.player-ruler') as HTMLElement).style.width).toBe('');
    expect(wheel.defaultPrevented).toBe(false);
  });

  it('persists the embed-reported duration as a duration-only write, leaving autosave idle', async () => {
    // The embed's duration corrects the ruler's timeline in memory and sends a
    // standalone duration-only correction without counting as an unsaved change (T122).
    const api = fakeProjectsApi();
    const record = serverProject({ duration: 0 });
    const autosave = createAutosave(record, {
      save: createProjectSave(api, record),
      correctDuration: createDurationSave(api, record.id),
    });
    const controller = mockController({ load: vi.fn(async () => ({ duration: 372.5 })) });

    const { unmount } = render(<Player autosave={autosave} controller={controller} />);
    await waitForPlayerSettled();

    expect(autosave.get().duration).toBe(372.5);
    expect(autosave.status()).toBe('idle');
    await waitFor(() =>
      expect(api.saveProject).toHaveBeenCalledWith(record.id, { duration: 372.5 }),
    );
    unmount();
    expect(api.saveProject).toHaveBeenCalledTimes(1);
  });

  describe('the practice split view (T27)', () => {
    const readout = () => screen.getByRole('region', { name: 'Practice readout' });

    it('splits the view: the readout sits beside the recording', async () => {
      await renderYouTubePlayer();

      const split = document.querySelector('.player-practice-split') as HTMLElement;
      expect(split.querySelector('.player-video-column .player-ruler')).not.toBeNull();
      // The clock is a sibling below the split, never inside it.
      expect(split.querySelector('.player-stave')).toBeNull();
      expect(within(split).getByRole('region', { name: 'Practice readout' })).toBeInTheDocument();
    });

    it('reads Start, then the passed and next markers, following seeks', async () => {
      const { controller } = await renderYouTubePlayer();

      act(() => controller.emitPlayback({ duration: 200 }));

      expect(within(readout()).getByText('Start')).toBeInTheDocument();

      act(() => controller.seek(15));
      expect(within(readout()).getByText('A')).toBeInTheDocument();
      expect(within(readout()).getByText('B')).toBeInTheDocument();
      expect(within(readout()).getByRole('slider', { name: /Progress to/ })).toHaveAttribute(
        'aria-valuenow',
        '0.5',
      );
      expect(within(readout()).getByText('00:10')).toBeInTheDocument();
      expect(within(readout()).getByText('00:20')).toBeInTheDocument();

      act(() => controller.seek(25));
      expect(within(readout()).getByText('B')).toBeInTheDocument();
      expect(within(readout()).getByText('End')).toBeInTheDocument();
    });

    it('confines the marks to the markers panel — the strip carries none', async () => {
      await renderYouTubePlayer();

      const videoColumn = document.querySelector('.player-video-column') as HTMLElement;
      const strip = document.querySelector('.player-stave') as HTMLElement;
      const sideColumn = document.querySelector('.player-side-column') as HTMLElement;
      expect(videoColumn.querySelector('.player-marker-row')).toBeNull();
      expect(strip.querySelector('.player-marker-row')).toBeNull();
      expect(sideColumn.querySelectorAll('.player-marker-row')).toHaveLength(2);
    });
  });
});

describe('Player — YouTube load recovery (T117)', () => {
  interface MinimalPlayerOptions {
    events: {
      onReady?: () => void;
      onError?: (payload: number | { data: number }) => void;
    };
  }

  const built: StubYouTubePlayer[] = [];

  class StubYouTubePlayer {
    readonly options: MinimalPlayerOptions;
    readonly iframe: HTMLIFrameElement;
    duration = 200;
    destroy = vi.fn(() => {
      this.iframe.remove();
    });

    constructor(host: HTMLElement, options: MinimalPlayerOptions) {
      this.options = options;
      this.iframe = document.createElement('iframe');
      host.appendChild(this.iframe);
      built.push(this);
    }

    getCurrentTime = () => 0;
    getDuration = () => this.duration;
    getPlayerState = () => 5;
    playVideo = () => {};
    pauseVideo = () => {};
    seekTo = () => {};
    setVolume = () => {};
  }

  afterEach(() => {
    built.length = 0;
    document
      .querySelectorAll(
        'script[src="https://www.youtube.com/iframe_api"], script[src*="www-widgetapi"]',
      )
      .forEach((tag) => tag.remove());
    delete window.onYouTubeIframeAPIReady;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('recovers through Retry after a partial API load leaves a stub behind', async () => {
    vi.useFakeTimers();
    vi.unstubAllGlobals();

    const controller = createAudioController();
    const record = serverProject({ duration: 200 });
    const { autosave } = testAutosave(record);
    const { container, unmount } = render(<Player autosave={autosave} controller={controller} />);

    // iframe_api ran and left a loading stub + www-widgetapi tag, then stalled.
    vi.stubGlobal('YT', { loading: 1, loaded: 0 });
    const widgetScript = document.createElement('script');
    widgetScript.src =
      'https://www.youtube.com/s/player/abc123/www-widgetapi.vflset/www-widgetapi.js';
    document.head.appendChild(widgetScript);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.getByRole('alert')).toHaveTextContent(/couldn’t be played/i);
    expect(window.YT).toBeUndefined();
    expect(document.querySelector('script[src*="www-widgetapi"]')).toBeNull();

    // Unblock the script and press Retry: the card clears and a real player loads.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(
      document.querySelector('script[src="https://www.youtube.com/iframe_api"]'),
    ).not.toBeNull();

    vi.stubGlobal('YT', { Player: StubYouTubePlayer });
    await act(async () => {
      window.onYouTubeIframeAPIReady?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(built).toHaveLength(1);
    await act(async () => {
      built[0].options.events.onReady?.();
      await Promise.resolve();
    });

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(container.querySelector('[data-settled]')).not.toBeNull();
    unmount();
  });

  it('shows the failure card with no unhandled rejection when YT.Player throws', async () => {
    vi.stubGlobal('YT', {
      Player: class ThrowingPlayer {
        constructor() {
          throw new Error('constructor boom');
        }
      },
    });

    const controller = createAudioController();
    const record = serverProject({ duration: 200 });
    const { autosave } = testAutosave(record);
    const { unmount } = render(<Player autosave={autosave} controller={controller} />);

    const card = await screen.findByRole('alert');
    expect(card).toHaveTextContent(/couldn’t be played/i);
    expect(within(card).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    unmount();
  });

  it('shows the failure card 30s after construction when no event fires, and Retry builds a new player', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('YT', { Player: StubYouTubePlayer });

    const controller = createAudioController();
    const record = serverProject({ duration: 200 });
    const { autosave } = testAutosave(record);
    const { container, unmount } = render(<Player autosave={autosave} controller={controller} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(built).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_999);
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole('alert')).toHaveTextContent(/couldn’t be played/i);
    expect(built[0].destroy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(built).toHaveLength(2);

    await act(async () => {
      built[1].options.events.onReady?.();
      await Promise.resolve();
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(container.querySelector('[data-settled]')).not.toBeNull();
    unmount();
  });
});
