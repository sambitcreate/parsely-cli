// Loaded before every test file, so that no test can reach the account of the person who runs it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configDir = mkdtempSync(join(tmpdir(), 'parsely-test-'));
process.on('exit', () => rmSync(configDir, { recursive: true, force: true }));

delete process.env.PARSELY_API_KEY;
process.env.PARSELY_DISABLE_KEYCHAIN = '1';
process.env.XDG_CONFIG_HOME = configDir;
process.env.PARSELY_API_URL = 'http://127.0.0.1:9';
