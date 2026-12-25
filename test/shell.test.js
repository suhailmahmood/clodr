import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pickShell, launchShell, currentShell, storeAlias } from '../src/shell.js';

const p = (line, exe = line.split(' ')[0]) => ({ exe, line });
const win = (chain, env = {}) => pickShell(chain, { env, win: true });
const posix = (chain, env = {}) => pickShell(chain, { env, win: false });

test('pickShell: nearest interactive shell; shims and script runners are skipped', () => {
  const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const cmd = 'C:\\Windows\\System32\\cmd.exe';
  assert.equal(win([p(`"${pwsh}"`, pwsh), p('explorer.exe')]), pwsh);
  assert.equal(win([p(`${cmd} /d /s /c "clodr.cmd"`, cmd), p(`"${pwsh}" -NoLogo`, pwsh)]), pwsh);
  assert.equal(win([p(`${cmd} /k vars.bat`, cmd), p(`"${pwsh}"`, pwsh)]), cmd);
  assert.equal(win([p(`"${pwsh}" -noexit -command ". x.ps1"`, pwsh)]), pwsh);      // VS Code terminal
  assert.equal(win([p(`"${pwsh}" -File run.ps1`, pwsh), p(cmd)]), cmd);
  assert.equal(posix([p('npm exec clodr'), p('sh -c clodr'), p('-zsh')]), 'zsh');
  assert.equal(posix([p('sh /usr/bin/shim'), p('/usr/bin/fish')]), '/usr/bin/fish');
  assert.equal(posix([p('bash --init-file /x/shellIntegration.sh')]), 'bash');
});

test('pickShell: falls back to the environment', () => {
  assert.equal(win([], { ComSpec: 'C:\\cmd.exe' }), 'C:\\cmd.exe');
  assert.equal(win([], { ComSpec: 'C:\\cmd.exe', MSYSTEM: 'MINGW64', SHELL: 'C:\\Git\\usr\\bin\\bash.exe' }), 'C:\\Git\\usr\\bin\\bash.exe');
  assert.equal(posix([], { SHELL: '/bin/zsh' }), '/bin/zsh');
  assert.equal(posix([]), '/bin/sh');
});

test('storeAlias: a Store app runs through its package alias; anything else is left alone', () => {
  const env = { LOCALAPPDATA: 'C:\\L' };
  const exe = 'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.1.0_x64__8wekyb3d8bbwe\\pwsh.exe';
  const alias = 'C:\\L\\Microsoft\\WindowsApps\\Microsoft.PowerShell_8wekyb3d8bbwe\\pwsh.exe';
  assert.equal(storeAlias(exe, { env, exists: (p) => p === alias }), alias);
  assert.equal(storeAlias(exe, { env, exists: () => false }), exe);
  assert.equal(storeAlias(alias, { env, exists: () => true }), alias);
  for (const other of ['C:\\Program Files\\PowerShell\\7\\pwsh.exe', '/bin/zsh', 'zsh']) assert.equal(storeAlias(other, { env, exists: () => true }), other);
});

test('currentShell finds something; launchShell reports a missing shell or folder', async () => {
  assert.ok(currentShell());
  assert.match((await launchShell(os.tmpdir(), path.resolve('no-such-shell'))).error, /not found/);
  const gone = path.join(fs.realpathSync(os.tmpdir()), 'clodr-no-such-folder');
  assert.equal((await launchShell(gone, process.execPath)).error, `Folder not found: ${gone}`);
});
