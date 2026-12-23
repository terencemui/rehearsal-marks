import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CreateProject } from './CreateProject';

afterEach(() => {
  vi.useRealTimers();
});

function setup(props: Partial<React.ComponentProps<typeof CreateProject>> = {}) {
  const onLink = vi.fn();
  const view = render(<CreateProject onLink={onLink} linkError={null} {...props} />);
  return { onLink, ...view };
}

/** Opens the disclosure when the surface starts closed (no pending rejection). */
async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: '+ New project' }));
}

describe('CreateProject', () => {
  it('is closed by default, behind a "+ New project" trigger', () => {
    setup();

    const surface = screen.getByRole('region', { name: 'Create project' });
    expect(surface).toContainElement(screen.getByRole('button', { name: '+ New project' }));
    expect(screen.queryByLabelText(/paste a YouTube link/i)).not.toBeInTheDocument();
  });

  it('opens the form on the trigger, and Cancel closes it without creating anything', async () => {
    const user = userEvent.setup();
    const { onLink } = setup();

    await open(user);
    expect(screen.getByLabelText(/paste a YouTube link/i)).toBeInTheDocument();

    await user.type(screen.getByLabelText(/paste a YouTube link/i), 'https://youtu.be/dQw4w9WgXcQ');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByLabelText(/paste a YouTube link/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '+ New project' })).toBeInTheDocument();
    expect(onLink).not.toHaveBeenCalled();
  });

  it('marks the trigger as collapsed for assistive tech', () => {
    setup();

    expect(screen.getByRole('button', { name: '+ New project' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('retires the rejection on Cancel, so it does not spring back open on a remount', async () => {
    const user = userEvent.setup();
    const onLinkEdit = vi.fn();
    setup({ linkError: 'That link points at a playlist.', onLinkEdit });

    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onLinkEdit).toHaveBeenCalled();
  });

  it('opens by default when a rejection is already pending (e.g. after a tab switch)', () => {
    setup({ linkError: 'That link points at a playlist, not a single video.' });

    expect(screen.getByLabelText(/paste a YouTube link/i)).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(/playlist/);
  });

  it('offers the YouTube link input on the create surface', async () => {
    const user = userEvent.setup();
    setup();
    await open(user);

    const surface = screen.getByRole('region', { name: 'Create project' });
    expect(surface).toContainElement(screen.getByLabelText(/paste a YouTube link/i));
    expect(surface).toContainElement(screen.getByRole('button', { name: /create from link/i }));
    // The upload picker is gone: the link is the only input on the surface.
    expect(screen.queryByRole('button', { name: 'Create project' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /import/i })).not.toBeInTheDocument();
  });

  it('hands the pasted link to the YouTube pipeline verbatim', async () => {
    const user = userEvent.setup();
    const { onLink } = setup();
    await open(user);
    const url = 'https://youtu.be/dQw4w9WgXcQ?t=42';

    await user.type(screen.getByLabelText(/paste a YouTube link/i), url);
    await user.click(screen.getByRole('button', { name: /create from link/i }));

    // Normalization is the domain's job — the field must not pre-chew it.
    expect(onLink).toHaveBeenCalledWith(url);
  });

  it('submits on Enter, so pasting and hitting return works', async () => {
    const user = userEvent.setup();
    const { onLink } = setup();
    await open(user);

    await user.type(
      screen.getByLabelText(/paste a YouTube link/i),
      'https://youtu.be/dQw4w9WgXcQ{Enter}',
    );

    expect(onLink).toHaveBeenCalledWith('https://youtu.be/dQw4w9WgXcQ');
  });

  it('keeps the pasted text after a rejection, so the user can fix it', async () => {
    const user = userEvent.setup();
    const { rerender, onLink } = setup();
    await open(user);
    const field = screen.getByLabelText(/paste a YouTube link/i);

    await user.type(field, 'https://www.youtube.com/playlist?list=PLx');
    await user.click(screen.getByRole('button', { name: /create from link/i }));

    rerender(<CreateProject onLink={onLink} linkError="That link points at a playlist, not a single video." />);

    expect(screen.getByLabelText(/paste a YouTube link/i)).toHaveValue(
      'https://www.youtube.com/playlist?list=PLx',
    );
    expect(screen.getByRole('alert')).toHaveTextContent(/playlist/);
    expect(screen.getByLabelText(/paste a YouTube link/i)).toHaveAttribute('aria-invalid', 'true');
  });

  it('will not submit an empty or blank field', async () => {
    const user = userEvent.setup();
    const { onLink } = setup();
    await open(user);
    const submit = screen.getByRole('button', { name: /create from link/i });

    expect(submit).toBeDisabled();

    await user.type(screen.getByLabelText(/paste a YouTube link/i), '   ');

    expect(submit).toBeDisabled();
    expect(onLink).not.toHaveBeenCalled();
  });

  it('shows rejection guidance beside the field as an alert', () => {
    setup({ linkError: 'That link points at a playlist, not a single video.' });

    expect(screen.getByRole('alert')).toHaveTextContent(/playlist/);
    expect(screen.getByLabelText(/paste a YouTube link/i)).toHaveAttribute(
      'aria-invalid',
      'true',
    );
  });

  it('disables the link input and button while any pipeline runs', () => {
    setup({ linkError: 'That link points at a playlist.', busy: true });

    expect(screen.getByLabelText(/paste a YouTube link/i)).toBeDisabled();
    expect(screen.getByRole('button', { name: /create from link/i })).toBeDisabled();
  });

  it('reports progress while the link create runs', () => {
    const { rerender } = setup({ busy: true, creatingFromLink: true });

    expect(screen.getByRole('button', { name: 'Creating…' })).toBeInTheDocument();

    rerender(<CreateProject onLink={vi.fn()} linkError={null} busy creatingFromLink={false} />);

    expect(screen.getByRole('button', { name: /create from link/i })).toBeInTheDocument();
  });

  it('retires stale guidance once the rejected text is edited', async () => {
    const user = userEvent.setup();
    const onLinkEdit = vi.fn();
    setup({ linkError: 'That link points at a playlist.', onLinkEdit });

    await user.type(screen.getByLabelText(/paste a YouTube link/i), 'h');

    // The guidance describes what was submitted; the moment that text changes
    // it is describing something no longer on screen.
    expect(onLinkEdit).toHaveBeenCalled();
  });

  it('does not fire the edit callback when there is no guidance to retire', async () => {
    const user = userEvent.setup();
    const onLinkEdit = vi.fn();
    setup({ onLinkEdit });
    await open(user);

    await user.type(screen.getByLabelText(/paste a YouTube link/i), 'https://');

    expect(onLinkEdit).not.toHaveBeenCalled();
  });

  it('focuses the link field when opened and returns focus to + New project on Cancel', async () => {
    const user = userEvent.setup();
    setup();

    await open(user);
    expect(screen.getByLabelText(/paste a YouTube link/i)).toHaveFocus();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: '+ New project' })).toHaveFocus();
  });

  it('clears the published-project hint immediately when replaced with a video that has none', async () => {
    vi.useFakeTimers();
    const countPublished = vi.fn(async (videoId: string) => (videoId === 'aaaaaaaaaaa' ? 3 : 0));
    setup({ countPublished });

    fireEvent.click(screen.getByRole('button', { name: '+ New project' }));
    const input = screen.getByLabelText(/paste a YouTube link/i);

    fireEvent.change(input, { target: { value: 'https://youtu.be/aaaaaaaaaaa' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.getByText('3 published projects for this video')).toBeInTheDocument();

    // Clears immediately before the debounce for the new video even fires.
    fireEvent.change(input, { target: { value: 'https://youtu.be/bbbbbbbbbbb' } });
    expect(screen.queryByText(/published projects? for this video/)).not.toBeInTheDocument();

    // Stays cleared after the new video's zero count resolves.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(countPublished).toHaveBeenLastCalledWith('bbbbbbbbbbb');
    expect(screen.queryByText(/published projects? for this video/)).not.toBeInTheDocument();
  });

  it('removes the published-project hint when replaced with a video whose count read fails', async () => {
    vi.useFakeTimers();
    const countPublished = vi.fn(async (videoId: string) => {
      if (videoId === 'aaaaaaaaaaa') return 3;
      throw new Error('network error');
    });
    setup({ countPublished });

    fireEvent.click(screen.getByRole('button', { name: '+ New project' }));
    const input = screen.getByLabelText(/paste a YouTube link/i);

    fireEvent.change(input, { target: { value: 'https://youtu.be/aaaaaaaaaaa' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(screen.getByText('3 published projects for this video')).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'https://youtu.be/ccccccccccc' } });
    expect(screen.queryByText(/published projects? for this video/)).not.toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(countPublished).toHaveBeenLastCalledWith('ccccccccccc');
    expect(screen.queryByText(/published projects? for this video/)).not.toBeInTheDocument();
  });

  it('does not steal focus on mount when opened automatically for a pending rejection', () => {
    setup({ linkError: 'That link points at a playlist, not a single video.' });

    expect(screen.getByLabelText(/paste a YouTube link/i)).not.toHaveFocus();
  });
});
