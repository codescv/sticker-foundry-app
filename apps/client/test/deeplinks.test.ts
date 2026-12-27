import { describe, expect, it } from 'vitest';
import { normalizeRelayOrigin, parsePairingUri } from '../src/native/deeplinks';

describe('sfpair:// pairing deep-link parser & HTTPS-only origin policy', () => {
  it('parses valid HTTPS sfpair:// URI and strips spaces/hyphens from 6-digit code', () => {
    const parsed = parsePairingUri(
      'sfpair://pair?url=https%3A%2F%2Frelay.example.com&code=483-920',
    );
    expect(parsed).toEqual({
      url: 'https://relay.example.com',
      host: 'relay.example.com',
      code: '483920',
    });
  });

  it('rejects plain http:// in release mode (allowLocalHttp omitted/false)', () => {
    expect(
      parsePairingUri('sfpair://pair?url=http%3A%2F%2Frelay.example.com&code=123456'),
    ).toBeNull();
    expect(
      parsePairingUri('sfpair://pair?url=http%3A%2F%2F127.0.0.1%3A8787&code=123456'),
    ).toBeNull();
  });

  it('allows http://127.0.0.1 only when allowLocalHttp is explicitly true', () => {
    expect(
      parsePairingUri('sfpair://pair?url=http%3A%2F%2F127.0.0.1%3A8787&code=123456', {
        allowLocalHttp: true,
      }),
    ).toEqual({
      url: 'http://127.0.0.1:8787',
      host: '127.0.0.1:8787',
      code: '123456',
    });
    // Non-loopback HTTP is STILL rejected even with allowLocalHttp: true
    expect(
      normalizeRelayOrigin('http://relay.example.com', { allowLocalHttp: true }),
    ).toBeNull();
  });

  it('rejects userinfo, non-root paths, query strings, and fragments inside url', () => {
    expect(normalizeRelayOrigin('https://user:pass@relay.example.com')).toBeNull();
    expect(normalizeRelayOrigin('https://relay.example.com/admin')).toBeNull();
    expect(normalizeRelayOrigin('https://relay.example.com/?x=1')).toBeNull();
    expect(normalizeRelayOrigin('https://relay.example.com/#frag')).toBeNull();
  });

  it('rejects malformed schemes, routes, or non-6-digit codes', () => {
    expect(parsePairingUri('https://relay.example.com/pair?code=123456')).toBeNull();
    expect(parsePairingUri('sfpair://other?url=https%3A%2F%2Frelay.example.com&code=123456')).toBeNull();
    expect(parsePairingUri('sfpair://pair?url=https%3A%2F%2Frelay.example.com&code=12345')).toBeNull();
    expect(parsePairingUri('sfpair://pair?url=https%3A%2F%2Frelay.example.com&code=abcdef')).toBeNull();
  });
});
