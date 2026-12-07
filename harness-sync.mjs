#!/usr/bin/env node
// harness-sync: share skills, MCP servers, subagents and slash commands between AI coding harnesses
// (Claude Code, Codex, OpenCode, Antigravity, and any tool with a ~/.<name>/skills folder).
//
//   node harness-sync.mjs sync [--dry-run]            one sync pass (the scheduled task runs this)
//   node harness-sync.mjs review                      page to approve items, pick modes, see compatibility
//   node harness-sync.mjs status                      pending items and synced counts
//   node harness-sync.mjs run <harness> [--with a,b] [-- args]   start a harness with its session items
//   node harness-sync.mjs project <dir> [--add a,b] [--remove a,b]  switch items on in one project folder
//   node harness-sync.mjs install-task | uninstall-task
//
// Modes, per item and per harness: always (installed globally), session (only via `run` or `project`),
// off. The original item stays where it was installed. Claude skills reach other harnesses as adapted
// copies (one shared cache, linked in); other skills are linked; agents, commands and MCP servers are
// converted. Nothing this tool did not write is changed or deleted. State lives in ~/.harness-sync.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const H = (...p) => path.join(HOME, ...p);
const SCRIPT = fileURLToPath(import.meta.url);
const REPO = path.dirname(SCRIPT);
const STATE_DIR = process.env.HARNESS_SYNC_HOME || H('.harness-sync');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const LOG_FILE = path.join(STATE_DIR, 'sync.log');
const LOCK_FILE = path.join(STATE_DIR, 'sync.lock');
const CACHE = path.join(STATE_DIR, 'adapted'); // adapted copies of Claude skills, shared by all other harnesses
const RUNTIME = path.join(CACHE, 'harness-sync-runtime.md');
const COPY_MARK = '.harness-sync.json';
const MARK = 'harness-sync:generated';
const DRY = process.argv.includes('--dry-run');
const AGY = H('.gemini', 'config');
const AGY_OWN = process.env.HARNESS_SYNC_AGY_PLUGIN || path.join(AGY, 'plugins', 'harness-sync'); // AGY plugin this tool writes skills.json, agents and rules into
// Skills that only work inside Claude (claude.ai tools, Claude Code hooks): blocked for other harnesses.
const CLAUDE_ONLY = new Set(['built-in-browser', 'chrome-browser', 'computer-use', 'docs', 'google-workspace',
  'import-memory', 'morning', 'web-artifacts-builder', 'academy-guide', 'git-guardrails-claude-code', 'caveman-stats']);
const MODES = ['always', 'session', 'off'];
const DEFAULT_MODE = { skill: 'always', agent: 'always', command: 'always', mcp: 'session' }; // MCP tools cost context
const TODAY = new Date().toISOString().slice(0, 10);

// ---------- small helpers ----------
const exists = (p) => { try { fs.statSync(p); return true; } catch { return false; } };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
const present = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
const read = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJSON = (p) => { const t = read(p); if (t == null) return null; try { return JSON.parse(stripJsonc(t)); } catch { return null; } };
const realpath = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const low = (s) => String(s).toLowerCase();
const hash = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 12);
const inside = (p, root) => norm(p).startsWith(norm(root) + path.sep);

function stripJsonc(t) { // JSON with comments and trailing commas -> JSON
  let out = '', inStr = false;
  t = t.replace(/^﻿/, '');
  for (let i = 0; i < t.length; i++) {
    const c = t[i], n = t[i + 1];
    if (inStr) { out += c; if (c === '\\') { out += n ?? ''; i++; } else if (c === '"') inStr = false; continue; }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { while (i < t.length && t[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') { const e = t.indexOf('*/', i + 2); i = e < 0 ? t.length : e + 1; continue; }
    out += c;
  }
  return out.replace(/,(\s*[}\]])/g, '$1'); // ponytail: also hits ",}" inside strings; never seen in configs
}

const lines = [];
function log(msg) {
  const l = `${new Date().toISOString().slice(0, 19)} ${DRY ? '[dry] ' : ''}${msg}`;
  lines.push(l); console.log(l);
}
let opencodeChanged = false;
function act(msg, fn) { // log an action; skip it in --dry-run
  log(msg);
  if (msg.startsWith('opencode')) opencodeChanged = true;
  if (DRY) return true;
  try { fn(); return true; } catch (e) { log(`  failed: ${e.message}`); return false; }
}
function run(cmd, args, input) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', input, windowsHide: true, timeout: 120000 });
  if (r.error || r.status !== 0) {
    const why = (r.stderr || r.stdout || r.error?.message || '').trim().split(/\r?\n/).pop();
    throw new Error(`${path.basename(cmd)} ${args.slice(0, 2).join(' ')}: ${why}`);
  }
  return r.stdout;
}
function which(name) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  const found = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  return found.find((f) => /\.exe$/i.test(f)) || (process.platform === 'win32' ? null : found[0]) || null;
}
function codexExe() { // the desktop app keeps codex.exe in a hash-named folder
  const base = H('AppData', 'Local', 'OpenAI', 'Codex', 'bin');
  const found = ls(base).map((d) => path.join(base, d, 'codex.exe')).filter(exists)
    .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return found[0] || which('codex');
}
function unlinkDir(p) { // remove a junction/symlink itself, never what it points at
  if (!isLink(p)) throw new Error(`refusing to remove ${p}: not a link`);
  try { fs.rmdirSync(p); } catch { fs.unlinkSync(p); }
}
// Delete a folder this tool owns. Links inside are unlinked first, so a delete never follows a junction
// into an original; only then is the remaining (link-free) tree removed.
function removeTree(dir, root) {
  if (!inside(dir, root)) throw new Error(`refusing to delete ${dir}: outside ${root}`);
  if (isLink(dir)) return unlinkDir(dir);
  const walk = (d) => { for (const n of ls(d)) { const p = path.join(d, n); if (isLink(p)) unlinkDir(p); else if (isDir(p)) walk(p); } };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}
function link(target, at) { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(target, at, 'junction'); }

// ---------- frontmatter / TOML ----------
function unquote(v) {
  if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } }
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}
function parseFM(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text || '');
  if (!m) return { fm: {}, body: text || '' };
  const fm = {}, rows = m[1].split(/\r?\n/);
  const indented = (r) => /^\s+\S/.test(r ?? '');
  for (let i = 0; i < rows.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(rows[i]);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^[|>][-+]?$/.test(v)) { // block scalar
      const buf = [];
      while (i + 1 < rows.length && (indented(rows[i + 1]) || !rows[i + 1].trim())) buf.push(rows[++i].trim());
      v = buf.join(v[0] === '>' ? ' ' : '\n').trim();
    } else if (v === '') { // list, nested map, or empty
      const buf = [];
      while (i + 1 < rows.length && indented(rows[i + 1])) buf.push(rows[++i].trim());
      v = buf.length && buf.every((b) => b.startsWith('- ')) ? buf.map((b) => unquote(b.slice(2).trim())) : buf.length ? { nested: buf } : '';
    } else { // plain or quoted scalar, possibly wrapped onto indented lines
      while (i + 1 < rows.length && indented(rows[i + 1]) && !/^\s*-\s/.test(rows[i + 1])) v += ' ' + rows[++i].trim();
      v = unquote(v);
    }
    fm[kv[1]] = v;
  }
  return { fm, body: text.slice(m[0].length) };
}
const fmOf = (file) => parseFM(read(file)).fm;
const yamlStr = (s) => JSON.stringify(String(s ?? '')); // JSON strings are valid YAML double-quoted strings

function tomlGet(text, key) { // string value of `key = "..." | """...""" | '...' | '''...'''`
  const m = new RegExp(`^${key}\\s*=\\s*("""|'''|"|')`, 'm').exec(text);
  if (!m) return '';
  const q = m[1];
  let i = m.index + m[0].length, s = '';
  if (q.length === 3 && text[i] === '\r') i++;
  if (q.length === 3 && text[i] === '\n') i++;
  for (; i < text.length; i++) {
    if (text.startsWith(q, i)) break;
    if (q[0] === '"' && text[i] === '\\') {
      const c = text[++i];
      s += { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' }[c] ?? c;
    } else s += text[i];
  }
  return s;
}
const tomlBasic = (s) => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n').replace(/\t/g, '\\t') + '"';
const tomlArr = (a) => '[' + a.map(tomlBasic).join(', ') + ']';
const tomlTable = (o) => '{' + Object.entries(o).map(([k, v]) => `${JSON.stringify(k)} = ${tomlBasic(v)}`).join(', ') + '}';
function tomlMulti(s) {
  s = s.endsWith('\n') ? s : s + '\n';
  return s.includes("'''") ? '"""\n' + s.replace(/\\/g, '\\\\').replace(/"""/g, '""\\"') + '"""' : "'''\n" + s + "'''";
}
const toAgyArgs = (b) => b.replace(/\$ARGUMENTS/g, '{{args}}').replace(/!`([^`\n]+)`/g, '!{$1}');
const fromAgyArgs = (b) => b.replace(/\{\{args\}\}/g, '$ARGUMENTS').replace(/!\{([^}\n]+)\}/g, '!`$1`');

// ---------- state, decisions, modes ----------
let state;
function loadState() {
  return Object.assign({ version: 2, baselined: false, decisions: {}, owned: {}, moved: {}, projects: {}, harnesses: [] }, readJSON(STATE_FILE) || {});
}
function saveState() {
  if (DRY) return;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 1));
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}
const own = (h, kind, name) => state.owned[`${h}|${kind}|${low(name)}`];
const setOwn = (h, kind, name, v) => {
  if (DRY) return;
  const k = `${h}|${kind}|${low(name)}`;
  if (v) state.owned[k] = v; else delete state.owned[k];
};
const ownedNames = (h, kind) => Object.keys(state.owned).filter((k) => k.startsWith(`${h}|${kind}|`)).map((k) => k.split('|')[2]);

// Items from Claude, and anything that shows up after the first run, are approved automatically.
// What other harnesses already had on the first run, and agents with tool limits, wait for review.
const seenKeys = new Set();
function decision(kind, item, forcePending = false) {
  const key = `${kind}:${low(item.name)}`;
  seenKeys.add(key);
  let d = state.decisions[key];
  if (!d) {
    const auto = (item.from === 'claude' || state.baselined) && !forcePending;
    d = { status: auto ? 'approved' : 'pending', since: TODAY };
    if (!DRY) state.decisions[key] = d;
    if (!auto) log(`${kind} ${item.name} (from ${item.from}) waits for review`);
  }
  Object.assign(d, { kind, name: item.name, from: item.from, desc: String(item.desc || '').slice(0, 500), note: item.note || '' });
  if (item.envKeys?.length) d.envKeys = item.envKeys;
  return d;
}
const modeFor = (d, h) => d.harness?.[h] || d.mode || DEFAULT_MODE[d.kind] || 'always';
function setCompat(d, h, level, reason) { // level: ok | warn | block
  if (DRY) return;
  d.compat ||= {};
  if (level === 'ok') delete d.compat[h]; else d.compat[h] = { level, reason };
}
// Should this item be installed globally in harness h?
const deployed = (d, h) => d.status === 'approved' && modeFor(d, h) === 'always' && d.compat?.[h]?.level !== 'block';

// ---------- compatibility checks ----------
const CLAUDE_TOOL_RE = /\b(AskUserQuestion|TodoWrite|TaskCreate|EnterPlanMode|ExitPlanMode|subagent_type|CLAUDE_PLUGIN_ROOT|CLAUDE_SKILL_DIR|claude\.ai|mcp__\w+)/g;
function claudeRefs(text) {
  return [...new Set((String(text).match(CLAUDE_TOOL_RE) || []).map((s) => (s.startsWith('mcp__') ? 'Claude MCP tool names' : s)))].slice(0, 6);
}

// ---------- where each harness keeps things ----------
const has = {
  claude: isDir(H('.claude')),
  codex: isDir(H('.codex')),
  opencode: isDir(H('.config', 'opencode')),
  agy: isDir(AGY),
};

function claudePlugins() {
  const installed = readJSON(H('.claude', 'plugins', 'installed_plugins.json'))?.plugins || {};
  const enabled = readJSON(H('.claude', 'settings.json'))?.enabledPlugins || {};
  return Object.keys(installed).filter((id) => enabled[id] === true)
    .map((id) => ({ id, root: installed[id]?.[0]?.installPath }))
    .filter((p) => p.root && isDir(p.root))
    .map((p) => ({ ...p, manifest: readJSON(path.join(p.root, '.claude-plugin', 'plugin.json')) || {} }));
}
function pluginPaths(p, key, def) { // default folder plus any extra paths the manifest lists
  const v = p.manifest[key];
  const extra = Array.isArray(v) ? v : typeof v === 'string' ? [v] : [];
  return [...new Set([def, ...extra].map((x) => path.resolve(p.root, x)))];
}
function opencodePluginSkills() { // "superpowers@git+https://..." or "github:owner/name" -> Claude plugin of that name
  const cfg = readJSON(H('.config', 'opencode', 'opencode.jsonc')) || {};
  const specs = cfg.plugins || cfg.plugin || [];
  const names = new Set(specs.filter((s) => typeof s === 'string').map((s) => low(s.replace(/^github:[^/]+\//, '').split('@')[0])));
  return claudePlugins().filter((p) => names.has(low(p.id.split('@')[0])))
    .flatMap((p) => pluginPaths(p, 'skills', 'skills').flatMap(skillsUnder).map((d) => path.basename(d)));
}
function agyPlugins() {
  const cfg = readJSON(path.join(AGY, 'config.json'))?.plugins || {};
  return ls(path.join(AGY, 'plugins')).filter((n) => cfg[n]?.enabled !== false)
    .map((n) => path.join(AGY, 'plugins', n)).filter(isDir);
}

// ================= SKILLS =================
// Real skill folders only: links and this tool's adapted copies are never treated as originals.
const skillDirsIn = (dir) => ls(dir).filter((n) => !n.startsWith('.')).map((n) => path.join(dir, n))
  .filter((p) => !isLink(p) && exists(path.join(p, 'SKILL.md')) && !exists(path.join(p, COPY_MARK)));
const visibleSkills = (dir) => ls(dir).filter((n) => !n.startsWith('.') && exists(path.join(dir, n, 'SKILL.md')));
const skillsUnder = (p) => (exists(path.join(p, 'SKILL.md')) ? [p] : skillDirsIn(p));

function skillHarnesses() { // harnesses that get skills as links in their own folder
  const list = [];
  if (has.claude) list.push({ name: 'claude', own: H('.claude', 'skills'), reads: [H('.claude', 'skills')] });
  if (has.codex) list.push({ name: 'codex', own: H('.codex', 'skills'), reads: [H('.codex', 'skills'), H('.codex', 'skills', '.system'), H('.agents', 'skills')] });
  if (has.opencode) list.push({ name: 'opencode', own: H('.config', 'opencode', 'skills'),
    reads: [H('.config', 'opencode', 'skills'), H('.claude', 'skills'), H('.agents', 'skills')] });
  // Any other tool with ~/.<name>/skills or ~/.config/<name>/skills: assumed to read only that folder.
  const known = new Set([...list.map((h) => h.own), H('.agents', 'skills'), path.join(AGY, 'skills')].map(norm));
  for (const base of [HOME, H('.config')]) {
    for (const n of ls(base)) {
      if (base === HOME && !n.startsWith('.')) continue;
      const dir = path.join(base, n, 'skills');
      if (!known.has(norm(dir)) && isDir(dir) && !isLink(dir) && !inside(dir, STATE_DIR) && norm(dir) !== norm(path.join(STATE_DIR, 'skills'))) {
        list.push({ name: n.replace(/^\./, ''), own: dir, reads: [dir] });
      }
    }
  }
  return list;
}

function skillOrigins(harnesses) { // real skill folders, in precedence order (first name wins)
  const out = [];
  const add = (from, dirs) => {
    for (const dir of dirs) {
      const text = read(path.join(dir, 'SKILL.md')) || '';
      out.push({ name: path.basename(dir), dir, from, desc: parseFM(text).fm.description, refs: claudeRefs(text) });
    }
  };
  if (has.claude) {
    add('claude', skillDirsIn(H('.claude', 'skills')));
    for (const d of ls(H('.claude', 'skills', 'synced'))) add('claude', skillDirsIn(H('.claude', 'skills', 'synced', d)));
    for (const p of claudePlugins()) add('claude', pluginPaths(p, 'skills', 'skills').flatMap(skillsUnder));
  }
  add('agents', skillDirsIn(H('.agents', 'skills')));
  for (const h of harnesses) if (h.name !== 'claude') add(h.name, skillDirsIn(h.own));
  if (has.agy) {
    add('agy', skillDirsIn(path.join(AGY, 'skills')));
    for (const p of agyPlugins()) add('agy', skillDirsIn(path.join(p, 'skills')));
  }
  return out;
}
function chooseSkills() {
  const harnesses = skillHarnesses();
  const origins = skillOrigins(harnesses);
  const chosen = new Map();
  for (const s of origins) if (!chosen.has(low(s.name))) chosen.set(low(s.name), s);
  return { harnesses, origins, chosen };
}

function skillCompat(s, h) {
  if (h === 'claude' || s.from !== 'claude') return ['ok'];
  if (CLAUDE_ONLY.has(low(s.name))) return ['block', 'needs claude.ai or Claude Code features'];
  if (s.refs.length) return ['warn', `mentions Claude tools (${s.refs.join(', ')}); the copy points to runtime mappings`];
  return ['ok'];
}

// Adapted copy of a Claude skill: current files plus one line pointing at the runtime mappings.
// Refreshed whenever the original changes; shared by every non-Claude harness through links.
const sigMemo = new Map();
function treeSig(dir) {
  if (sigMemo.has(dir)) return sigMemo.get(dir);
  const parts = [];
  const walk = (d, rel) => {
    for (const n of ls(d).sort()) {
      const p = path.join(d, n);
      let st; try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, rel + n + '/');
      else parts.push(`${rel}${n}:${st.size}:${Math.round(st.mtimeMs)}`);
    }
  };
  walk(dir, '');
  const sig = hash(parts);
  sigMemo.set(dir, sig);
  return sig;
}
function ensureRuntime() {
  const text = read(path.join(REPO, 'runtime-mappings.md'));
  if (text && read(RUNTIME) !== text && !DRY) { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(RUNTIME, text); }
}
const cacheUsed = new Set();
function adapted(s) {
  const dir = path.join(CACHE, s.name);
  cacheUsed.add(low(s.name));
  const sig = treeSig(s.dir);
  const mark = readJSON(path.join(dir, COPY_MARK));
  if (mark?.sig === sig && norm(mark.src) === norm(s.dir) && exists(path.join(dir, 'SKILL.md'))) return dir;
  act(`cache: ${mark ? 'refresh' : 'create'} adapted copy of ${s.name}`, () => {
    if (present(dir)) removeTree(dir, CACHE);
    fs.cpSync(s.dir, dir, { recursive: true, dereference: true });
    const f = path.join(dir, 'SKILL.md');
    const text = read(f);
    const note = `\n> **Running outside Claude Code?** Read the runtime mappings at \`${RUNTIME}\` before following steps that ` +
      'mention Claude tools, paths, agents or plugins. (Adapted copy made by harness-sync; edit the original skill instead.)\n\n';
    const m = /^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/.exec(text);
    fs.writeFileSync(f, m ? text.slice(0, m[0].length) + note + text.slice(m[0].length) : note + text);
    fs.writeFileSync(path.join(dir, COPY_MARK), JSON.stringify({ src: s.dir, sig, from: s.from, on: TODAY }));
  });
  return dir;
}
const skillTarget = (s, h) => (s.from === 'claude' && h !== 'claude' ? adapted(s) : s.dir);

// Move a stale real copy aside so the harness uses the live original instead (Codex and AGY).
function moveAside(harness, dir, backupRoot) {
  const name = path.basename(dir), key = `${harness}:${low(name)}`;
  if (state.moved[key]) { // it came back: the harness re-creates it, so stop fighting
    if (!state.moved[key].returned) { log(`${harness}: re-created its own ${name}; leaving it`); if (!DRY) state.moved[key].returned = TODAY; }
    return false;
  }
  let to = path.join(backupRoot, name);
  if (exists(to)) to += '.' + Date.now();
  const ok = act(`${harness}: move old copy of ${name} to ${to}`, () => { fs.mkdirSync(backupRoot, { recursive: true }); fs.renameSync(dir, to); });
  if (ok && !DRY) state.moved[key] = { on: TODAY, to };
  return ok && !DRY;
}
function restoreMoved(harness, ownDir, name) { // undo moveAside when the item is no longer deployed there
  const key = `${harness}:${low(name)}`, m = state.moved[key];
  if (!m || m.returned || !exists(m.to) || present(path.join(ownDir, name))) return;
  if (act(`${harness}: put back its own copy of ${name}`, () => fs.renameSync(m.to, path.join(ownDir, name))) && !DRY) delete state.moved[key];
}

let codexSkillsChanged = false;
function syncSkills() {
  const { harnesses, origins, chosen } = chooseSkills();
  ensureRuntime();
  if (!DRY) state.harnesses = [...new Set([...harnesses.map((h) => h.name), ...(has.agy ? ['agy'] : [])])];

  for (const h of harnesses) {
    const items = [...chosen.values()].filter((s) => s.from !== h.name).map((s) => {
      const d = decision('skill', s);
      const [level, reason] = skillCompat(s, h.name);
      setCompat(d, h.name, level, reason);
      return { s, d, on: deployed(d, h.name) && level !== 'block' };
    });
    // 1. Codex: old real copies of deployed Claude skills move aside (user decision); undone if no longer deployed
    if (h.name === 'codex') {
      for (const dir of skillDirsIn(h.own)) {
        const it = items.find((x) => low(x.s.name) === low(path.basename(dir)));
        if (it && it.on && it.s.from === 'claude') moveAside('codex', dir, H('.codex', 'skill-backups', 'harness-sync'));
      }
    }
    // 2. adopt older links into Claude originals (made by hand or earlier scripts) so they move to adapted copies
    if (h.name !== 'claude') {
      for (const it of items) {
        const at = path.join(h.own, it.s.name);
        if (it.s.from === 'claude' && isLink(at) && !own(h.name, 'skill', it.s.name) && inside(realpath(at) || at, H('.claude'))) {
          setOwn(h.name, 'skill', it.s.name, { adopted: TODAY });
        }
      }
    }
    // 3. what the harness sees without this tool's own links in its folder
    const mine = new Set(ownedNames(h.name, 'skill'));
    const extra = h.name === 'claude' ? origins.filter((s) => s.from === 'claude').map((s) => s.name)
      : h.name === 'opencode' ? opencodePluginSkills() : [];
    const sees = new Set([...h.reads.flatMap((r) => visibleSkills(r).filter((n) => !(norm(r) === norm(h.own) && mine.has(low(n))))), ...extra].map(low));
    const want = new Map();
    for (const it of items) if (it.on && !sees.has(low(it.s.name))) want.set(low(it.s.name), it.s);
    // 3. drop links that are no longer wanted or point at the wrong place
    for (const n of mine) {
      const p = path.join(h.own, n), s = want.get(n);
      const right = s && isLink(p) && norm(realpath(p) || '') === norm(realpath(skillTarget(s, h.name)) || skillTarget(s, h.name));
      if (right) continue;
      if (!isLink(p)) { setOwn(h.name, 'skill', n, null); continue; } // replaced by a real folder: not ours any more
      if (act(`${h.name}: unlink skill ${n}`, () => unlinkDir(p))) { setOwn(h.name, 'skill', n, null); if (h.name === 'codex') codexSkillsChanged = true; }
    }
    // 4. link what is wanted and missing
    for (const s of want.values()) {
      const at = path.join(h.own, s.name);
      if (present(at)) { if (isLink(at) && !own(h.name, 'skill', s.name)) setOwn(h.name, 'skill', s.name, { adopted: TODAY }); continue; }
      const target = skillTarget(s, h.name);
      if (act(`${h.name}: link skill ${s.name} (from ${s.from}${target !== s.dir ? ', adapted' : ''})`, () => link(target, at))) {
        setOwn(h.name, 'skill', s.name, { to: target });
        if (h.name === 'codex') codexSkillsChanged = true;
      }
    }
    // 5. put back Codex's own copies of skills no longer deployed there
    if (h.name === 'codex') for (const it of items) if (!it.on) restoreMoved('codex', h.own, it.s.name);
  }
  syncAgySkills(chosen);
}
function cleanCache() { // drop adapted copies nothing uses any more (runs after skills and projects)
  for (const n of ls(CACHE)) {
    const p = path.join(CACHE, n);
    if (isDir(p) && exists(path.join(p, COPY_MARK)) && !cacheUsed.has(low(n))) act(`cache: remove unused copy ${n}`, () => removeTree(p, CACHE));
  }
}

function ensureAgyPlugin() {
  if (!has.agy || isDir(AGY_OWN)) return;
  const manifest = path.join(AGY_OWN, 'plugin.json');
  act(`agy: create plugin ${path.basename(AGY_OWN)}`, () => {
    fs.mkdirSync(AGY_OWN, { recursive: true });
    fs.writeFileSync(manifest, JSON.stringify({ name: path.basename(AGY_OWN), description: 'Skills, agents, and rules synced by harness-sync.' }, null, 2) + '\n');
  });
}

// AGY ignores links, so it gets a skills.json listing real folders to scan (the cache for Claude skills).
function syncAgySkills(chosen) {
  if (!has.agy) return;
  ensureAgyPlugin();
  if (!isDir(AGY_OWN) && !DRY) return;
  const items = [...chosen.values()].filter((s) => s.from !== 'agy').map((s) => {
    const d = decision('skill', s);
    const [level, reason] = skillCompat(s, 'agy');
    setCompat(d, 'agy', level, reason);
    return { s, on: deployed(d, 'agy') && level !== 'block' };
  });
  for (const dir of skillDirsIn(path.join(AGY, 'skills'))) {
    const it = items.find((x) => low(x.s.name) === low(path.basename(dir)));
    if (it?.on && (it.s.from === 'claude' || it.s.from === 'agents')) moveAside('agy', dir, H('.gemini', 'skills-backup'));
  }
  for (const it of items) if (!it.on) restoreMoved('agy', path.join(AGY, 'skills'), it.s.name);
  const agySees = new Set([...skillDirsIn(path.join(AGY, 'skills')), ...agyPlugins().flatMap((p) => skillDirsIn(path.join(p, 'skills')))]
    .map((d) => low(path.basename(d))));
  const groups = new Map(); // folder to scan -> names picked from it
  for (const { s, on } of items) {
    if (!on || agySees.has(low(s.name))) continue;
    const dir = s.from === 'claude' ? adapted(s) : s.dir;
    const parent = path.dirname(dir);
    if (!groups.has(parent)) groups.set(parent, new Set());
    groups.get(parent).add(path.basename(dir));
  }
  const entries = [...groups].map(([dir, names]) => {
    const all = norm(dir) === norm(CACHE) ? ls(CACHE).filter((n) => isDir(path.join(CACHE, n))) : skillDirsIn(dir).map((d) => path.basename(d));
    const exclude = all.filter((n) => !names.has(n));
    const e = { path: dir.replace(/\\/g, '/') };
    if (exclude.length) e.exclude = exclude;
    return e;
  });
  const file = path.join(AGY_OWN, 'skills.json');
  const json = JSON.stringify({ entries }, null, 2);
  if (read(file) !== json) {
    act(`agy: skills.json now lists ${[...groups.values()].reduce((a, s) => a + s.size, 0)} skills from ${entries.length} folders`,
      () => fs.writeFileSync(file, json));
  }
  // AGY trims <skills> under context budget; write full index to ~/.harness-sync/skills-index.md + small AGY rule pointer.
  const indexMap = new Map();
  for (const dir of [...skillDirsIn(path.join(AGY, 'skills')), ...agyPlugins().flatMap((p) => skillDirsIn(path.join(p, 'skills')))]) {
    const name = path.basename(dir);
    if (!indexMap.has(low(name))) indexMap.set(low(name), { name, dir });
  }
  for (const { s, on } of items) {
    if (!on || agySees.has(low(s.name))) continue;
    const dir = s.from === 'claude' ? adapted(s) : s.dir;
    if (!indexMap.has(low(s.name))) indexMap.set(low(s.name), { name: s.name, dir });
  }
  const indexRows = [...indexMap.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, dir }) => {
      const skillFile = path.join(dir, 'SKILL.md');
      const desc = String(fmOf(skillFile).description || '').replace(/\s+/g, ' ').trim();
      return `- \`${name}\` (\`${skillFile.replace(/\\/g, '/')}\`)${desc ? ': ' + desc : ''}`;
    });
  const indexFile = path.join(STATE_DIR, 'skills-index.md');
  const indexMd = `<!-- ${MARK} -->\n# AGY Skills Index\n\nAll skills available to Antigravity (${indexRows.length} total), including any trimmed from \`<skills>\` by context budget. Read a skill's \`SKILL.md\` before using it.\n\n${indexRows.join('\n')}\n`;
  if (read(indexFile) !== indexMd) {
    act(`agy: skills-index.md updated (${indexRows.length} skills)`, () => {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      fs.writeFileSync(indexFile, indexMd);
    });
  }
  const ruleFile = path.join(AGY_OWN, 'rules', 'skills-index.md');
  const indexPosix = indexFile.replace(/\\/g, '/');
  const ruleMd = `<!-- ${MARK} -->\n# AGY Skills Index\n\nAntigravity trims \`<skills>\` when over context budget. Full skill descriptions and \`SKILL.md\` paths are in \`${indexPosix}\`.\nWhen a skill appears as excluded due to context budget or you want to check for a matching skill, read or search \`${indexPosix}\` then read its \`SKILL.md\`.\n`;
  if (read(ruleFile) !== ruleMd) {
    act('agy: rules/skills-index.md updated', () => {
      fs.mkdirSync(path.dirname(ruleFile), { recursive: true });
      fs.writeFileSync(ruleFile, ruleMd);
    });
  }
}

// Ask Codex which skills failed to load; those are blocked for Codex with its reason.
function codexSkillErrors(exe) {
  return new Promise((resolve) => {
    const p = spawn(exe, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const send = (m) => p.stdin.write(JSON.stringify(m) + '\n');
    let buf = '';
    const done = (v) => { clearTimeout(t); try { p.kill(); } catch {} resolve(v); };
    const t = setTimeout(() => done(null), 30000);
    p.on('error', () => done(null));
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(l); } catch { continue; }
        if (m.id === 0) { send({ method: 'initialized' }); send({ id: 1, method: 'skills/list', params: { cwds: [HOME], forceReload: true } }); }
        if (m.id === 1) done((m.result?.data || []).flatMap((e) => e.errors || []));
      }
    });
    send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'harness-sync', version: '2' } } });
  });
}
async function checkCodexSkills() {
  const exe = has.codex && codexExe();
  if (!exe || DRY) return;
  const errors = await codexSkillErrors(exe);
  if (!errors) return log('codex: could not ask which skills load');
  for (const d of Object.values(state.decisions)) if (d.kind === 'skill' && d.compat?.codex?.loadError) delete d.compat.codex;
  for (const e of errors) {
    const p = String(e.path || e.file || '');
    const name = path.basename(path.dirname(p));
    const d = state.decisions[`skill:${low(name)}`];
    if (d) { d.compat ||= {}; d.compat.codex = { level: 'block', reason: `Codex cannot load it: ${String(e.message || e.error || '').slice(0, 200)}`, loadError: true }; }
    log(`codex: skill ${name} fails to load`);
  }
}

// ================= MCP SERVERS =================
// Common shape: { name, type: 'stdio'|'http'|'sse', command, args, env, url, headers, disabled }
const fromStd = (name, v) => (v.command
  ? { name, type: 'stdio', command: v.command, args: v.args || [], env: v.env || {}, disabled: !!v.disabled }
  // Gemini/AGY: bare `url` means SSE, `httpUrl` means streamable HTTP. Claude always sets `type`.
  : { name, type: v.type === 'sse' || (!v.type && v.url && !v.httpUrl) ? 'sse' : 'http',
    url: v.httpUrl || v.url || v.serverUrl, headers: v.headers || {}, disabled: !!v.disabled });
const portable = (c) => !c.disabled && (c.type !== 'stdio' || !(/[\\/]WindowsApps[\\/]/i.test(c.command) || /^\.{1,2}[\\/]/.test(c.command)));
const mcpDef = (c) => (c.type === 'stdio' ? { type: c.type, command: c.command, args: c.args, env: c.env } : { type: c.type, url: c.url, headers: c.headers });
const renderStd = (c) => (c.type === 'stdio' ? { type: 'stdio', command: c.command, args: c.args, env: c.env } : { type: c.type, url: c.url, headers: c.headers });
// AGY's own format, as `agy mcp add` writes it (HTTP uses serverUrl; AGY has no SSE type)
const renderAgy = (c) => (c.type === 'stdio' ? { command: c.command, args: c.args, env: c.env } : { serverUrl: c.url, headers: c.headers });
const renderOc = (c) => (c.type === 'stdio' ? { type: 'local', command: [c.command, ...c.args], environment: c.env } : { type: 'remote', url: c.url, headers: c.headers });
const ocWrap = (servers) => (readJSON(H('.config', 'opencode', 'opencode.jsonc'))?.mcp?.servers ? { mcp: { servers } } : { mcp: servers });
const codexAccepts = (c) => c.type === 'stdio' || (c.type === 'http' && !Object.keys(c.headers || {}).length);

function readClaudeMcp() {
  const out = [];
  for (const [n, v] of Object.entries(readJSON(H('.claude.json'))?.mcpServers || {})) out.push(fromStd(n, v));
  for (const p of claudePlugins()) {
    let m = p.manifest.mcpServers;
    if (typeof m === 'string') m = readJSON(path.resolve(p.root, m));
    if (!m) m = readJSON(path.join(p.root, '.mcp.json'));
    m = m?.mcpServers || m || {};
    const root = JSON.stringify(p.root).slice(1, -1);
    for (const [n, v] of Object.entries(m)) out.push({ ...fromStd(n, JSON.parse(JSON.stringify(v).replaceAll('${CLAUDE_PLUGIN_ROOT}', root))), plugin: true });
  }
  return out;
}
function readCodexMcp(exe) {
  return JSON.parse(run(exe, ['mcp', 'list', '--json'])).map((m) => (m.transport.type === 'stdio'
    ? { name: m.name, type: 'stdio', command: m.transport.command, args: m.transport.args || [], env: m.transport.env || {}, disabled: !m.enabled }
    : { name: m.name, type: 'http', url: m.transport.url, headers: m.transport.http_headers || {}, disabled: !m.enabled }));
}
function readOpencodeMcp() {
  const cfg = readJSON(H('.config', 'opencode', 'opencode.jsonc')) || readJSON(H('.config', 'opencode', 'config.json'));
  return Object.entries(cfg?.mcp?.servers ?? cfg?.mcp ?? {}).map(([n, v]) => (v.type === 'remote'
    ? { name: n, type: 'http', url: v.url, headers: v.headers || {}, disabled: v.enabled === false }
    : { name: n, type: 'stdio', command: v.command?.[0], args: v.command?.slice(1) || [], env: v.environment || {}, disabled: v.enabled === false }));
}
function readAgyMcp() {
  const out = [];
  for (const f of [path.join(AGY, 'mcp_config.json'), ...agyPlugins().map((p) => path.join(p, 'mcp_config.json'))]) {
    const mineFile = norm(f) === norm(path.join(AGY, 'mcp_config.json'));
    for (const [n, v] of Object.entries(readJSON(f)?.mcpServers || {})) if (!(mineFile && own('agy', 'mcp', n))) out.push(fromStd(n, v));
  }
  return out;
}

function mcpTargets() { // harness -> { present, add/remove (CLI) or write (file), render }
  const T = {};
  const claudeExe = has.claude ? which('claude') : null;
  if (claudeExe) T.claude = {
    present: readClaudeMcp(), exe: claudeExe,
    add: (c) => run(claudeExe, ['mcp', 'add-json', '-s', 'user', c.name, JSON.stringify(renderStd(c))]),
    remove: (n) => run(claudeExe, ['mcp', 'remove', '-s', 'user', n]),
  };
  const cxExe = has.codex ? codexExe() : null;
  if (cxExe) {
    try {
      T.codex = {
        present: readCodexMcp(cxExe), exe: cxExe, accepts: codexAccepts,
        add: (c) => run(cxExe, ['mcp', 'add', c.name, ...(c.type === 'stdio'
          ? [...Object.entries(c.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), '--', c.command, ...c.args]
          : ['--url', c.url])]),
        remove: (n) => run(cxExe, ['mcp', 'remove', n]),
      };
    } catch (e) { log(`codex: cannot read MCP servers (${e.message})`); }
  }
  const ocFile = H('.config', 'opencode', 'opencode.json');
  if (has.opencode) {
    const jsonc = H('.config', 'opencode', 'opencode.jsonc');
    if (exists(ocFile) && !state.owned['opencode|file|opencode.json']) log('opencode: opencode.json exists and was not made by harness-sync; skipping OpenCode MCP');
    else if (exists(jsonc) && !readJSON(jsonc)) log('opencode: opencode.jsonc does not parse; skipping OpenCode MCP');
    else T.opencode = {
      present: readOpencodeMcp(), render: renderOc,
      write: (servers) => { fs.writeFileSync(ocFile, JSON.stringify(ocWrap(servers), null, 2)); setOwn('opencode', 'file', 'opencode.json', { on: TODAY }); },
    };
  }
  // AGY's main config: verified with agy -p that servers there load; plugin mcp_config.json files are not relied on
  const agyFile = path.join(AGY, 'mcp_config.json');
  if (has.agy && isDir(AGY)) {
    if (exists(agyFile) && !readJSON(agyFile)) T.agy = { invalid: `${agyFile} is not valid JSON`, present: readAgyMcp() };
    else T.agy = {
      present: readAgyMcp(), render: renderAgy,
      write: (servers) => {
        const cur = readJSON(agyFile) || { mcpServers: {} };
        cur.mcpServers ||= {};
        for (const n of Object.keys(cur.mcpServers)) if (own('agy', 'mcp', n)) delete cur.mcpServers[n];
        Object.assign(cur.mcpServers, servers);
        fs.writeFileSync(agyFile, JSON.stringify(cur, null, 2));
      },
    };
  }
  return T;
}
function chooseMcp(T) { // sources: every harness's own servers, minus the ones this tool wrote, in precedence order
  const chosen = new Map();
  for (const h of ['claude', 'codex', 'opencode', 'agy']) {
    for (const c of T[h]?.present || []) {
      if (own(h, 'mcp', c.name) || !portable(c) || chosen.has(low(c.name))) continue;
      chosen.set(low(c.name), { ...c, from: h, desc: c.type === 'stdio' ? [c.command, ...c.args].join(' ') : c.url, envKeys: Object.keys(c.env || c.headers || {}) });
    }
  }
  return chosen;
}
function mcpCompat(c, h, t) {
  if (t.invalid) return ['block', t.invalid];
  if (h === 'agy' && c.type === 'sse') return ['block', 'AGY has no SSE servers'];
  if (h === 'codex' && !codexAccepts(c)) return ['block', `Codex cannot use ${c.type === 'sse' ? 'SSE' : 'HTTP with custom headers'}`];
  return ['ok'];
}

function syncMcp() {
  const T = mcpTargets();
  const chosen = chooseMcp(T);
  for (const [h, t] of Object.entries(T)) {
    const native = new Set(t.present.filter((c) => !own(h, 'mcp', c.name)).map((c) => low(c.name)));
    const want = new Map();
    for (const c of chosen.values()) {
      if (c.from === h || native.has(low(c.name))) continue;
      const d = decision('mcp', c);
      const [level, reason] = mcpCompat(c, h, t);
      setCompat(d, h, level, reason);
      if (deployed(d, h) && level !== 'block') want.set(low(c.name), c);
    }
    if (t.invalid) { if (want.size) log(`agy: ${t.invalid}; skipping AGY MCP until it is fixed`); continue; }
    if (t.write) { // file-based: rewrite the owned part when anything changed
      const cur = ownedNames(h, 'mcp').sort().map((n) => `${n}:${own(h, 'mcp', n).hash}`).join();
      const next = [...want.keys()].sort().map((n) => `${n}:${hash(mcpDef(want.get(n)))}`).join();
      if (cur === next) continue;
      const servers = Object.fromEntries([...want.values()].map((c) => [c.name, t.render(c)]));
      if (act(`${h}: MCP servers from other harnesses -> ${Object.keys(servers).join(', ') || '(none)'}`, () => t.write(servers))) {
        for (const n of ownedNames(h, 'mcp')) setOwn(h, 'mcp', n, null);
        for (const c of want.values()) setOwn(h, 'mcp', c.name, { hash: hash(mcpDef(c)), from: c.from });
      }
      continue;
    }
    for (const n of ownedNames(h, 'mcp')) { // CLI-based: remove stale or changed
      const c = want.get(n);
      if (c && own(h, 'mcp', n).hash === hash(mcpDef(c))) continue;
      if (act(`${h}: remove MCP ${n}`, () => t.remove(n))) setOwn(h, 'mcp', n, null);
    }
    for (const c of want.values()) {
      if (own(h, 'mcp', c.name)) continue;
      if (act(`${h}: add MCP ${c.name} (from ${c.from})`, () => t.add(c))) setOwn(h, 'mcp', c.name, { hash: hash(mcpDef(c)), from: c.from });
    }
  }
}

// ================= SUBAGENTS & COMMANDS =================
const mdFiles = (dir, recursive = false) => ls(dir).flatMap((n) => {
  const p = path.join(dir, n);
  if (recursive && isDir(p)) return mdFiles(p, true);
  return /\.md$/i.test(n) ? [p] : [];
});
const tomlFiles = (dir) => ls(dir).filter((n) => /\.toml$/i.test(n)).map((n) => path.join(dir, n));
const base = (f) => path.basename(f).replace(/\.(md|toml)$/i, '');
const markLine = (from) => `<!-- ${MARK} from ${from}; edit the original, this copy is overwritten -->\n`;
const safeName = (s) => String(s).replace(/[<>:"/\\|?*]/g, '-');

function readMdItems(files, from, opts = {}) {
  const out = [];
  for (const f of files) {
    const text = read(f);
    if (!text || text.includes(MARK)) continue;
    const { fm, body } = parseFM(text);
    if (opts.skip?.(fm)) continue;
    out.push({ name: safeName(opts.useFmName && fm.name ? fm.name : base(f)), desc: fm.description || '', body: body.replace(/^\s+/, ''), from,
      restricted: 'tools' in fm || 'disallowedTools' in fm || 'permission' in fm, refs: claudeRefs(body) });
  }
  return out;
}

function agentSources() {
  const plugins = has.claude ? claudePlugins() : [];
  const claudeFiles = [...mdFiles(H('.claude', 'agents')), ...plugins.flatMap((p) => pluginPaths(p, 'agents', 'agents').flatMap((d) => mdFiles(d)))];
  const agyAgentFiles = has.agy ? agyPlugins().flatMap((p) => mdFiles(path.join(p, 'agents'))) : [];
  return {
    claude: has.claude && {
      items: readMdItems(claudeFiles, 'claude', { useFmName: true }), present: claudeFiles.map(base),
      dir: H('.claude', 'agents'), ext: '.md',
      render: (it) => `---\nname: ${it.name}\ndescription: ${yamlStr(it.desc)}\n---\n${markLine(it.from)}\n${it.body}`,
    },
    opencode: has.opencode && {
      items: readMdItems(mdFiles(H('.config', 'opencode', 'agents')), 'opencode', { skip: (fm) => fm.mode === 'primary' }),
      present: mdFiles(H('.config', 'opencode', 'agents')).map(base),
      dir: H('.config', 'opencode', 'agents'), ext: '.md',
      render: (it) => `---\ndescription: ${yamlStr(it.desc)}\nmode: subagent\n---\n${markLine(it.from)}\n${it.body}`,
    },
    agy: has.agy && isDir(AGY_OWN) && {
      items: readMdItems(agyAgentFiles, 'agy', { useFmName: true }), present: agyAgentFiles.map(base),
      dir: path.join(AGY_OWN, 'agents'), ext: '.md',
      render: (it) => `---\nname: ${it.name}\ndescription: ${yamlStr(it.desc)}\nsubagent: true\nmainAgent: false\n---\n${markLine(it.from)}\n${it.body}`,
    },
  };
}

function commandSources() {
  const plugins = has.claude ? claudePlugins() : [];
  const pluginCmds = plugins.flatMap((p) => pluginPaths(p, 'commands', 'commands').flatMap((d) => (/\.md$/i.test(d) ? [d] : mdFiles(d))));
  const agyCmdFiles = has.agy ? [...tomlFiles(H('.gemini', 'commands')), ...agyPlugins().flatMap((p) => tomlFiles(path.join(p, 'commands')))] : [];
  const mdRender = (it) => `---\ndescription: ${yamlStr(it.desc)}\n---\n${markLine(it.from)}\n${it.body}`;
  return {
    claude: has.claude && {
      items: readMdItems([...mdFiles(H('.claude', 'commands'), true), ...pluginCmds], 'claude'),
      present: [...mdFiles(H('.claude', 'commands'), true), ...pluginCmds].map(base),
      dir: H('.claude', 'commands'), ext: '.md', render: mdRender,
    },
    opencode: has.opencode && {
      items: readMdItems(mdFiles(H('.config', 'opencode', 'commands')), 'opencode'),
      present: mdFiles(H('.config', 'opencode', 'commands')).map(base),
      dir: H('.config', 'opencode', 'commands'), ext: '.md', render: mdRender,
    },
    agy: has.agy && {
      items: agyCmdFiles.map((f) => ({ f, t: read(f) || '' })).filter(({ t }) => !t.includes(MARK))
        .map(({ f, t }) => { const body = fromAgyArgs(tomlGet(t, 'prompt')); return { name: base(f), desc: tomlGet(t, 'description'), body, from: 'agy', refs: claudeRefs(body) }; }),
      present: agyCmdFiles.map(base),
      dir: H('.gemini', 'commands'), ext: '.toml',
      render: (it) => `# ${MARK} from ${it.from}; edit the original, this copy is overwritten\ndescription = ${tomlBasic(it.desc)}\nprompt = ${tomlMulti(toAgyArgs(it.body))}\n`,
    },
  };
}
const chooseFiles = (sources) => {
  const chosen = new Map();
  for (const [, t] of Object.entries(sources)) if (t) for (const it of t.items) if (!chosen.has(low(it.name))) chosen.set(low(it.name), it);
  return chosen;
};

function syncFiles(kind, sources) {
  const targets = Object.entries(sources).filter(([, t]) => t);
  const chosen = chooseFiles(sources);
  for (const [h, t] of targets) {
    const presentNames = new Set(t.present.map(low));
    const want = new Map();
    for (const it of chosen.values()) {
      if (it.from === h || (presentNames.has(low(it.name)) && !own(h, kind, it.name))) continue;
      const note = it.restricted ? 'has tool limits that are not copied: the copy can use every tool' : '';
      const d = decision(kind, { ...it, note }, it.restricted);
      const refs = it.from === 'claude' && h !== 'claude' ? it.refs : [];
      setCompat(d, h, refs.length ? 'warn' : 'ok', refs.length ? `mentions Claude tools (${refs.join(', ')})` : '');
      if (deployed(d, h)) want.set(low(it.name), it);
    }
    for (const n of ownedNames(h, kind)) {
      if (want.has(n)) continue;
      const f = path.join(t.dir, n + t.ext), cur = read(f);
      if (cur == null || !cur.includes(MARK)) { setOwn(h, kind, n, null); continue; }
      if (act(`${h}: remove ${kind} ${n}`, () => fs.unlinkSync(f))) setOwn(h, kind, n, null);
    }
    for (const it of want.values()) {
      const f = path.join(t.dir, it.name + t.ext), cur = read(f), text = t.render(it);
      if (cur != null && !cur.includes(MARK)) { setOwn(h, kind, it.name, null); continue; } // someone replaced the copy: theirs now
      if (cur !== text && !act(`${h}: ${cur == null ? 'add' : 'update'} ${kind} ${it.name} (from ${it.from})`,
        () => { fs.mkdirSync(t.dir, { recursive: true }); fs.writeFileSync(f, text); })) continue;
      setOwn(h, kind, it.name, { from: it.from });
    }
  }
}

// ================= SESSIONS: per launch (run) and per project =================
function itemPools() { // every original, by kind (reads all harnesses once)
  const T = mcpTargets();
  return { skills: chooseSkills().chosen, mcp: chooseMcp(T), agents: chooseFiles(agentSources()), commands: chooseFiles(commandSources()), T };
}
function resolveItems(names, pools = itemPools()) { // names -> { skills, mcp, agents, commands } from the current originals
  const pick = (map) => names.filter((n) => map.has(low(n))).map((n) => map.get(low(n)));
  return { skills: pick(pools.skills), mcp: pick(pools.mcp), agents: pick(pools.agents), commands: pick(pools.commands), T: pools.T };
}
function sessionNames(h) { // approved items in session mode for harness h
  return Object.values(state.decisions).filter((d) => d.status === 'approved' && d.from !== h && modeFor(d, h) === 'session' && d.compat?.[h]?.level !== 'block').map((d) => d.name);
}

function runHarness(h, args) {
  const sep = args.indexOf('--');
  const pass = sep >= 0 ? args.slice(sep + 1) : [];
  const own_ = sep >= 0 ? args.slice(0, sep) : args;
  const wi = own_.indexOf('--with');
  const names = wi >= 0 ? own_[wi + 1].split(',').map((s) => s.trim()).filter(Boolean) : sessionNames(h);
  const items = resolveItems(names);
  const missing = names.filter((n) => ![...items.skills, ...items.mcp, ...items.agents, ...items.commands].some((i) => low(i.name) === low(n)));
  if (missing.length) console.log(`not found: ${missing.join(', ')}`);
  for (const k of ['skills', 'mcp', 'agents', 'commands']) { // the harness already has its own items
    const native = items[k].filter((i) => i.from === h);
    if (native.length) console.log(`already in ${h}: ${native.map((i) => i.name).join(', ')}`);
    items[k] = items[k].filter((i) => i.from !== h);
  }
  let exe, argv = [];
  if (h === 'claude') { // one temporary plugin carries everything for this launch
    exe = which('claude');
    const dir = path.join(STATE_DIR, 'session', 'claude');
    if (present(dir)) removeTree(dir, STATE_DIR);
    fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'session', description: 'harness-sync session items' }));
    for (const s of items.skills) link(s.dir, path.join(dir, 'skills', s.name));
    for (const a of items.agents) { fs.mkdirSync(path.join(dir, 'agents'), { recursive: true }); fs.writeFileSync(path.join(dir, 'agents', a.name + '.md'), agentSources().claude.render(a)); }
    for (const c of items.commands) { fs.mkdirSync(path.join(dir, 'commands'), { recursive: true }); fs.writeFileSync(path.join(dir, 'commands', c.name + '.md'), commandSources().claude.render(c)); }
    if (items.mcp.length) fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: Object.fromEntries(items.mcp.map((c) => [c.name, renderStd(c)])) }, null, 2));
    argv = ['--plugin-dir', dir];
  } else if (h === 'codex') { // only MCP servers can be added per launch
    exe = codexExe();
    for (const c of items.mcp) {
      if (!codexAccepts(c)) { console.log(`codex cannot use MCP ${c.name}`); continue; }
      // -c takes a bare dotted path (quoted keys are ignored), so only plain names work per launch
      if (!/^[A-Za-z0-9_-]+$/.test(c.name)) { console.log(`codex: MCP name ${c.name} cannot be passed with -c; use project <dir> --add`); continue; }
      const k = `mcp_servers.${c.name}`;
      if (c.type === 'stdio') {
        argv.push('-c', `${k}.command=${tomlBasic(c.command)}`, '-c', `${k}.args=${tomlArr(c.args)}`);
        if (Object.keys(c.env).length) argv.push('-c', `${k}.env=${tomlTable(c.env)}`);
      } else argv.push('-c', `${k}.url=${tomlBasic(c.url)}`);
    }
    const other = [...items.skills, ...items.agents, ...items.commands].map((i) => i.name);
    if (other.length) console.log(`codex cannot add skills/agents/commands per launch (${other.join(', ')}); use: project <dir> --add`);
  } else {
    console.log(`${h} has no per-launch switch. Use: node harness-sync.mjs project <dir> --add ${names.join(',') || '<items>'}`);
    return;
  }
  if (!exe) { console.log(`${h} is not installed`); return; }
  console.log(`starting ${h} with: ${[...items.skills, ...items.mcp, ...items.agents, ...items.commands].map((i) => i.name).join(', ') || '(nothing extra)'}`);
  if (DRY) { console.log(JSON.stringify([exe, ...argv, ...pass])); return; }
  const r = spawnSync(exe, [...argv, ...pass], { stdio: 'inherit' });
  process.exitCode = r.status ?? 1;
}

// project folders read by each harness: Claude .claude/skills + .mcp.json, Codex .agents/skills + .codex/config.toml,
// OpenCode reads both skill folders + opencode.json. Created files are kept out of git via .git/info/exclude.
const TOML_START = '# >>> harness-sync (managed: node harness-sync.mjs project)', TOML_END = '# <<< harness-sync';
function gitInfo(dir) { // exclude file and repo root, also for worktrees and subfolders; null outside git
  const g = (...a) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', windowsHide: true }); return r.status === 0 ? r.stdout.trim() : null; };
  const top = g('rev-parse', '--show-toplevel');
  if (!top) return null;
  return { top: path.resolve(top), exclude: path.resolve(dir, g('rev-parse', '--git-path', 'info/exclude')),
    tracked: (rel) => g('ls-files', '--error-unmatch', '--', rel) !== null };
}
const excludeLine = (gi, dir, rel) => '/' + path.relative(gi.top, path.join(dir, rel)).split(path.sep).join('/');
function gitExclude(dir, rel) {
  const gi = gitInfo(dir);
  if (!gi) return;
  const cur = read(gi.exclude) || '';
  const line = excludeLine(gi, dir, rel);
  if (!cur.split(/\r?\n/).includes(line)) { fs.mkdirSync(path.dirname(gi.exclude), { recursive: true }); fs.appendFileSync(gi.exclude, (cur && !cur.endsWith('\n') ? '\n' : '') + line + '\n'); }
}
function gitUnexclude(dir, rel) {
  const gi = gitInfo(dir);
  if (!gi) return;
  const cur = read(gi.exclude), line = excludeLine(gi, dir, rel);
  if (cur != null && cur.split(/\r?\n/).includes(line)) fs.writeFileSync(gi.exclude, cur.split(/\r?\n/).filter((l) => l !== line).join('\n'));
}
function projectApply(dir, p, items) {
  const created = new Set(p.created || []);
  const dirs = new Set(p.dirs || []); // folders this tool created, removed again once empty
  const mark = (rel) => { created.add(rel); if (!DRY) gitExclude(dir, rel); };
  const forget = (rel) => { created.delete(rel); if (!DRY) gitUnexclude(dir, rel); };
  const noteDirs = (rel) => { // call before creating rel
    const parts = rel.split(/[\\/]/).slice(0, -1);
    for (let i = 1; i <= parts.length; i++) { const d = path.join(...parts.slice(0, i)); if (!present(path.join(dir, d))) dirs.add(d); }
  };
  // skills: links (adapted copy for Codex/OpenCode when the original is a Claude skill),
  // skipped where the harness already has the skill globally
  const wantLinks = new Map();
  for (const s of items.skills) {
    const claudeHas = s.from === 'claude' || present(H('.claude', 'skills', s.name));
    const codexHas = present(H('.codex', 'skills', s.name)) || present(H('.agents', 'skills', s.name));
    if (!claudeHas) wantLinks.set(path.join('.claude', 'skills', s.name), s.dir);
    if (!codexHas) wantLinks.set(path.join('.agents', 'skills', s.name), s.from === 'claude' ? adapted(s) : s.dir);
  }
  const hasGlobally = (h, n) => (items.T?.[h]?.present || []).some((c) => low(c.name) === low(n));
  for (const rel of [...created].filter((r) => /[\\/]skills[\\/]/.test(r))) {
    if (wantLinks.has(rel)) continue;
    const at = path.join(dir, rel);
    if (isLink(at) && act(`project ${dir}: unlink ${rel}`, () => unlinkDir(at))) forget(rel);
    else if (!present(at)) forget(rel);
  }
  for (const [rel, target] of wantLinks) {
    const at = path.join(dir, rel);
    if (present(at)) continue;
    noteDirs(rel);
    if (act(`project ${dir}: link ${rel}`, () => link(target, at))) mark(rel);
  }
  // MCP: Claude .mcp.json and OpenCode opencode.json (only keys this tool added, tracked per file),
  // Codex managed TOML block. A server the harness already has globally is not added again.
  const allMcp = new Map(items.mcp.map((c) => [c.name, c]));
  const wantFor = (h) => new Map([...allMcp].filter(([n]) => !hasGlobally(h, n)));
  const mcpBy = { ...(p.mcpBy || {}) };
  let wantMcp;
  const gi = gitInfo(dir);
  // a config file tracked by git is never written: it would carry env values into the repo
  const trackedSkip = (rel) => { if (gi?.tracked(rel)) { log(`project ${dir}: ${rel} is tracked by git; not writing MCP servers into it`); return true; } return false; };
  const jsonFile = (rel, getMap, setMap, render) => {
    const f = path.join(dir, rel);
    if (exists(f) && trackedSkip(rel)) return;
    if (exists(f) && !readJSON(f)) return log(`project ${dir}: ${rel} does not parse; skipped`);
    const before = JSON.stringify(readJSON(f));
    const cfg = readJSON(f) || {};
    const map = getMap(cfg);
    const mine = new Set(mcpBy[rel] || []);
    for (const n of mine) if (!wantMcp.has(n)) { delete map[n]; mine.delete(n); }
    for (const [n, c] of wantMcp) if (!map[n] || mine.has(n)) { map[n] = render(c); mine.add(n); }
    mcpBy[rel] = [...mine];
    setMap(cfg, map);
    const empty = !Object.keys(map).length && Object.keys(cfg).every((k) => k === 'mcpServers' || k === 'mcp');
    if (empty && created.has(rel)) { if (act(`project ${dir}: remove ${rel}`, () => fs.unlinkSync(f))) forget(rel); return; }
    if (empty && !exists(f)) return;
    if (exists(f) && JSON.stringify(cfg) === before) return; // nothing changed: leave the file's formatting alone
    const existed = exists(f);
    if (act(`project ${dir}: update ${rel}`, () => fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + '\n')) && !existed) mark(rel);
  };
  wantMcp = wantFor('claude');
  jsonFile('.mcp.json', (c) => (c.mcpServers ||= {}), (c, m) => { c.mcpServers = m; }, renderStd);
  wantMcp = wantFor('opencode');
  // same shape as the global OpenCode config (v2 nests servers under mcp.servers)
  const ocServers = !!readJSON(H('.config', 'opencode', 'opencode.jsonc'))?.mcp?.servers;
  jsonFile('opencode.json', (c) => (ocServers ? ((c.mcp ||= {}).servers ||= {}) : (c.mcp ||= {})),
    (c, m) => {
      if (!ocServers) { c.mcp = m; if (!Object.keys(m).length) delete c.mcp; return; }
      c.mcp ||= {}; c.mcp.servers = m;
      if (!Object.keys(m).length) { delete c.mcp.servers; if (!Object.keys(c.mcp).length) delete c.mcp; }
    }, renderOc);
  wantMcp = wantFor('codex');
  const tf = path.join(dir, '.codex', 'config.toml');
  const cur = read(tf) || '';
  const stripped = cur.replace(new RegExp(`\\n?${TOML_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${TOML_END}\\n?`), '\n').replace(/^\n+/, '');
  let block = '';
  for (const c of wantMcp.values()) {
    if (!codexAccepts(c)) continue;
    const k = `mcp_servers.${JSON.stringify(c.name)}`;
    block += c.type === 'stdio' ? `[${k}]\ncommand = ${tomlBasic(c.command)}\nargs = ${tomlArr(c.args)}\n` + (Object.keys(c.env).length ? `env = ${tomlTable(c.env)}\n` : '') : `[${k}]\nurl = ${tomlBasic(c.url)}\n`;
  }
  const next = block ? `${stripped.trimEnd()}${stripped.trim() ? '\n\n' : ''}${TOML_START}\n${block}${TOML_END}\n` : stripped;
  const tomlRel = path.join('.codex', 'config.toml');
  if (next !== cur && !(next.trim() === '' && !present(tf)) && !(present(tf) && trackedSkip(tomlRel))) {
    const existed = present(tf);
    if (!next.trim() && created.has(tomlRel)) { if (act(`project ${dir}: remove .codex/config.toml`, () => fs.unlinkSync(tf))) forget(tomlRel); }
    else {
      if (!existed) noteDirs(tomlRel);
      if (act(`project ${dir}: update .codex/config.toml`, () => { fs.mkdirSync(path.dirname(tf), { recursive: true }); fs.writeFileSync(tf, next); }) && !existed) mark(tomlRel);
    }
  }
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) { // remove folders this tool made once they are empty
    const at = path.join(dir, d);
    if (!isDir(at)) { dirs.delete(d); continue; }
    if (!ls(at).length && act(`project ${dir}: remove empty ${d}`, () => fs.rmdirSync(at))) dirs.delete(d);
  }
  if (!DRY) { p.created = [...created]; p.mcpBy = mcpBy; p.dirs = [...dirs]; }
}
function syncProjects() {
  const entries = Object.entries(state.projects);
  if (!entries.length) return;
  const pools = itemPools();
  for (const [dir, p] of entries) {
    if (!isDir(dir)) { log(`project ${dir} is gone; forgetting it`); if (!DRY) delete state.projects[dir]; continue; }
    try { projectApply(dir, p, resolveItems(p.items, pools)); } catch (e) { log(`project ${dir}: ${e.message}`); }
  }
}
function projectCmd(args) {
  const dir = args[0] && !args[0].startsWith('--') ? path.resolve(args[0]) : process.cwd();
  if (!isDir(dir)) { console.log(`no such folder: ${dir}`); process.exitCode = 1; return; }
  const key = Object.keys(state.projects).find((k) => norm(k) === norm(dir)) || dir;
  const p = state.projects[key] ||= { items: [] };
  const list = (flag) => { const i = args.indexOf(flag); return i >= 0 ? (args[i + 1] || '').split(',').map((s) => s.trim()).filter(Boolean) : []; };
  const add = list('--add'), remove = list('--remove').map(low);
  p.items = [...new Set([...p.items.filter((n) => !remove.includes(low(n))), ...add])];
  projectApply(key, p, resolveItems(p.items));
  if (!p.items.length && !(p.created || []).length) delete state.projects[key];
  saveState(); flushLog();
  console.log(`${key}: ${p.items.join(', ') || '(no items)'}`);
}

// ================= main =================
async function syncAll() {
  for (const [label, fn] of [['skills', syncSkills], ['mcp', syncMcp], ['agents', () => syncFiles('agent', agentSources())],
    ['commands', () => syncFiles('command', commandSources())], ['projects', syncProjects]]) {
    try { fn(); } catch (e) { log(`${label}: stopped with error: ${e.stack || e.message}`); }
  }
  // only clean the cache when every step that uses it ran cleanly
  if (!lines.some((l) => l.includes('stopped with error'))) {
    cleanCache();
    // forget auto-approved items that no longer exist anywhere; keep anything reviewed or pending
    if (!DRY) for (const [k, d] of Object.entries(state.decisions)) if (!seenKeys.has(k) && !d.reviewed && d.status === 'approved') delete state.decisions[k];
  }
  if (codexSkillsChanged || process.argv.includes('--check')) { try { await checkCodexSkills(); } catch (e) { log(`codex check: ${e.message}`); } }
  // OpenCode's background server caches commands and agents; reload it when it is running
  if (opencodeChanged && !DRY && has.opencode) {
    // npm installs opencode as a .cmd shim, which Node only runs through cmd; the arguments are fixed
    const oc = (...a) => (process.platform === 'win32' ? run('cmd.exe', ['/d', '/c', 'opencode', ...a]) : run('opencode', a));
    try { if (/https?:\/\//.test(oc('service', 'status'))) { oc('reload'); log('opencode: reloaded the background server'); } }
    catch (e) { log(`opencode: reload skipped (${e.message})`); }
  }
  if (!DRY) state.baselined = true;
}

async function withLock(fn) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  try { if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs < 15 * 60e3) { console.log('another sync is running'); return false; } } catch {}
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  try { await fn(); } finally { fs.rmSync(LOCK_FILE, { force: true }); }
  return true;
}
function flushLog() {
  if (DRY || !lines.length) return;
  const old = (read(LOG_FILE) || '').split('\n').filter(Boolean);
  fs.writeFileSync(LOG_FILE, [...old, ...lines].slice(-3000).join('\n') + '\n');
  lines.length = 0;
}

function status() {
  const ds = Object.values(state.decisions);
  const pending = ds.filter((d) => d.status === 'pending');
  console.log(`pending review: ${pending.length}`);
  for (const d of pending) console.log(`  ${d.kind.padEnd(8)} ${d.name}  (from ${d.from})`);
  const session = ds.filter((d) => d.status === 'approved' && Object.values({ ...(d.harness || {}), x: d.mode || DEFAULT_MODE[d.kind] }).includes('session'));
  console.log(`session items: ${session.map((d) => d.name).join(', ') || '(none)'}`);
  const by = {};
  for (const k of Object.keys(state.owned)) { const [h, kind] = k.split('|'); by[`${h} ${kind}`] = (by[`${h} ${kind}`] || 0) + 1; }
  console.log('synced copies/links:');
  for (const [k, n] of Object.entries(by).sort()) console.log(`  ${k}: ${n}`);
  for (const [dir, p] of Object.entries(state.projects)) console.log(`project ${dir}: ${p.items.join(', ')}`);
  console.log(`state: ${STATE_FILE}\nlog:   ${LOG_FILE}`);
}

function review() {
  const page = fs.readFileSync(path.join(REPO, 'review.html'), 'utf8');
  const token = crypto.randomBytes(16).toString('hex');
  const server = http.createServer((req, res) => {
    const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) return send(403, '{}');
    if (req.method === 'GET' && req.url === '/') return send(200, page, 'text/html; charset=utf-8');
    if (req.headers['x-token'] !== token) return send(403, '{}');
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 1e5) req.destroy(); });
    req.on('end', async () => {
      state = loadState(); // the scheduled task may have changed it meanwhile
      if (req.url === '/api/items') {
        const fileKinds = ['claude', 'opencode', 'agy'], mcpKinds = ['claude', 'codex', 'opencode', 'agy'];
        const supports = { skill: state.harnesses, mcp: state.harnesses.filter((h) => mcpKinds.includes(h)),
          agent: state.harnesses.filter((h) => fileKinds.includes(h)), command: state.harnesses.filter((h) => fileKinds.includes(h)) };
        return send(200, JSON.stringify({ harnesses: state.harnesses, supports, defaults: DEFAULT_MODE,
          projects: Object.entries(state.projects).map(([dir, p]) => ({ dir, items: p.items })),
          items: Object.entries(state.decisions).map(([key, d]) => ({ key, ...d })) }));
      }
      if (req.method === 'POST' && req.url === '/api/decide') {
        // a running sync would overwrite this change when it saves; ask the page to retry instead
        try { if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs < 15 * 60e3) return send(409, '{"busy":true}'); } catch {}
        let b; try { b = JSON.parse(body || '{}'); } catch { return send(400, '{}'); }
        const d = state.decisions[b.key];
        if (!d) return send(400, '{}');
        if (b.status && ['approved', 'rejected', 'pending'].includes(b.status)) d.status = b.status;
        if (b.mode && MODES.includes(b.mode)) d.mode = b.mode;
        if (b.harness && typeof b.harness === 'object') {
          for (const [h, m] of Object.entries(b.harness)) {
            if (!/^[\w.-]+$/.test(h)) continue;
            d.harness ||= {};
            if (m === null) delete d.harness[h]; else if (MODES.includes(m)) d.harness[h] = m;
          }
        }
        d.reviewed = TODAY;
        saveState();
        return send(200, '{}');
      }
      if (req.method === 'POST' && req.url === '/api/sync') {
        const ok = await withLock(async () => { await syncAll(); saveState(); });
        if (!ok) log('another sync is running; try again in a minute');
        const out = [...lines];
        flushLog();
        return send(200, JSON.stringify(out));
      }
      send(404, '{}');
    });
  });
  server.listen(Number(process.env.HARNESS_SYNC_PORT) || 0, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${server.address().port}/#${token}`;
    console.log(`Review page: ${url}\nCtrl+C to stop.`);
    if (process.env.HARNESS_SYNC_NO_OPEN) return;
    if (process.platform === 'win32') spawnSync('cmd', ['/c', 'start', '', url], { windowsHide: true });
    else spawnSync(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
  });
}

function installTask() {
  if (process.platform !== 'win32') { console.log(`Add to crontab:\n*/10 * * * * "${process.execPath}" "${SCRIPT}" sync`); return; }
  const tr = `conhost.exe --headless "${process.execPath}" "${SCRIPT}" sync`;
  run('schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', '10', '/TN', 'harness-sync', '/TR', tr]);
  console.log('Scheduled task "harness-sync" runs every 10 minutes.');
}

const argv = process.argv.slice(2);
const cmd = argv.find((a) => !a.startsWith('--')) || 'sync';
const rest = argv.slice(argv.indexOf(cmd) + 1);
state = loadState();
if (cmd === 'sync') { await withLock(async () => { await syncAll(); saveState(); }); flushLog(); }
else if (cmd === 'review') review();
else if (cmd === 'status') status();
else if (cmd === 'run') runHarness(rest[0], rest.slice(1));
else if (cmd === 'project') await withLock(async () => projectCmd(rest));
else if (cmd === 'install-task') installTask();
else if (cmd === 'uninstall-task') { run('schtasks', ['/Delete', '/F', '/TN', 'harness-sync']); console.log('Scheduled task removed.'); }
else { console.log('usage: harness-sync.mjs [sync|review|status|run <harness>|project <dir>|install-task|uninstall-task] [--dry-run]'); process.exitCode = 1; }
