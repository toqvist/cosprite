// Unit coverage for the Linux folder picker helper: tool selection, arguments, cancellation and
// missing-tool errors, exercised through real executable fixtures on PATH.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickFolderLinux } from '../server/picker.mjs';

describe.skipIf(process.platform === 'win32')('Linux folder picker', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-picker-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const fakePicker = (name) => {
    const bin = path.join(dir, name);
    fs.writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$@" > "$FAKE_PICKER_ARGS"
[ "$FAKE_PICKER_CANCEL" = "1" ] && exit 1
printf '%s\\n' "$FAKE_PICKER_CHOICE"
`);
    fs.chmodSync(bin, 0o755);
    return bin;
  };

  const envFor = (extra = {}) => ({
    PATH: dir,
    FAKE_PICKER_ARGS: path.join(dir, 'picked.args'),
    FAKE_PICKER_CHOICE: '',
    ...extra,
  });

  it('uses zenity with the starting folder and prompt, and trims the returned path', async () => {
    fakePicker('zenity');
    const r = await pickFolderLinux({
      start: '/tmp/start',
      prompt: 'Open a folder as a project',
      env: envFor({ FAKE_PICKER_CHOICE: '/tmp/Chosen/' }),
    });
    expect(r).toEqual({ path: '/tmp/Chosen' });
    expect(fs.readFileSync(path.join(dir, 'picked.args'), 'utf8').trim().split('\n')).toEqual([
      '--file-selection', '--directory', '--title=Open a folder as a project', '--filename=/tmp/start/',
    ]);
  });

  it('reports cancellation when the picker exits non-zero', async () => {
    fakePicker('zenity');
    const r = await pickFolderLinux({
      start: '/tmp',
      prompt: 'Where should the new project go?',
      env: envFor({ FAKE_PICKER_CHOICE: '/tmp/should-not-return', FAKE_PICKER_CANCEL: '1' }),
    });
    expect(r).toEqual({ canceled: true });
  });

  it('falls back to kdialog when zenity is not installed', async () => {
    fakePicker('kdialog');
    const r = await pickFolderLinux({
      start: '/tmp/start',
      prompt: 'Where should the new project go?',
      env: envFor({ FAKE_PICKER_CHOICE: '/tmp/Parent' }),
    });
    expect(r).toEqual({ path: '/tmp/Parent' });
    expect(fs.readFileSync(path.join(dir, 'picked.args'), 'utf8').trim().split('\n')).toEqual([
      '--title', 'Where should the new project go?', '--getexistingdirectory', '/tmp/start',
    ]);
  });

  it('keeps the filesystem root when stripping the trailing slash', async () => {
    fakePicker('zenity');
    const r = await pickFolderLinux({ start: '/', prompt: 'Choose a folder', env: envFor({ FAKE_PICKER_CHOICE: '/' }) });
    expect(r).toEqual({ path: '/' });
  });

  it('rejects with 501 when no executable picker is on PATH', async () => {
    fs.writeFileSync(path.join(dir, 'zenity'), '#!/bin/sh\n', { mode: 0o644 });
    const r = pickFolderLinux({ start: '/tmp', prompt: 'Choose a folder', env: envFor() });
    await expect(r).rejects.toMatchObject({ status: 501 });
    await expect(r).rejects.toThrow(/zenity or kdialog/);
  });
});
