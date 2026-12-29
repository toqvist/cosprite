// Native folder pickers on Linux desktops. Each desktop environment ships its own helper;
// try the common ones in order so a Linux install can pick folders without extra setup.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const dirArg = (dir) => (dir.endsWith('/') ? dir : dir + '/');

export const LINUX_PICKERS = [
  { bin: 'zenity', args: ({ start, prompt }) => ['--file-selection', '--directory', `--title=${prompt}`, `--filename=${dirArg(start)}`] },
  { bin: 'kdialog', args: ({ start, prompt }) => ['--title', prompt, '--getexistingdirectory', start] },
  { bin: 'yad', args: ({ start, prompt }) => ['--file-selection', '--directory', `--title=${prompt}`, `--filename=${dirArg(start)}`] },
  { bin: 'qarma', args: ({ start, prompt }) => ['--file-selection', '--directory', `--title=${prompt}`, `--filename=${dirArg(start)}`] },
];

function executableOnPath(bin, pathEnv = '') {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, bin);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      return file;
    } catch {}
  }
  return null;
}

/**
 * Pick a folder with the desktop's own dialog on Linux.
 * Resolves `{ path }` or `{ canceled: true }`; rejects with status 501 when no picker is installed.
 */
export function pickFolderLinux({ start, prompt = 'Choose a folder', env = process.env, timeout = 300000 } = {}) {
  let picker = null;
  for (const candidate of LINUX_PICKERS) {
    const file = executableOnPath(candidate.bin, env.PATH);
    if (file) { picker = { ...candidate, file }; break; }
  }
  if (!picker) {
    const err = new Error('No folder picker found on Linux; install zenity or kdialog, or type a path instead.');
    err.status = 501;
    return Promise.reject(err);
  }
  const args = picker.args({ start, prompt });
  return new Promise((resolve) => {
    execFile(picker.file, args, { env, timeout }, (err, out) => {
      if (err) return resolve({ canceled: true });
      const raw = String(out).trim();
      if (!raw) return resolve({ canceled: true });
      resolve({ path: raw === '/' ? '/' : raw.replace(/\/+$/, '') });
    });
  });
}
