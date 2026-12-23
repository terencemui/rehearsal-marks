/**
 * The privacy policy and terms (T26) — documents at their own routes since
 * T85. Static content, deliberately short, and written in the app's own
 * honest voice: the privacy promise is restated per ADR-0006 — projects live
 * on the server in your account, while public projects are public by
 * definition. Keep the facts in sync with the behavior they describe: fonts
 * in `index.html`, thumbnails in `src/ui/Thumbnail.tsx`, title lookup in
 * `src/youtube/title.ts`, the YouTube player in `src/audio/youtube.ts` and
 * `src/ui/useRecordingSession.ts`, the project rules and view counts in
 * `src/projects/` and `supabase/migrations/`, and account deletion in
 * `src/auth/`.
 */
import { pageTitle, useDocumentTitle } from './documentTitle';
import './legal.css';

/** The privacy policy: what the app holds, what it loads from third parties, and what is public. */
export function PrivacyPolicy() {
  useDocumentTitle(pageTitle('Privacy policy'));
  return (
    <section className="legal">
      <h1 tabIndex={-1}>Privacy policy</h1>
      <p className="legal-updated">Last updated: December 23, 2026</p>

      <h2>Your projects live on the server, in your account</h2>
      <p>
        Projects — your markers, aliases, movements, and the YouTube videos they're pinned to —
        live in your account on the server, and only you can change them. Creating and editing
        require signing in with Google; anonymous visitors can read and play published public
        projects without an account. When you sign in, your sign-in session is kept in browser
        storage so you stay signed in across reloads. Nothing project-shaped is stored there.
      </p>

      <h2>What is loaded from Google and YouTube</h2>
      <p>
        Several parts of the app contact Google or YouTube directly from your browser, under{' '}
        <a href="https://policies.google.com/privacy">Google's privacy policy</a>:
      </p>
      <ul>
        <li>
          <strong>Fonts.</strong> Every page loads its fonts (Public Sans and Source Serif 4) from
          Google Fonts (<code>fonts.googleapis.com</code> and <code>fonts.gstatic.com</code>).
        </li>
        <li>
          <strong>Thumbnails.</strong> The public gallery and My Projects load video thumbnails
          from YouTube's image host (<code>i.ytimg.com</code>).
        </li>
        <li>
          <strong>Title lookup.</strong> Creating a project sends the YouTube link to YouTube's
          public oEmbed endpoint (<code>www.youtube.com/oembed</code>) to read the recording title.
        </li>
        <li>
          <strong>Player load and playback.</strong> Opening a project loads YouTube's embedded
          player (<code>www.youtube.com/iframe_api</code>) and cues the video before you press
          Play. Playing the video streams it from YouTube. Your markers live in your project on
          the server — Google never sees them.
        </li>
      </ul>

      <h2>View counts</h2>
      <p>
        Opening a published public project's read-only page adds one to its view count, whether
        you are signed in or not, with no deduplication and no record of who opened it. Views are
        not counted when you open your own project or its Markings page. The count is never shown
        in the app; it is used only to sort the public gallery.
      </p>

      <h2>Public projects are public by definition</h2>
      <p>
        New projects are public by default, and a published public project is listed on the public
        gallery where anyone can read and play it. For most accounts, each new or edited public
        project sits as <strong>pending</strong> until a maintainer reviews it — then{' '}
        <strong>published</strong> or <strong>rejected</strong>. A <strong>trusted user</strong>{' '}
        (an account with at least three published public projects) publishes new public projects
        immediately, and edits to their published public projects skip review. Making a project
        private hides it from everyone but you and skips review.
      </p>

      <h2>Creating holds an account</h2>
      <p>
        Creating and editing a project requires signing in with Google. The app stores the name
        and email your Google account provides; your projects are linked to that account. A{' '}
        <strong>public project is public by definition</strong> — anyone can read and play it once
        published — though the public gallery does not display your name or email.
      </p>

      <h2>Deleting your account</h2>
      <p>
        You can delete your account from the app at any time, with the{' '}
        <strong>Delete account</strong> item in the account menu. Deleting removes your account
        and <strong>every project you've created</strong> — public or private — and it can't be
        undone.
      </p>

      <h2>Where the data lives</h2>
      <p>
        The server runs on Supabase, a hosted Postgres database. Your Google sign-in and your
        projects are held there, behind row-level security: anonymous readers see published
        public projects only, and only you can change your own.
      </p>

      <h2>Contact</h2>
      <p>
        Questions about this policy? Open an issue on the{' '}
        <a href="https://github.com/terencemui/rehearsal-marks">project's GitHub repository</a>.
      </p>
    </section>
  );
}

/** The terms: what the app is, what publishing means, and the honest limits. */
export function TermsOfService() {
  useDocumentTitle(pageTitle('Terms'));
  return (
    <section className="legal">
      <h1 tabIndex={-1}>Terms</h1>
      <p className="legal-updated">Last updated: December 23, 2026</p>

      <h2>What the app is</h2>
      <p>
        Rehearsal Marks is a practice tool: your projects live on the server in your account, and
        published public projects are readable by everyone. Using the app means accepting these
        terms.
      </p>

      <h2>Your projects are your responsibility</h2>
      <p>
        Your account and the projects in it are yours. A published public project can be read and
        played by anyone; a private one is visible only to you. Keep your account's access — the
        app can't restore a project you delete, and deleting your account removes every project
        you've created.
      </p>

      <h2>Public projects</h2>
      <p>
        When a project of yours is public, you confirm that you placed the markers yourself on
        the exact performance the project describes and that you're allowed to share them. A
        public project is linked to your account (your name and email are not shown in the public
        gallery), and deleting your account removes your projects.
      </p>

      <h2>Moderation</h2>
      <p>
        New and edited public projects sit as pending until a maintainer reviews them, unless you
        are a trusted user (with at least three published public projects), whose new public
        projects and edits publish without review. Private projects are never reviewed. The
        maintainer may reject a pending project or return a published one to pending, and may
        remove projects that break these terms.
      </p>

      <h2>No warranty</h2>
      <p>
        The app is provided as-is, without warranty of any kind. It may have bugs, and the server
        may be unavailable.
      </p>

      <h2>Changes</h2>
      <p>
        These terms may be updated as the app changes; the date above shows the latest revision.
      </p>

      <h2>Contact</h2>
      <p>
        Questions about these terms? Open an issue on the{' '}
        <a href="https://github.com/terencemui/rehearsal-marks">project's GitHub repository</a>.
      </p>
    </section>
  );
}
