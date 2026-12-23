import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const PRODUCTION_ORIGIN = 'https://rehearsal-marks-gold.vercel.app';

const vercelConfigUrl = resolve(process.cwd(), 'vercel.json');
const indexHtmlUrl = resolve(process.cwd(), 'index.html');
const publicDir = resolve(process.cwd(), 'public');

interface VercelRoute {
  src?: string;
  dest?: string;
  headers?: Record<string, string>;
  continue?: boolean;
  handle?: string;
}

interface VercelConfig {
  routes: VercelRoute[];
}

/**
 * What Vercel answers for a path, following its phases: the rules before
 * `filesystem` see every request, the rules after it only see paths with no
 * file, and the `hit` rules only see paths that found one. `headers` and
 * `rewrites` cannot say "only when the file exists", which is why the config
 * uses `routes`: a cached 404 would outlive the deploy that fixes it.
 */
function respond(config: VercelConfig, pathname: string, fileExists: boolean) {
  const headers = new Map<string, string>();
  let phase = 'start';
  let servedBy: string | null = fileExists ? pathname : null;
  for (const route of config.routes) {
    if (route.handle !== undefined) {
      phase = route.handle;
      continue;
    }
    if (phase === 'filesystem' && servedBy !== null) continue;
    if (phase === 'hit' && servedBy === null) continue;
    if (!new RegExp(`^${route.src}$`).test(pathname)) continue;
    for (const [key, value] of Object.entries(route.headers ?? {})) {
      headers.set(key.toLowerCase(), value);
    }
    if (route.dest !== undefined) servedBy = route.dest;
  }
  return { servedBy, headers };
}

function readMeta(doc: Document, attr: 'name' | 'property', key: string): string | null {
  return doc.querySelector(`meta[${attr}="${key}"]`)?.getAttribute('content') ?? null;
}

describe('vercel.json hosting rules', () => {
  const config = JSON.parse(readFileSync(vercelConfigUrl, 'utf8')) as VercelConfig;

  it('uses only the phases these tests model, in order', () => {
    const phases = config.routes.flatMap((route) => route.handle ?? []);
    expect(phases).toEqual(['filesystem', 'hit']);
    // Header rules must not end the match, or the file itself is never served.
    for (const route of config.routes.filter((r) => r.headers !== undefined)) {
      expect(route.continue, route.src).toBe(true);
    }
  });

  it('serves the app on every app route', () => {
    const appRoutes = [
      '/projects',
      '/projects/550e8400-e29b-41d4-a716-446655440000',
      '/projects/550e8400-e29b-41d4-a716-446655440000/markings',
      '/gallery/550e8400-e29b-41d4-a716-446655440000',
      '/privacy',
      '/terms',
      '/unknown-route',
      '/assets-guide',
    ];
    for (const route of appRoutes) {
      expect(respond(config, route, false).servedBy, route).toBe('/index.html');
    }
  });

  it('answers a missing /assets/ file or /favicon.ico with a 404, not the app', () => {
    for (const path of ['/assets/none.js', '/assets/nested/missing.css', '/assets/', '/favicon.ico']) {
      expect(respond(config, path, false).servedBy, path).toBeNull();
    }
  });

  it('caches real /assets/ files for good, and never a missing one or the HTML', () => {
    for (const path of ['/assets/index-abc123.js', '/assets/index-abc123.css']) {
      expect(respond(config, path, true).headers.get('cache-control'), path).toBe(
        'public, max-age=31536000, immutable',
      );
    }
    expect(respond(config, '/assets/none.js', false).headers.has('cache-control')).toBe(false);
    // HTML keeps Vercel's default revalidation header.
    expect(respond(config, '/index.html', true).headers.has('cache-control')).toBe(false);
    expect(respond(config, '/projects/x', false).headers.has('cache-control')).toBe(false);
  });

  it('sends the required security headers on every response with no wider CSP', () => {
    const responses: [string, boolean][] = [
      ['/', true],
      ['/projects/x', false],
      ['/assets/index-abc123.js', true],
      ['/assets/none.js', false],
      ['/robots.txt', true],
      ['/favicon.svg', true],
    ];
    for (const [path, fileExists] of responses) {
      const { headers } = respond(config, path, fileExists);
      expect(headers.get('content-security-policy'), path).toBe("frame-ancestors 'none'");
      expect(headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(headers.get('referrer-policy'), path).toBe('strict-origin-when-cross-origin');
    }
  });
});

describe('index.html metadata and icons', () => {
  const html = readFileSync(indexHtmlUrl, 'utf8');
  const doc = new DOMParser().parseFromString(html, 'text/html');

  it('links the SVG favicon and PNG touch icon', () => {
    const icon = doc.querySelector('link[rel="icon"]');
    expect(icon?.getAttribute('type')).toBe('image/svg+xml');
    expect(icon?.getAttribute('href')).toBe('/favicon.svg');

    const touchIcon = doc.querySelector('link[rel="apple-touch-icon"]');
    expect(touchIcon?.getAttribute('href')).toBe('/apple-touch-icon.png');
  });

  it('carries a description and Open Graph / Twitter link-preview tags', () => {
    const description = readMeta(doc, 'name', 'description');
    expect(description).toBeTruthy();
    expect(description).toMatch(/\.$/);

    expect(readMeta(doc, 'property', 'og:title')).toBe('Rehearsal Marks');
    expect(readMeta(doc, 'property', 'og:description')).toBe(description);
    expect(readMeta(doc, 'property', 'og:type')).toBe('website');
    expect(readMeta(doc, 'property', 'og:site_name')).toBe('Rehearsal Marks');
    expect(readMeta(doc, 'name', 'twitter:card')).toBe('summary_large_image');

    const ogImage = readMeta(doc, 'property', 'og:image');
    expect(ogImage).toBe(`${PRODUCTION_ORIGIN}/og-image.png`);
  });
});

describe('public static assets', () => {
  it('ships the icon, touch icon, preview image, and robots.txt', () => {
    for (const file of ['favicon.svg', 'apple-touch-icon.png', 'og-image.png', 'robots.txt']) {
      expect(existsSync(resolve(publicDir, file)), file).toBe(true);
    }
  });

  it('keeps favicon.svg as a boxed R drawn with paths on an opaque paper ground', () => {
    const svg = readFileSync(resolve(publicDir, 'favicon.svg'), 'utf8');
    expect(svg).toContain('viewBox="0 0 32 32"');
    expect(svg).toContain('#fcfcfa');
    expect(svg).toContain('#14161a');
    expect(svg).toMatch(/<path\b/);
    expect(svg).not.toMatch(/<text\b/);
  });

  it('allows crawling everywhere except /projects in robots.txt', () => {
    const robots = readFileSync(resolve(publicDir, 'robots.txt'), 'utf8');
    expect(robots).toMatch(/^User-agent:\s*\*$/m);
    expect(robots).toMatch(/^Allow:\s*\/$/m);
    expect(robots).toMatch(/^Disallow:\s*\/projects$/m);
  });
});
