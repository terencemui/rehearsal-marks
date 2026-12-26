// PROTOTYPE. Run from the repo root:
//   npx vite --config src/ui/navbar-prototype/vite.config.mjs
// Boots the real App with a fake session and gallery. The app's Navbar is swapped for
// PrototypeNavbar here, so no production file knows about the prototype.
// NAVBAR=real measures the shipped Navbar instead.
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

export default {
  root: here('.'),
  publicDir: here('../../../public'),
  cacheDir: here('../../../node_modules/.vite-navbar-prototype'),
  server: { port: Number(process.env.PORT ?? 5199), strictPort: true, allowedHosts: ['.ts.net'], fs: { allow: [here('../../..')] } },
  define: {
    'import.meta.env.VITE_SUPABASE_URL': '"https://example.supabase.co"',
    'import.meta.env.VITE_SUPABASE_ANON_KEY': '"prototype"',
  },
  plugins: [
    react(),
    {
      name: 'swap-navbar',
      enforce: 'pre',
      resolveId(source, importer) {
        if (process.env.NAVBAR === 'real') return null;
        return source === './ui/Navbar' && importer?.endsWith('/src/App.tsx')
          ? here('./PrototypeNavbar.tsx')
          : null;
      },
    },
  ],
};
