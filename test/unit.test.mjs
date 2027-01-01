// Pure functions only: no browser, no network. Run with: bun test
import { describe, expect, test } from 'bun:test';
import { toRegExp } from '../match.mjs';
import { isLoopback, parseBlocklist, Policy } from '../policy.mjs';
import { normalizeUrl } from '../tab.mjs';
import { caFileFor, certText, networkReason, TlsGate } from '../tls-gate.mjs';
import { parseCOSM } from '../public/cosm2-parser.js';

describe('BLOODTERM_CA_FILE', () => {
  const has = (...files) => (f) => files.includes(f);
  const BREW = '/opt/homebrew/etc/ca-certificates/cert.pem', INTEL = '/usr/local/etc/ca-certificates/cert.pem', DEBIAN = '/etc/ssl/certs/ca-certificates.crt', FEDORA = '/etc/pki/tls/certs/ca-bundle.crt';
  test('unset: Homebrew\'s bundle on a Mac, nothing on Linux', () => {
    expect(caFileFor('', 'darwin', has(BREW, INTEL))).toBe(BREW);
    expect(caFileFor(undefined, 'darwin', has(INTEL))).toBe(INTEL);
    expect(caFileFor('', 'darwin', has('/etc/ssl/cert.pem'))).toBe('');
    expect(caFileFor('', 'linux', has(DEBIAN))).toBe('');
  });
  test('system: the first bundle that exists, or an error', () => {
    expect(caFileFor('system', 'linux', has(DEBIAN, FEDORA))).toBe(DEBIAN);
    expect(caFileFor('system', 'linux', has(FEDORA))).toBe(FEDORA);
    expect(caFileFor('system', 'darwin', has('/etc/ssl/cert.pem'))).toBe('/etc/ssl/cert.pem');
    expect(() => caFileFor('system', 'linux', has())).toThrow('no system CA bundle');
  });
  test('none and a path are taken as they are', () => {
    expect(caFileFor('none', 'darwin', has(BREW))).toBe('');
    expect(caFileFor('/my/ca.pem', 'linux', has())).toBe('/my/ca.pem');
    expect(new TlsGate({ caFile: 'none' }).status).toEqual({ enabled: false, relay: null, refused: 0 });
  });
  test('failures are told apart: trust or network', () => {
    expect(certText('a.test', 'CERT_HAS_EXPIRED')).toBe('Refused a.test: its certificate has expired (CERT_HAS_EXPIRED)');
    expect(networkReason('ECONNREFUSED')).toBe('ConnectionRefused');
    expect(networkReason('CERT_HAS_EXPIRED')).toBe('');
  });
});

test('addresses: https unless the host is local', () => {
  expect(normalizeUrl('example.com')).toBe('https://example.com/');
  expect(normalizeUrl('localhost:5173/x')).toBe('http://localhost:5173/x');
  expect(normalizeUrl('192.168.1.4')).toBe('http://192.168.1.4/');
  expect(normalizeUrl('nas.local')).toBe('http://nas.local/');
  expect(() => normalizeUrl('file:///etc/passwd')).toThrow('Only http and https');
});

test('blocklist: hosts, subdomains, local files and its own port', () => {
  const p = new Policy({ file: '', fixed: 'evil.test, *.ads.test', port: 7890 });
  for (const url of ['https://evil.test/', 'https://a.evil.test/', 'wss://x.ads.test/', 'file:///etc/passwd', 'http://localhost:7890/', 'http://[::1]:7890/', 'http://127.1:7890/']) expect(p.refuse(url)).not.toBe('');
  for (const url of ['https://notevil.test/', 'https://ads.test/', 'http://localhost:3000/']) expect(p.refuse(url)).toBe('');
  expect(() => parseBlocklist(['*'])).toThrow('cannot read');
  expect(isLoopback('app.localhost')).toBe(true);
  expect(isLoopback('localhost.evil.test')).toBe(false);
});

test('script matches', () => {
  expect(toRegExp('*://*.a.test/*').test('https://b.a.test/x')).toBe(true);
  expect(toRegExp('*://a.test/*').test('https://evil.test/?u=https://a.test/')).toBe(false);
});

test('COSM/2: a good wire is read, a bad one is an error', () => {
  expect(parseCOSM('win "Title"\n  t "Hello"\n  btn #i1 "[1] Go"').root.children.length).toBe(2);
  expect(() => parseCOSM('script "x"')).toThrow(SyntaxError);
});
