import fs from 'node:fs';
import path from 'node:path';
import { claudeDir, claudeJsonPath, encodeDir, pathKey, relPath, trimSep, isDir, driveAvailable, expandPath } from './paths.js';
import { sessionCwd } from './sessions.js';
import { runningSessions, backupFile } from './cleanup.js';

// Where `input` points: a full path, or a name / relative path taken from the project's parent folder (a plain rename).
export function resolveTarget(from, input) {
  return trimSep(path.resolve(path.dirname(from), expandPath(input)));
}

// Where a path under `from` lands once `from` is `to`; null if it is not under `from`.
function moved(p, from, to) {
  const rel = relPath(p, from);
  return rel === null ? null : rel ? path.join(to, rel) : to;
}

// Session dirs of the project and of folders below it: {projDir, cwd, newProjDir, newCwd, sessions}.
// Identified by the cwd in their transcripts; a dir with none is the project's own if its name says so.
function affectedDirs(from, to) {
  const root = path.join(claudeDir(), 'projects');
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return []; }
  const out = [];
  for (const d of entries) {
    const projDir = path.join(root, d.name);
    const cwd = sessionCwd(projDir);
    if (cwd ? relPath(cwd, from) === null : d.name !== encodeDir(from)) continue;
    const newCwd = moved(cwd || from, from, to);
    let sessions = 0;
    try { sessions = fs.readdirSync(projDir).filter((n) => n.endsWith('.jsonl')).length; } catch { /* unreadable */ }
    out.push({ projDir, cwd: cwd || from, newProjDir: path.join(root, encodeDir(newCwd)), newCwd, sessions });
  }
  return out;
}

/**
 * Checks a move of project folder `dir` to `input` and lists what it touches.
 * @returns {{error:string}|{from:string,to:string,dirs:object[],sessions:number}}
 */
export function planMove(dir, input) {
  if (!input || !input.trim()) return { error: 'No destination given' };
  const from = trimSep(path.resolve(dir));
  const to = resolveTarget(from, input);
  if (!isDir(from)) return { error: `Folder not found: ${from}` };
  if (pathKey(from) === pathKey(to)) return { error: 'It is already there' };
  if (relPath(to, from) !== null) return { error: 'Cannot move a folder into itself' };
  if (fs.existsSync(to)) return { error: `Already exists: ${to}` };
  const parent = path.dirname(to);
  if (!isDir(parent) && !driveAvailable(parent)) return { error: `Drive not available: ${parent}` };
  const running = runningSessions();
  if (running.length) return { error: `Claude is running (${running.length} session(s)). Close it first.` };

  const dirs = affectedDirs(from, to);
  const targets = new Set();
  for (const d of dirs) {
    const same = pathKey(d.newProjDir) === pathKey(d.projDir);
    if (!same && (fs.existsSync(d.newProjDir) || targets.has(pathKey(d.newProjDir)))) {
      return { error: `Session dir already exists: ${path.basename(d.newProjDir)}` };
    }
    targets.add(pathKey(d.newProjDir));
  }
  return { from, to, dirs, sessions: dirs.reduce((n, d) => n + d.sessions, 0) };
}

// ---- executing ----

const CWD = /"cwd":("(?:[^"\\]|\\.)*")/g;

// Text of a transcript with every "cwd" under `from` pointed at `to`. Nothing else is touched.
function retarget(text, from, to) {
  return text.replace(CWD, (m, lit) => {
    let v;
    try { v = JSON.parse(lit); } catch { return m; }
    const p = typeof v === 'string' ? moved(v, from, to) : null;
    return p === null ? m : `"cwd":${JSON.stringify(p)}`;
  });
}

function* transcriptFiles(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* transcriptFiles(p);
    else if (e.name.endsWith('.jsonl')) yield p;
  }
}

// Replaces a file through a temp file, keeping its mode (~/.claude.json holds credentials) and times (session order).
function rewrite(file, text, st) {
  const tmp = `${file}.clodr-tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: st.mode });
    fs.chmodSync(tmp, st.mode);
    fs.utimesSync(tmp, st.atime, st.mtime);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* leftover temp file */ }
    throw e;
  }
}

const stripBom = (text) => (text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);

// A transcript that cannot be rewritten keeps a stale cwd, which only matters for display: carry on with the others.
function retargetTranscripts(projDir, from, to, failures) {
  for (const file of transcriptFiles(projDir)) {
    try {
      const st = fs.statSync(file);
      const text = fs.readFileSync(file, 'utf8');
      const out = retarget(text, from, to);
      if (out !== text) rewrite(file, out, st);
    } catch (e) { failures.push(`${file}: ${e.message}`); }
  }
}

// ~/.claude.json: project entries move to the new path, written with the slash style of the old key.
function retargetClaudeJson(from, to) {
  const file = claudeJsonPath();
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  const j = JSON.parse(stripBom(text));
  if (!j.projects || typeof j.projects !== 'object') return;
  const projects = {};
  const taken = new Set(Object.keys(j.projects).map(pathKey));
  let changed = false;
  for (const [key, value] of Object.entries(j.projects)) {
    let nk = moved(key, from, to);
    if (nk === null) { projects[key] = value; continue; }
    changed = true;
    if (key.includes('/') && !key.includes('\\')) nk = nk.replace(/\\/g, '/');
    if (!taken.has(pathKey(nk))) { projects[nk] = value; taken.add(pathKey(nk)); }      // an entry already there wins (the .bak keeps the other)
  }
  if (changed) rewrite(file, JSON.stringify({ ...j, projects }, null, 2), fs.statSync(file));
}

// history.jsonl: each prompt remembers the project it was typed in.
function retargetHistory(from, to) {
  const file = path.join(claudeDir(), 'history.jsonl');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  let changed = false;
  const lines = text.split('\n').map((line, i) => {
    if (!line.includes('"project"')) return line;
    let e;
    try { e = JSON.parse(i ? line : stripBom(line)); } catch { return line; }
    const p = typeof e.project === 'string' ? moved(e.project, from, to) : null;
    if (p === null) return line;
    changed = true;
    return JSON.stringify({ ...e, project: p });
  });
  if (changed) rewrite(file, lines.join('\n'), fs.statSync(file));
}

// Moves the folder itself. Across drives rename is impossible: copy, then delete the original.
// Returns {error} when nothing moved, {warning} when the copy is in place but the original could not be fully removed.
function moveFolder(from, to) {
  try { fs.renameSync(from, to); return {}; } catch (e) {
    if (e.code !== 'EXDEV') {
      const busy = ['EPERM', 'EBUSY', 'EACCES'].includes(e.code) ? ' (in use? close terminals / editors open in it, then retry)' : '';
      return { error: `Move failed: ${e.message}${busy}` };
    }
  }
  try { fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true }); } catch (e) {
    try { fs.rmSync(to, { recursive: true, force: true }); } catch { /* partial copy stays */ }
    return { error: `Copy failed, original untouched: ${e.message}` };
  }
  try { fs.rmSync(from, { recursive: true, force: true }); } catch (e) {
    return { warning: `Copied, but the old folder could not be fully removed: ${e.message}` };
  }
  return {};
}

/**
 * Runs a plan from planMove: moves the folder, then makes Claude follow it (transcripts, session dirs,
 * ~/.claude.json, history.jsonl). Refuses while Claude is running. Keeps one .bak of ~/.claude.json and history.jsonl.
 * @returns {{error?:string, failures:string[]}} error = nothing was changed; failures = steps that failed after the folder moved
 */
export function executeMove(plan, onProgress = () => {}) {
  const { from, to, dirs } = plan;
  const failures = [];
  const running = runningSessions();
  if (running.length) return { error: `Claude is running (${running.length} session(s)). Close it first.`, failures };
  if (fs.existsSync(to)) return { error: `Already exists: ${to}`, failures };
  try {
    backupFile(claudeJsonPath());
    backupFile(path.join(claudeDir(), 'history.jsonl'));
    fs.mkdirSync(path.dirname(to), { recursive: true });
  } catch (e) { return { error: `Nothing moved: ${e.message}`, failures }; }

  if (relPath(process.cwd(), from) !== null) process.chdir(path.dirname(from));   // a folder that is some process's cwd cannot be moved on Windows
  onProgress(`Moving ${path.basename(from)}`);
  const r = moveFolder(from, to);
  if (r.error) return { error: r.error, failures };
  if (r.warning) failures.push(r.warning);

  const step = (what, fn) => { try { fn(); } catch (e) { failures.push(`${what}: ${e.message}`); } };
  dirs.forEach((d, i) => {
    onProgress(`Updating sessions ${i + 1}/${dirs.length}`);
    // Rename first: it is what makes `claude --resume` find the sessions. Stale cwd values inside are cosmetic.
    let dir = d.projDir;
    step(`Sessions of ${d.cwd}`, () => {
      if (pathKey(d.projDir) !== pathKey(d.newProjDir)) fs.renameSync(d.projDir, d.newProjDir);
      dir = d.newProjDir;
    });
    step(`Transcripts of ${d.cwd}`, () => retargetTranscripts(dir, from, to, failures));
  });
  onProgress('Updating ~/.claude.json and history');
  step('~/.claude.json', () => retargetClaudeJson(from, to));
  step('history.jsonl', () => retargetHistory(from, to));
  return { failures };
}
