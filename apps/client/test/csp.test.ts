import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_ROOT = path.resolve(__dirname, '..');

const EXPECTED_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https:; connect-src 'self' https: wss:; object-src 'none'; base-uri 'self'; form-action 'none'; frame-src 'none'";

function extractCspMeta(html: string): string | null {
  const match =
    /<meta\s+[^>]*http-equiv=["']Content-Security-Policy["'][^>]*content=["']([^"']+)["'][^>]*>/i.exec(
      html,
    ) ??
    /<meta\s+[^>]*content=["']([^"']+)["'][^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i.exec(
      html,
    );
  return match?.[1]?.trim() ?? null;
}

describe('Packaged Meta CSP invariant (§3.1)', () => {
  it('embeds exact strict Meta CSP in source apps/client/index.html', () => {
    const html = readFileSync(path.join(CLIENT_ROOT, 'index.html'), 'utf8');
    expect(extractCspMeta(html)).toBe(EXPECTED_CSP);
  });

  it('preserves exact strict Meta CSP in built apps/client/dist/index.html when built', () => {
    const distHtmlPath = path.join(CLIENT_ROOT, 'dist', 'index.html');
    if (!existsSync(distHtmlPath)) return;
    const html = readFileSync(distHtmlPath, 'utf8');
    const csp = extractCspMeta(html);
    expect(csp).toBe(EXPECTED_CSP);
    expect(csp).not.toContain('http:');
    expect(csp).not.toContain('ws:');
  });
});
