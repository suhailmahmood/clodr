import fs from 'node:fs';
import { WIN } from './platform.js';
import { runSync, launch } from './proc.js';

const SHELLS = /^(cmd|powershell|pwsh|bash|zsh|sh|fish|dash|ksh|tcsh|csh|nu|elvish)$/i;

const nameOf = (exe) => exe.split(/[\\/]/).pop().replace(/^-/, '').replace(/\.exe$/i, '');   // "-zsh" = login shell

// Is this shell only running a command or script (npm's shims, `sh -c`), rather than being the one the user types in?
function isWrapper(name, args) {
  if (/^cmd$/i.test(name)) return /(^|\s)\/c(\s|"|$)/i.test(args);
  if (/^(powershell|pwsh)$/i.test(name)) return /(^|\s)-(c|command|f|file|e|ec|encodedcommand)(\s|$)/i.test(args) && !/(^|\s)-noe\w*/i.test(args);
  return /^[^-+\s]/.test(args) || /^-[a-z]*c(\s|$)/.test(args);
}

/**
 * The shell clodr was started from: the nearest interactive one among its ancestors, else the environment's default.
 * @param {{exe:string, line:string}[]} ancestors nearest first; line = full command line
 */
export function pickShell(ancestors, { env = process.env, win = WIN } = {}) {
  for (const { exe, line } of ancestors) {
    const name = nameOf(exe);
    const args = line.replace(/^\s*("[^"]*"|\S+)\s*/, '');
    if (SHELLS.test(name) && !isWrapper(name, args)) return exe.replace(/^-/, '');
  }
  if (win) return (env.MSYSTEM && env.SHELL) || env.ComSpec || 'cmd.exe';   // MSYSTEM: Git Bash, whose process chain can be broken
  return env.SHELL || '/bin/sh';
}

// Windows: one PowerShell call walks up the tree. A "parent" younger than its child is a reused pid: stop there.
function windowsAncestors(pid) {
  const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
$id = ${pid}; $born = $null
for ($i = 0; $i -lt 12 -and $id; $i++) {
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
  if (-not $p -or ($born -and $p.CreationDate -gt $born)) { break }
  if ($i) { "$($p.ExecutablePath)\`t$($p.CommandLine -replace '\\s+', ' ')" }
  $born = $p.CreationDate; $id = $p.ParentProcessId
}`;
  const r = runSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]);
  return r.out.split(/\r?\n/).filter((l) => l.includes('\t')).map((l) => {
    const [exe, line] = l.split('\t');
    return { exe, line };
  });
}

function posixAncestors(pid) {
  const out = [];
  for (let id = pid; id > 1 && out.length < 12;) {
    const m = /^\s*(\d+)\s+(.*)/.exec(runSync('ps', ['-p', String(id), '-o', 'ppid=,args=']).out);
    if (!m) break;
    if (id !== pid) out.push({ exe: m[2].split(' ')[0], line: m[2] });
    id = Number(m[1]);
  }
  return out;
}

export const currentShell = () => pickShell(WIN ? windowsAncestors(process.pid) : posixAncestors(process.pid));

// A Microsoft Store app (PowerShell 7 can be one) must start through its alias: run by its real path it gets no package
// identity, and parts of it break (Get-CimInstance does). Uses the package's own alias folder, so a preview stays a preview.
// lstat: an alias is a reparse point that stat cannot follow.
export function storeAlias(exe, { env = process.env, exists = (p) => !!fs.lstatSync(p, { throwIfNoEntry: false }) } = {}) {
  const m = /\\WindowsApps\\([^\\_]+)_[^\\]*_([^\\_]+)\\(?:.*\\)?([^\\]+)$/i.exec(exe);   // <name>_<version>_<arch>__<publisher>
  if (!m || !env.LOCALAPPDATA) return exe;
  const alias = `${env.LOCALAPPDATA}\\Microsoft\\WindowsApps\\${m[1]}_${m[2]}\\${m[3]}`;
  return exists(alias) ? alias : exe;                    // alias turned off in Windows settings: the real path still mostly works
}

// Runs an interactive shell in dir. A program cannot change its parent shell's folder, so this is a nested shell.
// Resolves {code, error} when it exits.
export function launchShell(dir, shell) {
  return launch(storeAlias(shell), /^(powershell|pwsh)$/i.test(nameOf(shell)) ? ['-NoLogo'] : [], dir);
}
