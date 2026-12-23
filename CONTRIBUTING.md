# Contributing a project

A project belongs to a signed-in user: one recording (a YouTube video), a
name, its movements, its markers, its naming, and its visibility. Contributing
happens entirely in the app — nothing to download, nothing to set up, no GitHub
account.

## Creating and marking a project

> **Playback is read-only; marking is not.** Reading and playing a published
> project on the public gallery never changes it (ADR-0003). Authoring a
> project's markings happens on its **Markings page** (ADR-0007): place a
> marker at the playhead, adjust its time, give it an alias, and lay out the
> movements. From your workspace, open the **More** menu (`⋯`) on the project
> card and choose **Markings**; on the player page, use the **Markings →** link
> beside the markers panel.

1. **Sign in with Google.** The only account the app ever asks for. Reading and
   playing published projects on the public gallery never requires an account;
   creating and editing projects does.
2. **Create a project in your workspace.** Open `/projects`, click **+ New
   project**, paste a YouTube link, and click **Create from link**. The app
   fetches the recording title once from YouTube, creates the project on the
   server, and opens its Markings page.
3. **Add your markings.** Play the recording and press `M` where a rehearsal
   mark goes by — the marker falls at the playhead. Adjust anything that landed
   early or late by nudging the active row with `[` and `]` (add `Shift` for a
   larger step) or typing a time. Choose how the project names its rehearsal
   marks using the **Naming** select inside **More** (`⋯`) on its workspace
   card.

## Visibility and review

Every project has a **visibility** — **public** or **private** — and there is
no separate submit step, no submission rate limit, and no one-project-per-recording
limit (ADR-0006):

- **Public (the default).** New projects start as public so their markings can
  reach other students on the public gallery after review. Each public project
  carries a **publication status**:
  - **Pending review** (`pending`): visible to you alone until a maintainer
    reviews it.
  - **Published** (`published`): listed on the public gallery at `/`, where
    anyone can read and play it without an account.
  - **Rejected** (`rejected`): visible to you alone; edit its name, markers, or
    movements to return it to review.
- **Private.** Visible to you alone and never reviewed. Switch a project between
  public and private at any time using **Make private** / **Make public** in
  the card's **More** menu (`⋯`). Making a private project public sends it
  through review.
- **Edits to a published project.** Changing a published public project's name,
  markers, or movements returns it to **Pending review** until a maintainer
  reviews the change.
- **Trusted user.** A user with at least three published public projects is a
  **trusted user**: their new public projects publish immediately, and their
  edits skip review.

Publish only markers you placed yourself on that exact recording: markers made
against one recording never transfer to another.
