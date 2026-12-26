// PROTOTYPE: which order should the navbar's elements take? Four orders, switched by
// ?variant=A|B|C|D on the real gallery, with a fake session (?auth=in|long|out|restoring).
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
import App from '../../App';
import type { AuthController, AuthState } from '../../auth';
import type { ProjectsApi } from '../../projects/api';
import { authStateOf, initialSession } from './prototypeState';
import { Switcher } from './Switcher';

const listeners = new Set<(state: AuthState) => void>();
let state = authStateOf(initialSession);
function setAuth(next: AuthState) {
  state = next;
  listeners.forEach((listener) => listener(next));
}
const auth: AuthController = {
  getState: () => state,
  subscribe(listener) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  },
  signInWithGoogle: async () => setAuth(authStateOf('in')),
  signInWithGoogleInNewTab: async () => 'failed',
  signOut: async () => setAuth(authStateOf('out')),
  deleteAccount: async () => {},
  destroy() {},
};

const titles = [
  ['yt1', 'Brahms: Symphony No. 4 in E minor'],
  ['yt2', 'Beethoven: Symphony No. 9 "Choral"'],
  ['yt3', 'Dvořák: Cello Concerto in B minor'],
  ['yt4', 'Mahler: Symphony No. 5'],
  ['yt5', 'Schubert: String Quintet in C major'],
  ['yt6', 'Sibelius: Violin Concerto in D minor'],
];
const published = titles.map(([videoId, title], i) => ({
  id: `p${i}`,
  name: title,
  recordingTitle: title,
  videoId,
  duration: 2400 + i * 137,
  markerCount: 12,
  createdAt: 1_760_000_000_000 - i * 86_400_000,
  viewCount: 40 - i,
}));
const unavailable = () => Promise.reject(new Error('Not in the prototype.'));
const api = new Proxy({} as ProjectsApi, {
  get(_, key) {
    if (key === 'listMyProjects') return async () => [];
    if (key === 'listPublishedProjects') return async () => published;
    return unavailable;
  },
});

const router = createBrowserRouter([
  {
    path: '*',
    element: (
      <>
        <App authFactory={() => auth} projectsApiFactory={() => api} />
        <Switcher onSession={(session) => setAuth(authStateOf(session))} />
      </>
    ),
  },
]);
createRoot(document.getElementById('root')!).render(<RouterProvider router={router} />);
