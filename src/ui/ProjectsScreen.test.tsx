import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectSummary } from '../projects/types';
import { ProjectsScreen } from './ProjectsScreen';
import type { ProjectsScreenProps } from './ProjectsScreen';

function summary(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'project-1',
    name: 'Brahms Op. 118 No. 2',
    recordingTitle: 'Brahms: Klavierstücke, Op. 118',
    videoId: 'dQw4w9WgXcQ',
    duration: 123.456,
    markerCount: 2,
    naming: 'letters',
    visibility: 'public',
    publicationStatus: 'published',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

/** Renders the screen with recording mocks; returns them plus the view. */
function renderScreen(overrides: Partial<ProjectsScreenProps> = {}) {
  const props: ProjectsScreenProps = {
    projects: [summary()],
    status: 'idle',
    onOpen: vi.fn(),
    onOpenMarkings: vi.fn(),
    onRename: vi.fn(),
    onDelete: vi.fn(),
    onSetVisibility: vi.fn(),
    onSetNaming: vi.fn(),
    ...overrides,
  };
  const view = render(<ProjectsScreen {...props} />);
  return { ...view, props };
}

/** Opens a card's "More" disclosure (T111) so its controls can be reached. */
async function openMore(
  user: ReturnType<typeof userEvent.setup>,
  name = 'Brahms Op. 118 No. 2',
) {
  await user.click(screen.getByRole('button', { name: `More for ${name}` }));
}

describe('ProjectsScreen list', () => {
  it('shows name, recording title, duration, marker count, and last-modified', () => {
    renderScreen();
    const card = screen.getByRole('listitem');
    expect(within(card).getByText('Brahms Op. 118 No. 2')).toBeInTheDocument();
    expect(within(card).getByText('Brahms: Klavierstücke, Op. 118')).toBeInTheDocument();
    // Whole seconds, gallery-style — on the thumbnail's own chip.
    expect(within(card).getByText('2:03')).toBeInTheDocument();
    // 1_700_000_000_000 ms is more than eight weeks old — the date fallback.
    expect(within(card).getByText(/2 markers · 2023-11-14/)).toBeInTheDocument();
  });

  it('shows no per-row YouTube badge — every project is a YouTube project', () => {
    renderScreen();
    expect(screen.queryByText('YouTube')).not.toBeInTheDocument();
  });

  it('uses singular "marker" for one marker', () => {
    renderScreen({ projects: [summary({ markerCount: 1 })] });
    expect(screen.getByText(/1 marker ·/)).toBeInTheDocument();
  });

  it('opens a project by clicking its row', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await user.click(screen.getByText('Brahms Op. 118 No. 2'));
    expect(props.onOpen).toHaveBeenCalledWith('project-1');
  });

  it('opens a project’s markings page from its disclosure', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: /^Markings/ }));
    expect(props.onOpenMarkings).toHaveBeenCalledWith('project-1');
  });

  it('offers the way in on every card, each opening its own project', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen({
      projects: [summary(), summary({ id: 'project-2', name: 'Chopin Op. 28' })],
    });

    // Each door names its own project, so a reader walking the grid can tell
    // them apart — and so this test can put the finger on a card rather than
    // on a position. Only one card's disclosure is open at a time, so each
    // is opened, used, then closed by opening the next.
    await openMore(user, 'Brahms Op. 118 No. 2');
    await user.click(screen.getByRole('button', { name: 'Markings for Brahms Op. 118 No. 2' }));
    expect(props.onOpenMarkings).toHaveBeenLastCalledWith('project-1');

    await openMore(user, 'Chopin Op. 28');
    await user.click(screen.getByRole('button', { name: 'Markings for Chopin Op. 28' }));
    expect(props.onOpenMarkings).toHaveBeenLastCalledWith('project-2');
    expect(props.onOpenMarkings).toHaveBeenCalledTimes(2);
  });

  it('disables rows while a workspace pipeline (a link create) runs', () => {
    renderScreen({ busy: true });
    expect(screen.getByRole('button', { name: /^Brahms/ })).toBeDisabled();
  });

  it('holds the "More" disclosure inert while a workspace pipeline runs', () => {
    // The card disables its controls while a create runs, and the disclosure
    // trigger joins them (T61, T111) — gating every action behind it, since
    // a disabled trigger cannot be opened to reach what it holds.
    renderScreen({ busy: true });
    expect(screen.getByRole('button', { name: /^More/ })).toBeDisabled();
  });

  it('renders the status line vocabulary for states beyond plain "Saved"', () => {
    renderScreen({ status: 'saving' });
    expect(screen.getByRole('status')).toHaveTextContent('Saving…');
  });

  it('drops the status line for the plain "Saved" states (T114 follow-up) — it repeats nothing new', () => {
    renderScreen({ status: 'idle' });
    expect(screen.queryByText('Saved', { exact: false })).not.toBeInTheDocument();
    renderScreen({ status: 'saved' });
    expect(screen.queryByText('Saved', { exact: false })).not.toBeInTheDocument();
  });

  it('shows a notice as an alert when one is set', () => {
    renderScreen({ notice: 'Couldn’t open that project. Try again.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t open that project.');
  });
});

describe('ProjectsScreen "More" disclosure', () => {
  it('keeps the five actions out of the card face until "More" is opened', () => {
    renderScreen();
    expect(screen.queryByRole('button', { name: /^Markings/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Make private' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /^Naming/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
  });

  it('opens a disclosure holding all five actions', async () => {
    const user = userEvent.setup();
    renderScreen();
    await openMore(user);
    const menu = screen.getByRole('group', { name: 'More for Brahms Op. 118 No. 2' });
    expect(within(menu).getByRole('button', { name: /^Markings/ })).toBeInTheDocument();
    expect(within(menu).getByRole('button', { name: 'Rename' })).toBeInTheDocument();
    expect(within(menu).getByRole('button', { name: 'Make private' })).toBeInTheDocument();
    expect(within(menu).getByRole('combobox', { name: /^Naming/ })).toBeInTheDocument();
    expect(within(menu).getByRole('button', { name: 'Delete' })).toBeInTheDocument();
  });

  it('toggles shut on a second click of "More"', async () => {
    const user = userEvent.setup();
    renderScreen();
    await openMore(user);
    expect(screen.getByRole('button', { name: 'Rename' })).toBeInTheDocument();
    await openMore(user);
    expect(screen.queryByRole('button', { name: 'Rename' })).not.toBeInTheDocument();
  });

  it('disarms a pending delete confirmation when the disclosure closes', async () => {
    // Closing on an armed confirmation must not leave it armed — otherwise
    // reopening lands straight back on "Delete… cannot be undone", and a
    // single further click (which reads as a fresh first click) deletes,
    // silently skipping the two-step confirmation.
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(
      screen.getByText('Delete “Brahms Op. 118 No. 2”? This cannot be undone.'),
    ).toBeInTheDocument();

    await openMore(user); // closes the disclosure without confirming
    await openMore(user); // reopens it

    expect(screen.getByRole('button', { name: 'Delete' })).toBeInTheDocument();
    expect(
      screen.queryByText('Delete “Brahms Op. 118 No. 2”? This cannot be undone.'),
    ).not.toBeInTheDocument();
    expect(props.onDelete).not.toHaveBeenCalled();
  });

  it('still opens the project directly from its thumbnail or title, bypassing the disclosure', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await user.click(screen.getByRole('button', { name: 'Open Brahms Op. 118 No. 2' }));
    expect(props.onOpen).toHaveBeenCalledWith('project-1');
    await user.click(screen.getByText('Brahms Op. 118 No. 2'));
    expect(props.onOpen).toHaveBeenCalledTimes(2);
  });

  it('closes on Escape and returns focus to its More button', async () => {
    const user = userEvent.setup();
    renderScreen();
    const trigger = screen.getByRole('button', { name: 'More for Brahms Op. 118 No. 2' });
    await user.click(trigger);
    expect(screen.getByRole('group', { name: 'More for Brahms Op. 118 No. 2' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('group', { name: 'More for Brahms Op. 118 No. 2' }),
    ).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('closes on a press outside without moving focus', async () => {
    const user = userEvent.setup();
    renderScreen({ createControl: <button type="button">+ New project</button> });
    await openMore(user);
    const outside = screen.getByRole('button', { name: '+ New project' });

    await user.click(outside);
    expect(
      screen.queryByRole('group', { name: 'More for Brahms Op. 118 No. 2' }),
    ).not.toBeInTheDocument();
    expect(outside).toHaveFocus();
  });

  it('closes on a press on non-focusable outside text without moving focus', async () => {
    const user = userEvent.setup();
    renderScreen();
    const trigger = screen.getByRole('button', { name: 'More for Brahms Op. 118 No. 2' });
    await user.click(trigger);
    expect(trigger).toHaveFocus();

    await user.click(screen.getByText('Brahms: Klavierstücke, Op. 118'));
    expect(
      screen.queryByRole('group', { name: 'More for Brahms Op. 118 No. 2' }),
    ).not.toBeInTheDocument();
    expect(trigger).not.toHaveFocus();
  });
});

describe('ProjectsScreen rename', () => {
  it('commits a trimmed name on Enter and leaves the edit', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    const input = screen.getByRole('textbox', { name: 'Project name' });
    expect(input).toHaveValue('Brahms Op. 118 No. 2');
    await user.clear(input);
    await user.type(input, '  Brahms 2  {enter}');

    expect(props.onRename).toHaveBeenCalledWith('project-1', 'Brahms 2');
    expect(screen.queryByRole('textbox', { name: 'Project name' })).not.toBeInTheDocument();
  });

  it('commits on blur', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Project name' });
    await user.clear(input);
    await user.type(input, 'Renamed');
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(props.onRename).toHaveBeenCalledWith('project-1', 'Renamed');
  });

  it('cancels on Escape without committing', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    await user.type(screen.getByRole('textbox', { name: 'Project name' }), 'x{Escape}');

    expect(props.onRename).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Project name' })).not.toBeInTheDocument();
  });

  it('treats an empty or unchanged name as a cancel', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    let input = screen.getByRole('textbox', { name: 'Project name' });
    await user.clear(input);
    await user.type(input, '   {enter}');
    expect(props.onRename).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Rename' }));
    input = screen.getByRole('textbox', { name: 'Project name' });
    await user.type(input, '{enter}'); // unchanged — commits nothing
    expect(props.onRename).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Project name' })).not.toBeInTheDocument();
  });

  it('commits exactly once when a blur trails a commit', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    const input = screen.getByRole('textbox', { name: 'Project name' });
    await user.clear(input);
    await user.type(input, 'Renamed{enter}');
    // Real browsers fire blur when the committed input unmounts; jsdom does
    // not, so dispatch the trailing event the way a browser would.
    fireEvent.blur(input);

    expect(props.onRename).toHaveBeenCalledTimes(1);
    expect(props.onRename).toHaveBeenCalledWith('project-1', 'Renamed');
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus();
  });

  it('returns focus to Rename on Escape and leaves the More menu open', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Project name' });

    await user.type(input, 'Draft{Escape}');

    expect(props.onRename).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'More for Brahms Op. 118 No. 2' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus();
  });

  it('keeps focus on the clicked control when blur commits a rename', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Project name' });

    await user.clear(input);
    await user.type(input, 'Renamed');
    const visibility = screen.getByRole('button', { name: 'Make private' });
    await user.click(visibility);

    expect(props.onRename).toHaveBeenCalledWith('project-1', 'Renamed');
    expect(visibility).toHaveFocus();
  });

  it('saves a rename once, and keeps focus on the clicked control, when it ends with a press outside the menu', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen({
      projects: [summary(), summary({ id: 'project-2', name: 'Chopin Op. 28' })],
    });
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    const input = screen.getByRole('textbox', { name: 'Project name' });
    await user.clear(input);
    await user.type(input, 'Renamed');
    const otherMore = screen.getByRole('button', { name: 'More for Chopin Op. 28' });

    await user.click(otherMore);

    expect(props.onRename).toHaveBeenCalledTimes(1);
    expect(props.onRename).toHaveBeenCalledWith('project-1', 'Renamed');
    expect(otherMore).toHaveFocus();
    expect(
      screen.queryByRole('group', { name: 'More for Brahms Op. 118 No. 2' }),
    ).not.toBeInTheDocument();
  });

  it('caps the rename input at 200 characters and refuses an over-long name with a message', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Rename' }));

    const input = screen.getByRole('textbox', { name: 'Project name' });
    expect(input).toHaveAttribute('maxlength', '200');

    // Programmatic or pre-existing over-long values are still refused on commit.
    fireEvent.change(input, { target: { value: 'a'.repeat(201) } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(props.onRename).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/200/);
  });
});

describe('ProjectsScreen delete', () => {
  it('requires confirmation, announces the question as a labelled group, focuses Cancel, and returns focus to Delete on Cancel', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    const question = screen.getByRole('group', {
      name: 'Delete “Brahms Op. 118 No. 2”? This cannot be undone.',
    });
    expect(question).toBeInTheDocument();
    expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(props.onDelete).not.toHaveBeenCalled();

    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(props.onDelete).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
  });

  it('cancels only the Delete question on Escape and returns focus to Delete', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await user.keyboard('{Escape}');

    expect(props.onDelete).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'More for Brahms Op. 118 No. 2' })).toBeInTheDocument();
    expect(
      screen.queryByText('Delete “Brahms Op. 118 No. 2”? This cannot be undone.'),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toHaveFocus();
  });

  it('deletes on the confirming click', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    expect(props.onDelete).toHaveBeenCalledWith('project-1');
  });

  it('moves focus to the More button of the card that takes a deleted card’s place', async () => {
    const user = userEvent.setup();
    const a = summary({ id: 'project-1', name: 'First' });
    const b = summary({ id: 'project-2', name: 'Second' });
    const c = summary({ id: 'project-3', name: 'Third' });
    const { props, rerender } = renderScreen({ projects: [a, b, c] });

    await openMore(user, 'Second');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    expect(props.onDelete).toHaveBeenCalledWith('project-2');

    rerender(<ProjectsScreen {...props} projects={[a, c]} />);
    expect(screen.getByRole('button', { name: 'More for Third' })).toHaveFocus();
  });

  it('moves focus to the previous card’s More button when deleting the last card', async () => {
    const user = userEvent.setup();
    const a = summary({ id: 'project-1', name: 'First' });
    const b = summary({ id: 'project-2', name: 'Second' });
    const { props, rerender } = renderScreen({ projects: [a, b] });

    await openMore(user, 'Second');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    rerender(<ProjectsScreen {...props} projects={[a]} />);
    expect(screen.getByRole('button', { name: 'More for First' })).toHaveFocus();
  });

  it('moves focus to the My Projects heading when deleting the only card', async () => {
    const user = userEvent.setup();
    const only = summary({ id: 'project-1', name: 'Only' });
    const { props, rerender } = renderScreen({ projects: [only] });

    await openMore(user, 'Only');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    rerender(<ProjectsScreen {...props} projects={[]} />);
    expect(screen.getByRole('heading', { name: 'My Projects' })).toHaveFocus();
  });

  it('does not steal focus if the user moved elsewhere before an async delete finished', async () => {
    const user = userEvent.setup();
    const a = summary({ id: 'project-1', name: 'First' });
    const b = summary({ id: 'project-2', name: 'Second' });
    const { props, rerender } = renderScreen({
      projects: [a, b],
      createControl: <button type="button">+ New project</button>,
    });

    await openMore(user, 'First');
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    await user.click(screen.getByRole('button', { name: 'Delete' }));

    const newProject = screen.getByRole('button', { name: '+ New project' });
    await user.click(newProject);
    expect(newProject).toHaveFocus();

    rerender(<ProjectsScreen {...props} projects={[b]} />);
    expect(newProject).toHaveFocus();
  });
});

describe('ProjectsScreen review and visibility', () => {
  it('shows the review badge for a public project', () => {
    renderScreen({ projects: [summary({ publicationStatus: 'pending' })] });
    expect(screen.getByText('Pending review')).toBeInTheDocument();
  });

  it.each([
    ['published', 'Published'],
    ['rejected', 'Rejected'],
  ] as const)('shows the %s badge for a public project', (status, text) => {
    renderScreen({ projects: [summary({ publicationStatus: status })] });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('explains in the Published tooltip that the project is listed in the public gallery', () => {
    renderScreen({ projects: [summary({ publicationStatus: 'published' })] });
    const badge = screen.getByText('Published');
    expect(badge).toHaveAttribute('title', expect.stringMatching(/public gallery/i));
    expect(badge.getAttribute('title')).not.toMatch(/anyone who is given the project/i);
  });

  it('shows a Private tag instead of a review badge for a private project', () => {
    renderScreen({ projects: [summary({ visibility: 'private', publicationStatus: 'pending' })] });
    expect(screen.getByText('Private')).toBeInTheDocument();
    expect(screen.queryByText('Pending review')).not.toBeInTheDocument();
  });

  it('offers to make a public project private', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen();
    await openMore(user);
    await user.click(screen.getByRole('button', { name: 'Make private' }));
    expect(props.onSetVisibility).toHaveBeenCalledWith('project-1', 'private');
  });

  it('offers to make a private project public, noting review re-entry', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen({ projects: [summary({ visibility: 'private' })] });
    await openMore(user);
    const toggle = screen.getByRole('button', { name: 'Make public' });
    expect(toggle).toHaveAttribute('title', expect.stringMatching(/review again/));
    await user.click(toggle);
    expect(props.onSetVisibility).toHaveBeenCalledWith('project-1', 'public');
  });

  it('disables Rename and Delete while busy, even when the "More" disclosure is already open', async () => {
    const user = userEvent.setup();
    const { rerender, props } = renderScreen({ busy: false });
    await openMore(user);

    rerender(<ProjectsScreen {...props} busy />);
    expect(screen.getByRole('button', { name: 'Rename' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();

    // Armed delete confirm also stays disabled when busy flips true.
    rerender(<ProjectsScreen {...props} busy={false} />);
    await user.click(screen.getByRole('button', { name: 'Delete' }));
    rerender(<ProjectsScreen {...props} busy />);
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    // Open rename input also stays disabled when busy flips true.
    rerender(<ProjectsScreen {...props} busy={false} />);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Rename' }));
    rerender(<ProjectsScreen {...props} busy />);
    expect(screen.getByRole('textbox', { name: 'Project name' })).toBeDisabled();
  });

  it('disables the "More" disclosure trigger while a workspace pipeline runs', () => {
    // The toggle lives behind the disclosure (T111); a disabled trigger
    // cannot be opened to reach it.
    renderScreen({ busy: true });
    expect(screen.getByRole('button', { name: /^More/ })).toBeDisabled();
  });
});

describe('ProjectsScreen naming', () => {
  /** The row's naming control — the select that says how the project names its marks. */
  function namingControl(): HTMLSelectElement {
    return screen.getByRole('combobox', { name: 'Naming for Brahms Op. 118 No. 2' });
  }

  it('shows how the project names its marks, and offers all three modes', async () => {
    const user = userEvent.setup();
    renderScreen();
    await openMore(user);
    expect(namingControl()).toHaveValue('letters');
    expect(within(namingControl()).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'A, B, C',
      '1, 2, 3',
      'Bar numbers',
    ]);
  });

  it.each(['numbers', 'measures'] as const)(
    'reads the %s a project is kept in',
    async (naming) => {
      const user = userEvent.setup();
      renderScreen({ projects: [summary({ naming })] });
      await openMore(user);
      expect(namingControl()).toHaveValue(naming);
    },
  );

  it('commits the chosen mode for the row it belongs to', async () => {
    const user = userEvent.setup();
    const { props } = renderScreen({
      projects: [summary(), summary({ id: 'project-2', name: 'The other one' })],
    });
    await openMore(user);

    await user.selectOptions(namingControl(), 'measures');

    expect(props.onSetNaming).toHaveBeenCalledWith('project-1', 'measures');
  });

  it('disables the "More" disclosure trigger while a workspace pipeline runs', () => {
    // The naming select lives behind the disclosure (T111); a disabled
    // trigger cannot be opened to reach it.
    renderScreen({ busy: true });
    expect(screen.getByRole('button', { name: /^More/ })).toBeDisabled();
  });
});

describe('ProjectsScreen header (T114)', () => {
  it('shows a "My Projects" heading paired with the caller’s create control in one row', () => {
    renderScreen({ createControl: <button type="button">+ New project</button> });
    const heading = screen.getByRole('heading', { name: 'My Projects' });
    const trigger = screen.getByRole('button', { name: '+ New project' });
    expect(heading).toBeInTheDocument();
    expect(heading.parentElement).toContainElement(trigger);
  });

  it('shows the heading even with no create control supplied', () => {
    renderScreen();
    expect(screen.getByRole('heading', { name: 'My Projects' })).toBeInTheDocument();
  });
});

describe('ProjectsScreen empty state', () => {
  it('shows a single plain line, matching the gallery’s own empty state', () => {
    renderScreen({ projects: [] });
    expect(screen.getByText('No projects yet.')).toBeInTheDocument();
    // The page-level "My Projects" heading (T114) sits in the header row
    // above the grid regardless of state; the empty line itself still
    // carries no heading or call-to-action copy of its own.
    expect(screen.getByRole('heading', { name: 'My Projects' })).toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /submit/i })).not.toBeInTheDocument();
  });

  it('shows the plain empty line regardless of query text, for an owner with zero projects', () => {
    renderScreen({ projects: [], query: 'anything' });
    expect(screen.getByText('No projects yet.')).toBeInTheDocument();
    expect(screen.queryByText(/found\./)).not.toBeInTheDocument();
  });

  it('does not show the empty line before the first list read completes', () => {
    renderScreen({ projects: null });
    expect(screen.queryByText('No projects yet.')).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('shows only the error when the first list read fails', () => {
    renderScreen({
      projects: null,
      notice: 'Something went wrong reading the project list. Please reload.',
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong reading the project list.');
    expect(screen.queryByText('No projects yet.')).not.toBeInTheDocument();
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
  });

  it('keeps the last loaded list visible when a notice reports a failed re-read', () => {
    renderScreen({
      projects: [summary()],
      notice: 'Something went wrong reading the project list. Please reload.',
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong reading the project list.');
    expect(screen.getByText('Brahms Op. 118 No. 2')).toBeInTheDocument();
    expect(screen.queryByText('No projects yet.')).not.toBeInTheDocument();
  });
});

describe('ProjectsScreen search (T112)', () => {
  const brahms = summary();
  const chopin = summary({ id: 'project-2', name: 'Chopin Op. 28', recordingTitle: 'Chopin études' });

  it('shows no count line while the query is empty', () => {
    renderScreen({ projects: [brahms, chopin], query: '' });
    expect(screen.queryByText(/found\./)).not.toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('filters the grid by a project’s own name or its recording title, and reports the count', () => {
    renderScreen({ projects: [brahms, chopin], query: 'chopin' });
    expect(screen.getByText('1 project found for “chopin”.')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText('Chopin Op. 28')).toBeInTheDocument();
    expect(screen.queryByText('Brahms Op. 118 No. 2')).not.toBeInTheDocument();
  });

  it('reports a zero count, distinct from the "no projects at all" empty state, when nothing matches', () => {
    renderScreen({ projects: [brahms, chopin], query: 'nothing like this' });
    expect(screen.getByText('0 projects found for “nothing like this”.')).toBeInTheDocument();
    expect(screen.queryByText('No projects yet.')).not.toBeInTheDocument();
    expect(screen.queryByRole('listitem')).not.toBeInTheDocument();
  });
});
