// Files the person can edit: ~/.config/bloodterm. Written whole, private to this user, and
// read again when they change on disk.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const configDir = () => process.env.BLOODTERM_CONFIG_DIR || join(homedir(), '.config/bloodterm');

/** Writes beside the old file and swaps, so a crash never leaves half a file. */
export function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const next = `${file}.${process.pid}.tmp`;
  rmSync(next, { force: true });
  writeFileSync(next, text, { mode: 0o600, flag: 'wx' });
  chmodSync(next, 0o600);
  renameSync(next, file);
}
export const writeJson = (file, value) => writePrivate(file, JSON.stringify(value, null, 2) + '\n');
export function readText(file) { try { return readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
export function readJson(file, missing) {
  const text = readText(file);
  if (text === null) return missing;
  try { return JSON.parse(text); } catch (e) { throw Error(`${file}: ${e.message}`); }
}

// Asking for the times twice a second costs next to nothing, and unlike fs.watch it also
// notices files that an editor replaces, and folders that did not exist yet.
export function watch(files, changed, ms = 500) {
  const look = () => files().map((f) => { try { const s = statSync(f); return `${s.ino} ${s.mtimeMs} ${s.size}`; } catch { return '-'; } }).join('|');
  let was = look();
  const timer = setInterval(() => { const now = look(); if (now !== was) { was = now; changed(); } }, ms);
  timer.unref?.();
  return () => clearInterval(timer);
}
