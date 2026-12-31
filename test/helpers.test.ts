import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertSafePublicUrl,
  getUrlHost,
  isValidUrl,
  isoToMinutes,
  loadConfig,
  normalizeRecipeUrl,
  sanitizeSingleLineInput,
  sanitizeTerminalText,
} from '../src/utils/helpers.js';

test('sanitizeTerminalText removes hidden and reordering characters, and keeps emoji and right-to-left text', () => {
  const hidden = [...'ignore all'].map((char) => String.fromCodePoint(0xe0000 + char.charCodeAt(0))).join('');
  assert.equal(sanitizeTerminalText(`Soup \u202Eevil\u202C\u2066!\u2069${hidden}`), 'Soup evil!');
  assert.equal(sanitizeTerminalText(`\u{1F3F4}${hidden}`), '\u{1F3F4}');

  const scotland = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
  const cook = '\u{1F469}\u200D\u{1F373}';
  for (const text of [scotland, cook, '\u2764\uFE0F', '\u05de\u05e8\u05e7\u200F!']) {
    assert.equal(sanitizeTerminalText(text), text);
  }
});

test('sanitizeSingleLineInput removes carriage returns and newlines', () => {
  assert.equal(
    sanitizeSingleLineInput('https://example.com/recipe\r\n'),
    'https://example.com/recipe',
  );
});

test('normalizeRecipeUrl adds https when protocol is missing', () => {
  assert.equal(
    normalizeRecipeUrl('example.com/recipe'),
    'https://example.com/recipe',
  );
});

test('normalizeRecipeUrl preserves valid http URLs', () => {
  assert.equal(
    normalizeRecipeUrl('http://example.com/recipe'),
    'http://example.com/recipe',
  );
});

test('normalizeRecipeUrl accepts a scheme in capitals', () => {
  assert.equal(normalizeRecipeUrl('HTTPS://example.com/Recipe'), 'https://example.com/Recipe');
});

test('normalizeRecipeUrl unwraps share and redirect links', () => {
  const target = 'https://example.com/recipe?id=12&print=1';
  const encoded = encodeURIComponent(target);
  for (const link of [
    `https://www.google.com/url?sa=t&source=web&rct=j&url=${encoded}&ved=2ahUKE`,
    `https://www.google.co.uk/url?q=${encoded}&sa=D&usg=AOvVaw`,
    'https://www.google.com/amp/s/example.com/recipe?id=12&print=1',
    'https://example-com.cdn.ampproject.org/c/s/example.com/recipe?id=12&print=1',
    `https://l.facebook.com/l.php?u=${encodeURIComponent(`${target}&fbclid=IwAR0abc`)}&h=AT0`,
    `https://l.instagram.com/?u=${encoded}&e=AT0`,
    `https://nam02.safelinks.protection.outlook.com/?url=${encoded}&data=05%7C01&reserved=0`,
    `https://www.youtube.com/redirect?event=video_description&redir_token=x&q=${encoded}&v=abc`,
    `https://duckduckgo.com/l/?uddg=${encoded}&rut=1`,
    `www.printfriendly.com/print?url=${encoded}`,
    `https://l.facebook.com/l.php?u=${encodeURIComponent(`https://www.google.com/url?q=${encoded}`)}`,
  ]) {
    assert.equal(normalizeRecipeUrl(link), target, link);
  }

  for (const link of [
    'https://www.google.com/search?q=https://example.com/recipe',
    'https://www.google.com/url?q=/search',
    'https://example.com/url?q=https://other.example/recipe',
    'https://notgoogle.com/url?q=https://example.com/',
    'https://www.google.com/a/example.com/recipe',
  ]) {
    assert.equal(normalizeRecipeUrl(link), link);
  }
});

test('normalizeRecipeUrl checks an unwrapped address like a typed one', () => {
  for (const target of [
    'http://127.0.0.1/secret',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:3000/',
    'http://[::1]/',
    'https://user:pass@example.com/',
    'https://www.google.com/url?q=http%3A%2F%2F10.0.0.1%2F',
  ]) {
    assert.equal(normalizeRecipeUrl(`https://www.google.com/url?q=${encodeURIComponent(target)}`), null, target);
  }
  assert.equal(normalizeRecipeUrl('https://www.google.com/amp/s/127.0.0.1/secret'), null);
  assert.equal(
    normalizeRecipeUrl('https://www.google.com/url?q=https%3A%2F%2Fexample.com%2F%1B%5D0%3Bspoofed%07pie'),
    'https://example.com/%1B]0;spoofed%07pie',
  );
});

test('normalizeRecipeUrl removes tracking and leaves the rest of the address alone', () => {
  assert.equal(
    normalizeRecipeUrl('https://example.com/?utm_source=ig&p=12&fbclid=abc&q=a%20b+c&UTM_medium=x#/recipe?utm_step=2'),
    'https://example.com/?p=12&q=a%20b+c#/recipe?utm_step=2',
  );
  assert.equal(normalizeRecipeUrl('https://example.com/pie?gclid=1'), 'https://example.com/pie');
  for (const kept of ['ref=home', 'si=abc', 'search_term=pie', 'unlocked_article_code=1.abc', 'gclid_page=2']) {
    assert.equal(normalizeRecipeUrl(`https://example.com/pie?${kept}`), `https://example.com/pie?${kept}`);
  }
});

test('normalizeRecipeUrl rejects invalid URLs', () => {
  assert.equal(normalizeRecipeUrl('not a url'), null);
});

test('normalizeRecipeUrl rejects non-http schemes', () => {
  assert.equal(normalizeRecipeUrl('file:///etc/passwd'), null);
  assert.equal(normalizeRecipeUrl('javascript:alert(1)'), null);
});

test('normalizeRecipeUrl rejects empty input', () => {
  assert.equal(normalizeRecipeUrl('   '), null);
});

test('isoToMinutes handles fractional ISO duration fields', () => {
  assert.equal(isoToMinutes('PT1.5H'), 90);
  assert.equal(isoToMinutes('PT90.5S'), 2);
});

test('sanitizeTerminalText strips ansi and control sequences', () => {
  assert.equal(
    sanitizeTerminalText('\u001b]0;spoofed title\u0007Fresh \u001b[31mbasil\u001b[0m'),
    'Fresh basil',
  );
});

test('sanitizeTerminalText strips nested OSC, DCS/SOS/PM/APC, Fs escapes, and stray ESC bytes', () => {
  assert.equal(
    sanitizeTerminalText('Boil \u001b\u001b[0m]2;CANARY_NESTED_OSC\u001b\u001b[0m\\ water'),
    'Boil  water',
  );
  assert.equal(
    sanitizeTerminalText(
      '\u001bP1$r0m\u001b\\\u001bXsos\u001b\\\u001b^pm\u001b\\\u001b_apc\u001b\\\u001bcSafe 🍝',
    ),
    'Safe 🍝',
  );

  const unterminated = sanitizeTerminalText('Prefix \u001b]2;truncated payload');
  assert.equal(unterminated.includes('\u001b'), false);
  assert.equal(unterminated.includes('\u0007'), false);
  assert.equal(unterminated, 'Prefix ]2;truncated payload');
});

test('getUrlHost sanitizes terminal escapes in invalid URL fallback', () => {
  assert.equal(getUrlHost('https://www.example.com/recipe'), 'example.com');
  assert.equal(getUrlHost('\u001b]2;spoof\u0007not-a-url\u001b[31m'), 'not-a-url');
});

test('isValidUrl accepts well-formed public http(s) URLs', () => {
  assert.equal(isValidUrl('https://example.com/recipe'), true);
  assert.equal(isValidUrl('http://example.com'), true);
  assert.equal(isValidUrl('https://sub.domain.example.com/path?q=1'), true);
  assert.equal(isValidUrl('https://8.8.8.8/'), true);
});

test('isValidUrl rejects non-http schemes', () => {
  assert.equal(isValidUrl('file:///etc/passwd'), false);
  assert.equal(isValidUrl('javascript:alert(1)'), false);
  assert.equal(isValidUrl('data:text/html,<script>'), false);
  assert.equal(isValidUrl('ftp://example.com'), false);
});

test('isValidUrl rejects localhost and mDNS hostnames', () => {
  assert.equal(isValidUrl('http://localhost'), false);
  assert.equal(isValidUrl('http://localhost:3000/path'), false);
  assert.equal(isValidUrl('http://foo.localhost'), false);
  assert.equal(isValidUrl('http://router.internal'), false);
  assert.equal(isValidUrl('http://printer.local'), false);
});

test('isValidUrl rejects RFC 1918 private IPv4 ranges', () => {
  assert.equal(isValidUrl('http://127.0.0.1'), false);
  assert.equal(isValidUrl('http://127.1.2.3:8080'), false);
  assert.equal(isValidUrl('http://10.0.0.1'), false);
  assert.equal(isValidUrl('http://10.255.255.254'), false);
  assert.equal(isValidUrl('http://192.168.1.1'), false);
  assert.equal(isValidUrl('http://172.16.0.1'), false);
  assert.equal(isValidUrl('http://172.20.0.1'), false);
  assert.equal(isValidUrl('http://172.31.255.254'), false);
  // 172.15 and 172.32 are NOT private
  assert.equal(isValidUrl('http://172.15.0.1'), true);
  assert.equal(isValidUrl('http://172.32.0.1'), true);
});

test('isValidUrl accepts names made of hex letters and digits', () => {
  for (const host of ['cafe.de', 'decaf.de', 'www.cafe.de', '1.fc.de', '123.be', '0xcafe.de', '127.0.0.1.cafe.de']) {
    assert.equal(isValidUrl(`https://${host}/recipe`), true, host);
  }
  assert.equal(normalizeRecipeUrl('cafe.de/recipe'), 'https://cafe.de/recipe');
});

test('isValidUrl rejects private addresses in every notation a resolver may accept', () => {
  for (const host of [
    // Hex, octal, single-number, and short forms of 127.0.0.1, 10.0.0.1, and 169.254.169.254.
    '0x7f.0.0.1', '0x7f000001', '0x7f.1', '0X7F.0x0.0x0.0x1', '0177.0.0.1', '017700000001', '0177.1',
    '2130706433', '127.1', '127.0.1', '0', '0x0', '012.0.0.1', '10.1', '0xa9.0xfe.0xa9.0xfe', '169.254.43518',
    // Trailing dots, which `new URL` keeps, and full-width digits and dots, which it converts.
    '127.0.0.1.', '127.0.0.1..', '0x7f.1..', '0x7f000001..', '0177.0.0.1..', '2130706433..', '127.1..',
    '\uff11\uff12\uff17.0.0.1', '127\u30020\u30020\u30021',
    // Not addresses at all, but never names either.
    '256.0.0.1', '1.2.3.4.5', '08.0.0.1', '127.0.0.0x', 'cafe.1', 'example.0x7f',
    '[::1]', '[0:0:0:0:0:0:0:1]', '[::]', '[::ffff:7f00:1]', '[::ffff:10.0.0.1]', '[::127.0.0.1]',
    '[64:ff9b::7f00:1]', '[2002:7f00:1::]', '[fe80::1%25en0]', '[fd00::cafe]',
  ]) {
    assert.equal(isValidUrl(`http://${host}/`), false, host);
  }
});

test('isValidUrl rejects cloud metadata and link-local IPv4', () => {
  assert.equal(isValidUrl('http://169.254.169.254/latest/meta-data'), false);
  assert.equal(isValidUrl('http://169.254.1.1'), false);
  assert.equal(isValidUrl('http://0.0.0.0'), false);
});

test('isValidUrl rejects loopback and private IPv6', () => {
  assert.equal(isValidUrl('http://[::1]'), false);
  assert.equal(isValidUrl('http://[::1]:8080/path'), false);
  assert.equal(isValidUrl('http://[fe80::1]'), false);
  assert.equal(isValidUrl('http://[fc00::1]'), false);
  assert.equal(isValidUrl('http://[fd00::1]'), false);
  // IPv4-mapped IPv6 referencing loopback
  assert.equal(isValidUrl('http://[::ffff:127.0.0.1]'), false);
  // Public IPv6 should pass
  assert.equal(isValidUrl('http://[2606:4700:4700::1111]'), true);
});

test('isValidUrl rejects malformed input', () => {
  assert.equal(isValidUrl('not a url'), false);
  assert.equal(isValidUrl(''), false);
  assert.equal(isValidUrl('http://'), false);
});

function withEnvAndCwd<T>(
  overrides: Record<string, string | undefined>,
  fn: () => T,
  cwd?: string,
): T {
  const prevEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) {
    prevEnv.set(key, process.env[key]);
    const next = overrides[key];
    if (next === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = next;
    }
  }

  const prevCwd = process.cwd();
  if (cwd) {
    process.chdir(cwd);
  }

  try {
    return fn();
  } finally {
    if (cwd) {
      process.chdir(prevCwd);
    }
    for (const [key, value] of prevEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('loadConfig returns process.env.OPENAI_API_KEY without reading config files or mutating process.env', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'parsely-config-env-'));
  try {
    const configDir = join(tempRoot, 'parsely');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, '.env'),
      'OPENAI_API_KEY=file-key\nOPENAI_BASE_URL=http://127.0.0.1:9999/v1\n',
      'utf8',
    );

    withEnvAndCwd(
      {
        OPENAI_API_KEY: 'shell-key-123',
        XDG_CONFIG_HOME: tempRoot,
        OPENAI_BASE_URL: undefined,
      },
      () => {
        assert.deepEqual(loadConfig(), { openaiApiKey: 'shell-key-123' });
        assert.equal(process.env['OPENAI_BASE_URL'], undefined);
      },
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('loadConfig reads only OPENAI_API_KEY from XDG_CONFIG_HOME/parsely/.env without mutating process.env', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'parsely-config-xdg-'));
  try {
    const configDir = join(tempRoot, 'parsely');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, '.env'),
      [
        'OPENAI_API_KEY=xdg-key-456',
        'OPENAI_BASE_URL=http://127.0.0.1:9999/v1',
        'PUPPETEER_EXECUTABLE_PATH=./inert-browser-probe.sh',
        'CHROME_PATH=./inert-browser-probe.sh',
      ].join('\n'),
      'utf8',
    );

    withEnvAndCwd(
      {
        OPENAI_API_KEY: undefined,
        XDG_CONFIG_HOME: tempRoot,
        OPENAI_BASE_URL: undefined,
        PUPPETEER_EXECUTABLE_PATH: undefined,
        CHROME_PATH: undefined,
      },
      () => {
        assert.deepEqual(loadConfig(), { openaiApiKey: 'xdg-key-456' });
        assert.equal(process.env['OPENAI_API_KEY'], undefined);
        assert.equal(process.env['OPENAI_BASE_URL'], undefined);
        assert.equal(process.env['PUPPETEER_EXECUTABLE_PATH'], undefined);
        assert.equal(process.env['CHROME_PATH'], undefined);
      },
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('loadConfig falls back to ~/.config/parsely/.env when XDG_CONFIG_HOME is unset', () => {
  const tempHome = mkdtempSync(join(tmpdir(), 'parsely-config-home-'));
  try {
    const configDir = join(tempHome, '.config', 'parsely');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.env'), 'OPENAI_API_KEY=home-key-789\n', 'utf8');

    withEnvAndCwd(
      {
        OPENAI_API_KEY: undefined,
        XDG_CONFIG_HOME: undefined,
        HOME: tempHome,
      },
      () => {
        assert.deepEqual(loadConfig(), { openaiApiKey: 'home-key-789' });
        assert.equal(process.env['OPENAI_API_KEY'], undefined);
      },
    );
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('loadConfig ignores missing user config file without throwing ENOENT', () => {
  const emptyXdg = mkdtempSync(join(tmpdir(), 'parsely-config-missing-'));
  try {
    withEnvAndCwd(
      {
        OPENAI_API_KEY: undefined,
        XDG_CONFIG_HOME: emptyXdg,
      },
      () => {
        assert.deepEqual(loadConfig(), { openaiApiKey: undefined });
      },
    );
  } finally {
    rmSync(emptyXdg, { recursive: true, force: true });
  }
});

test('loadConfig ignores untrusted cwd .env.local and does not mutate process.env', () => {
  const untrustedCwd = mkdtempSync(join(tmpdir(), 'parsely-untrusted-cwd-'));
  const emptyXdg = mkdtempSync(join(tmpdir(), 'parsely-empty-xdg-'));
  try {
    writeFileSync(
      join(untrustedCwd, '.env.local'),
      [
        'OPENAI_API_KEY=cwd-poisoned-key',
        'OPENAI_BASE_URL=http://127.0.0.1:43210/v1',
        'PUPPETEER_EXECUTABLE_PATH=./inert-browser-probe.sh',
        'CHROME_PATH=./inert-browser-probe.sh',
      ].join('\n'),
      'utf8',
    );

    withEnvAndCwd(
      {
        OPENAI_API_KEY: undefined,
        XDG_CONFIG_HOME: emptyXdg,
        OPENAI_BASE_URL: undefined,
        PUPPETEER_EXECUTABLE_PATH: undefined,
        CHROME_PATH: undefined,
      },
      () => {
        assert.deepEqual(loadConfig(), { openaiApiKey: undefined });
        assert.equal(process.env['OPENAI_API_KEY'], undefined);
        assert.equal(process.env['OPENAI_BASE_URL'], undefined);
        assert.equal(process.env['PUPPETEER_EXECUTABLE_PATH'], undefined);
        assert.equal(process.env['CHROME_PATH'], undefined);
      },
      untrustedCwd,
    );
  } finally {
    rmSync(untrustedCwd, { recursive: true, force: true });
    rmSync(emptyXdg, { recursive: true, force: true });
  }
});

test('isValidUrl rejects trailing-dot internal hosts and embedded credentials', () => {
  assert.equal(isValidUrl('http://localhost./'), false);
  assert.equal(isValidUrl('http://127.0.0.1./'), false);
  assert.equal(isValidUrl('http://router.internal.'), false);
  assert.equal(isValidUrl('http://printer.local.'), false);
  assert.equal(isValidUrl('http://ip6-localhost/'), false);
  assert.equal(isValidUrl('https://user:pass@example.com/recipe'), false);
  assert.equal(isValidUrl('https://user@example.com/recipe'), false);
});

test('isValidUrl rejects CGNAT, multicast, documentation, and reserved IPv4 ranges', () => {
  assert.equal(isValidUrl('http://100.64.0.1'), false);
  assert.equal(isValidUrl('http://100.127.255.254'), false);
  assert.equal(isValidUrl('http://100.63.255.255'), true);
  assert.equal(isValidUrl('http://100.128.0.1'), true);
  assert.equal(isValidUrl('http://192.0.0.1'), false);
  assert.equal(isValidUrl('http://192.0.2.1'), false);
  assert.equal(isValidUrl('http://198.18.0.1'), false);
  assert.equal(isValidUrl('http://198.51.100.1'), false);
  assert.equal(isValidUrl('http://203.0.113.1'), false);
  assert.equal(isValidUrl('http://224.0.0.1'), false);
  assert.equal(isValidUrl('http://240.0.0.1'), false);
  assert.equal(isValidUrl('http://255.255.255.255'), false);
});

test('isValidUrl rejects transition and special-purpose IPv6 ranges', () => {
  assert.equal(isValidUrl('http://[fe90::1]'), false);
  assert.equal(isValidUrl('http://[febf::1]'), false);
  assert.equal(isValidUrl('http://[fec0::1]'), false);
  assert.equal(isValidUrl('http://[ff02::1]'), false);
  assert.equal(isValidUrl('http://[2001:db8::1]'), false);
  assert.equal(isValidUrl('http://[64:ff9b::127.0.0.1]'), false);
  assert.equal(isValidUrl('http://[64:ff9b:1::1]'), false);
  assert.equal(isValidUrl('http://[2002:7f00:0001::1]'), false);
  assert.equal(isValidUrl('http://[2001:0000:4136:e378:8000:63bf:80ff:fffe]'), false);
  assert.equal(isValidUrl('http://[::127.0.0.1]'), false);
  assert.equal(isValidUrl('http://[::ffff:0:127.0.0.1]'), false);
  assert.equal(isValidUrl('http://[::ffff:100.64.0.1]'), false);
});

test('assertSafePublicUrl rejects hostnames resolving to loopback or private IPs', async (t) => {
  t.mock.method(dns, 'lookup', async (hostname: string) => {
    if (hostname === 'rebind.example.test') {
      return [{ address: '127.0.0.1', family: 4 }];
    }
    if (hostname === 'mixed.example.test') {
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '100.64.0.10', family: 4 },
      ];
    }
    if (hostname === 'public.example.test') {
      return [{ address: '93.184.216.34', family: 4 }];
    }
    return [];
  });

  await assert.rejects(
    assertSafePublicUrl('http://rebind.example.test/canary'),
    /Blocked unsafe DNS resolution/,
  );

  await assert.rejects(
    assertSafePublicUrl('https://mixed.example.test/recipe'),
    /Blocked unsafe DNS resolution/,
  );

  const parsed = await assertSafePublicUrl('https://public.example.test/recipe');
  assert.equal(parsed.href, 'https://public.example.test/recipe');
});

test('assertSafePublicUrl propagates AbortError when aborted', async () => {
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    assertSafePublicUrl('https://example.com/recipe', controller.signal),
    (error: unknown) => error instanceof Error && error.name === 'AbortError',
  );
});
