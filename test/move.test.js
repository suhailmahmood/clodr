import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, addSession, mkdirs, fakeTerm } from './helpers.js';
import { saveConfig } from '../src/config.js';
import { encodeDir, claudeJsonPath } from '../src/paths.js';
import { globalFolders, listSessions } from '../src/sessions.js';
import { planMove, executeMove } from '../src/move.js';
import { selectEntry } from '../src/ui/menu.js';

let sb;
before(() => { sb = sandbox(); saveConfig({ workspaces: [{ path: sb.root }], view: '' }); });
after(() => sb.cleanup());

const projDirOf = (d) => path.join(sb.claude, 'projects', encodeDir(d));
const read = (f) => fs.readFileSync(f, 'utf8');

// A project with a session, a session in a subfolder, a config entry and history lines; plus a prefix-sharing neighbour.
function setup(name) {
  const from = path.join(sb.root, name);
  const sub = path.join(from, 'sub');
  const twin = path.join(sb.root, `${name}-twin`);
  mkdirs(sub, twin);
  fs.writeFileSync(path.join(from, 'file.txt'), 'hello');
  addSession(sb.claude, from, { ageH: 2 });
  addSession(sb.claude, sub, { ageH: 3 });
  addSession(sb.claude, twin, { ageH: 4 });
  const key = (p) => p.replace(/\\/g, '/');
  fs.writeFileSync(claudeJsonPath(), JSON.stringify({ projects: { [key(from)]: { trust: 1 }, [key(sub)]: { trust: 2 }, [key(twin)]: { trust: 3 } } }, null, 2));
  const h = (p) => JSON.stringify({ display: 'hi', project: p, sessionId: 'a1' });
  fs.writeFileSync(path.join(sb.claude, 'history.jsonl'), `${h(from)}\n${h(twin)}\n${h(sub)}\n`);
  return { from, sub, twin };
}

test('planMove: refuses bad destinations', () => {
  const { from, twin } = setup('Plan');
  assert.match(planMove(from, '').error, /No destination/);
  assert.match(planMove(from, from).error, /already there/);
  assert.match(planMove(from, path.join(from, 'sub', 'in')).error, /into itself/);
  assert.match(planMove(from, twin).error, /Already exists/);
  assert.match(planMove(path.join(sb.root, 'nope'), 'x').error, /not found/);
  const ok = planMove(from, 'Plan-renamed');
  assert.equal(ok.to, path.join(sb.root, 'Plan-renamed'));   // a bare name stays in the same parent
  assert.equal(ok.sessions, 2);                              // the project's and the subfolder's, not the twin's
});

test('planMove: refuses a session dir that already exists, and while claude runs', () => {
  const { from } = setup('Clash');
  const to = path.join(sb.base, 'elsewhere', 'Clash');
  fs.mkdirSync(projDirOf(to), { recursive: true });
  assert.match(planMove(from, to).error, /Session dir already exists/);
  fs.rmSync(projDirOf(to), { recursive: true });

  const dir = path.join(sb.claude, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, cwd: from, sessionId: 's' }));
  assert.match(planMove(from, to).error, /Claude is running/);
  fs.rmSync(dir, { recursive: true });
});

test('executeMove: folder, session dirs, transcripts, config and history follow; neighbours stay', () => {
  const { from, sub, twin } = setup('Mover');
  const to = path.join(sb.base, 'new-home', 'Mover');
  const before = fs.statSync(path.join(projDirOf(from), 'a1.jsonl')).mtimeMs;
  const plan = planMove(from, to);
  assert.equal(plan.error, undefined);
  const res = executeMove(plan);
  assert.deepEqual(res, { failures: [] });

  assert.equal(fs.existsSync(from), false);
  assert.equal(read(path.join(to, 'file.txt')), 'hello');
  assert.equal(fs.existsSync(projDirOf(from)), false);
  assert.equal(fs.existsSync(projDirOf(sub)), false);
  const newSub = path.join(to, 'sub');
  assert.equal(listSessions(to).length, 1);
  assert.equal(listSessions(newSub).length, 1);
  assert.equal(fs.statSync(path.join(projDirOf(to), 'a1.jsonl')).mtimeMs, before);   // order of sessions is kept
  assert.ok(read(path.join(projDirOf(to), 'a1.jsonl')).includes(JSON.stringify(to)));
  assert.ok(read(path.join(projDirOf(newSub), 'a1.jsonl')).includes(JSON.stringify(newSub)));
  assert.equal(listSessions(twin).length, 1);                                         // prefix-sharing neighbour untouched

  const folders = globalFolders().map((f) => f.path);
  assert.ok(folders.includes(to) && folders.includes(newSub) && folders.includes(twin));
  assert.ok(!folders.includes(from));

  const cfg = JSON.parse(read(claudeJsonPath())).projects;
  assert.deepEqual(Object.keys(cfg).sort(), [to, newSub, twin].map((p) => p.replace(/\\/g, '/')).sort());
  assert.equal(cfg[to.replace(/\\/g, '/')].trust, 1);                                 // entry kept, slash style kept
  const hist = read(path.join(sb.claude, 'history.jsonl')).trim().split('\n').map((l) => JSON.parse(l).project);
  assert.deepEqual(hist, [to, twin, newSub]);
  assert.ok(fs.existsSync(`${claudeJsonPath()}.bak`) && fs.existsSync(path.join(sb.claude, 'history.jsonl.bak')));
});

test('executeMove: refuses while claude runs, changing nothing', () => {
  const { from } = setup('Busy');
  const plan = planMove(from, 'Busy-moved');
  const dir = path.join(sb.claude, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, cwd: from, sessionId: 's' }));
  assert.match(executeMove(plan).error, /Claude is running/);
  fs.rmSync(dir, { recursive: true });
  assert.equal(fs.existsSync(from), true);
  assert.equal(fs.existsSync(projDirOf(from)), true);
});

test('executeMove: cross-drive move falls back to copy and delete', (t) => {
  const { from } = setup('Cross');
  const plan = planMove(from, path.join(sb.base, 'other-drive', 'Cross'));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (a, b) => {
    if (a === from) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    return rename(a, b);
  });
  assert.deepEqual(executeMove(plan), { failures: [] });
  assert.equal(fs.existsSync(from), false);
  assert.equal(read(path.join(plan.to, 'file.txt')), 'hello');
  assert.equal(listSessions(plan.to).length, 1);
});

test('menu: m moves the selected project and lands on its new row', async () => {
  const { from } = setup('UiMove');
  const to = path.join(sb.root, 'UiMoved');
  const term = fakeTerm().type('UiMove').press('down', 'm').type('UiMoved').press('enter', 'y', 'ctrl-s');
  const sel = await selectEntry(term, { workspaces: [{ path: sb.root }], view: '' });
  assert.deepEqual(sel, { kind: 'settings' });
  assert.match(term.text, /Move to .*UiMoved\? \[y\/N\]/);
  assert.match(term.text, /Moved\. 2 Claude session\(s\) followed/);   // the project's and its subfolder's
  assert.equal(fs.existsSync(from), false);
  assert.equal(fs.existsSync(to), true);
  assert.equal(listSessions(to).length, 1);
});

test('executeMove: a BOM in ~/.claude.json and history.jsonl does not block the update', () => {
  const { from } = setup('Bom');
  fs.writeFileSync(claudeJsonPath(), `﻿${read(claudeJsonPath())}`);
  fs.writeFileSync(path.join(sb.claude, 'history.jsonl'), `﻿${read(path.join(sb.claude, 'history.jsonl'))}`);
  const plan = planMove(from, 'Bom-moved');
  assert.deepEqual(executeMove(plan), { failures: [] });
  assert.ok(Object.keys(JSON.parse(read(claudeJsonPath()).replace(/^﻿/, '')).projects).some((k) => k.endsWith('Bom-moved')));
  assert.ok(read(path.join(sb.claude, 'history.jsonl')).includes('Bom-moved'));
});

test('executeMove: a transcript that cannot be rewritten is reported, the session dir still follows', (t) => {
  const { from } = setup('Stubborn');
  const plan = planMove(from, 'Stubborn-moved');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (f, ...rest) => {
    if (String(f).endsWith('.jsonl.clodr-tmp')) throw new Error('locked');
    return write(f, ...rest);
  });
  const res = executeMove(plan);
  assert.equal(res.error, undefined);
  assert.ok(res.failures.some((m) => /locked/.test(m)));
  assert.equal(fs.existsSync(projDirOf(plan.to)), true);        // --resume still finds the sessions
  assert.equal(fs.existsSync(projDirOf(from)), false);
});

test('menu: Esc at the prompt and n at the confirmation move nothing', async () => {
  const { from } = setup('NoMove');
  const ui = () => selectEntry(term, { workspaces: [{ path: sb.root }], view: '' });
  let term = fakeTerm().type('NoMove').press('down', 'm', 'escape', 'ctrl-s');
  await ui();
  term = fakeTerm().type('NoMove').press('down', 'm').type('Elsewhere').press('enter', 'n', 'ctrl-s');
  await ui();
  assert.equal(fs.existsSync(from), true);
  assert.equal(fs.existsSync(path.join(sb.root, 'Elsewhere')), false);
});
