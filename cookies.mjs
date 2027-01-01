// The cookie jar on disk. blood-browser applies the domain, path, expiry and Secure
// rules; this file only keeps what it holds between runs, with every attribute.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const dataDir = () => process.env.BLOODTERM_DATA_DIR || join(homedir(), '.local/share/bloodterm');
const KEEP = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'priority', 'partitionKey', 'sourceScheme', 'sourcePort'];
const live = (c) => c.expires === undefined || c.expires < 0 || c.expires > Date.now() / 1000;

export class CookieJar {
  #saved = ''; #timer; #blood; #job = Promise.resolve();
  constructor(file = join(dataDir(), 'cookies.json')) { this.file = file; }

  #read() {
    let text;
    try { text = readFileSync(this.file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    try {
      const { cookies } = JSON.parse(text);
      if (!Array.isArray(cookies)) throw Error('no cookie list');
      return cookies;
    } catch (e) {
      renameSync(this.file, this.file + '.bad');
      console.error(`${this.file} could not be read (${e.message}). It was moved to cookies.json.bad and the jar starts empty.`);
      return [];
    }
  }

  /** Puts the saved cookies into a browser that has just started. */
  async restore(blood) {
    this.#blood = null; // Nothing is saved until this is done, so an empty browser cannot erase the file.
    const cookies = this.#read().filter(live), put = (list) => blood.send('Storage.setCookies', { browserContextId: blood.context, cookies: list });
    if (cookies.length) await put(cookies).catch(async () => {
      for (const c of cookies) await put([c]).catch((e) => console.error(`Cookie ${c.name} for ${c.domain} was not restored: ${e.message}`));
    });
    this.#saved = '';
    this.#blood = blood;
  }

  /** Call when cookies may have changed. */
  touch(ms = 150) { this.#timer ??= setTimeout(() => { this.#timer = null; this.save().catch((e) => console.error('Cookies were not saved:', e.message)); }, ms); }

  save() { return (this.#job = this.#job.catch(() => {}).then(() => this.#save())); }
  async #save() {
    const blood = this.#blood;
    if (!blood) return;
    const got = (await blood.send('Storage.getCookies', { browserContextId: blood.context })).cookies;
    if (blood !== this.#blood) return;
    const cookies = got.filter(live).map((c) => Object.fromEntries(KEEP.filter((k) => c[k] !== undefined).map((k) => [k, c[k]])));
    const text = JSON.stringify({ version: 1, cookies }, null, 1) + '\n';
    if (text === this.#saved) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    // Written beside the old file and swapped in, so a crash never leaves half a jar.
    const next = `${this.file}.${process.pid}.tmp`;
    rmSync(next, { force: true });
    writeFileSync(next, text, { mode: 0o600, flag: 'wx' });
    renameSync(next, this.file);
    this.#saved = text;
  }
}
