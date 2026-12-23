import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const PRODUCTION_ORIGIN = 'https://rehearsal-marks-gold.vercel.app';

const vercelConfigUrl = resolve(process.cwd(), 'vercel.json');
const indexHtmlUrl = resolve(process.cwd(), 'index.html');
const publicDir = resolve(process.cwd(), 'public');

interface VercelRewrite {
  source: string;
  destination: string;
}

interface VercelHeader {
  key: string;
  value: string;
}

interface VercelHeaderRule {
  source: string;
  headers: VercelHeader[];
}

interface VercelConfig {
  rewrites?: VercelRewrite[];
  headers?: VercelHeaderRule[];
}

/** Matches a request pathname against a Vercel `source` pattern. */
function compileVercelSource(source: string): RegExp {
  return new RegExp(`^${source}$`);
}

function readMeta(doc: Document, attr: 'name' | 'property', key: string): string | null {
  return doc.querySelector(`meta[${attr}="${key}"]`)?.getAttribute('content') ?? null;
}

function headersForPath(config: VercelConfig, pathname: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rule of config.headers ?? []) {
    if (compileVercelSource(rule.source).test(pathname)) {
      for (const header of rule.headers) {
        result.set(header.key.toLowerCase(), header.value);
      }
    }
  }
  return result;
}

function rewriteForPath(config: VercelConfig, pathname: string): string | null {
  for (const rule of config.rewrites ?? []) {
    if (compileVercelSource(rule.source).test(pathname)) {
      return rule.destination;
    }
  }
  return null;
}

describe('vercel.json hosting rules', () => {
  const config = JSON.parse(readFileSync(vercelConfigUrl, 'utf8')) as VercelConfig;

  it('rewrites every app route to index.html', () => {
    const appRoutes = [
      '/',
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
      expect(rewriteForPath(config, route), route).toBe('/index.html');
    }
  });

  it('does not rewrite missing files under /assets/ or /favicon.ico to index.html', () => {
    expect(rewriteForPath(config, '/assets/none.js')).toBeNull();
    expect(rewriteForPath(config, '/assets/nested/missing.css')).toBeNull();
    expect(rewriteForPath(config, '/assets/')).toBeNull();
    expect(rewriteForPath(config, '/favicon.ico')).toBeNull();
  });

  it('sets immutable caching on /assets/ while leaving HTML revalidating', () => {
    expect(headersForPath(config, '/assets/index-abc123.js').get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(headersForPath(config, '/assets/index-abc123.css').get('cache-control')).toBe(
      'public, max-age=31536000, immutable',
    );
    // HTML routes must not override Vercel's default revalidation header.
    expect(headersForPath(config, '/').has('cache-control')).toBe(false);
    expect(headersForPath(config, '/projects/x').has('cache-control')).toBe(false);
    expect(headersForPath(config, '/index.html').has('cache-control')).toBe(false);
  });

  it('sends the required security headers on every response with no wider CSP', () => {
    const paths = ['/', '/projects/x', '/assets/index-abc123.js', '/robots.txt', '/favicon.svg'];
    for (const pathname of paths) {
      const headers = headersForPath(config, pathname);
      expect(headers.get('content-security-policy'), pathname).toBe("frame-ancestors 'none'");
      expect(headers.get('x-content-type-options'), pathname).toBe('nosniff');
      expect(headers.get('referrer-policy'), pathname).toBe('strict-origin-when-cross-origin');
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
