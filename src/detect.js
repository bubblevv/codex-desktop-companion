'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const cap = require('../skills/resume-text-only/scripts/cap.json');
const capMessage = new RegExp(cap.message, 'i');
const CLIENT = 'pirten_handoff';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOK = value => typeof value === 'string' && UUID.test(value);
const MAX_AGE = 120_000;
const CLIENTS = new Set(['codex_vscode', CLIENT]);

function plainPath(value) {
  return path.normalize(path.toNamespacedPath(value).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, ''));
}
function key(value) {
  return plainPath(path.resolve(value)).toLowerCase();
}
function command(id) {
  if (!idOK(id)) throw Error('会话编号无效');
  return 'codex resume ' + id;
}

// Match the *final*, structured upstream error, never model/user/tool text or retry logs.
function capped(payload) {
  if (payload?.type !== 'task_complete' || !idOK(payload.turn_id)) return false;
  let message = payload.error?.message;
  if (typeof message !== 'string' || message.length > 16384) return false;
  let error;
  try {
    error = JSON.parse(message)?.error;
    if (typeof error?.message !== 'string' ||
        (error.endpoint != null && error.endpoint !== '/responses') ||
        (error.upstream_status != null && Number(error.upstream_status) !== 400) ||
        (error.provider != null && !/^Pirten\s+开发者计划(?:\s|$)/i.test(error.provider))) return false;
    message = error.message;
  } catch {
    // Older versions store the formatted proxy message directly.
  }
  return capMessage.test(message);
}

function lastFailure(text, since, now, recheck, maxAge = MAX_AGE) {
  const lines = text.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= 0; --i) {
    let item;
    try { item = JSON.parse(lines[i]); } catch { return null; }
    if (item?.type !== 'event_msg') continue;
    const p = item.payload;
    if (['task_started','turn_aborted','user_message','turn_started','thread_rolled_back','thread_goal_cleared'].includes(p?.type) ||
        (p?.type === 'item_completed' && p.item?.type === 'UserMessage')) return null;
    if (p?.type !== 'task_complete') continue;
    const at = Date.parse(item.timestamp);
    const selected = recheck && recheck.turnId === p.turn_id && recheck.at === at && now - at <= 1800000;
    if (!Number.isFinite(at) || (!selected && at < Math.max(since, now - maxAge)) ||
        at > now + 2000 || !capped(p)) return null;
    return {at, turnId: p.turn_id};
  }
  return null;
}

function eligible(row, home, roots, clients=CLIENTS) {
  if (!row || row.source !== 'vscode' || !clients.has(row.originator) || row.archived ||
      row.agent_path || row.attached_thread_parent_id || !idOK(row.id) ||
      !row.cwd || !row.rollout_path || !roots.has(key(row.cwd))) return false;
  const rel = path.relative(key(path.join(home, 'sessions')), key(row.rollout_path));
  return !rel.startsWith('..') && !path.isAbsolute(rel) &&
    path.basename(rel).endsWith('-' + row.id.toLowerCase() + '.jsonl');
}

function tail(file, size, limit = 98304) {
  const len = Math.min(limit, size);
  const buffer = Buffer.alloc(len);
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.readSync(fd, buffer, 0, len, size - len) !== len) return '';
    const s = buffer.toString('utf8');
    if (!s.endsWith('\n')) return '';
    return len < size ? s.slice(s.indexOf('\n') + 1) : s;
  } finally { fs.closeSync(fd); }
}

function readDb(home, fn) {
  const file = path.join(home, 'state_5.sqlite');
  const db = new DatabaseSync(file, {readOnly: true, allowExtension: false});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100');
    return fn(db);
  } finally { db.close(); }
}

const fields = 'id, source, originator, archived, cwd, rollout_path, agent_path, attached_thread_parent_id, ' +
  'created_at, model, model_provider, reasoning_effort, project_id, history_mode, name';

function recent(home, roots, since, now, seen, scope) {
  const rows = readDb(home, db => db.prepare('SELECT ' + fields + (scope?.extra || '') + ' FROM threads WHERE ' +
    "source='vscode' AND archived=0 AND updated_at>=? ORDER BY updated_at DESC")
    .all(Math.floor((Math.max(since, now - MAX_AGE) - 15000) / 1000)));
  const ids = new Set();
  const failures = [];
  for (const row of rows) {
    if (!(scope?.eligible || eligible)(row, home, roots)) continue;
    ids.add(row.id);
    try {
      const {size,mtimeMs} = fs.statSync(row.rollout_path);
      const stamp = size + ':' + mtimeMs;
      // Windows can keep mtime at the writer's open time. It is only a cache
      // hint. The task_complete timestamp decides whether the failure is new.
      if (seen.get(row.id) === stamp) continue;
      const data = tail(row.rollout_path, size);
      if (!data) continue;
      const event = lastFailure(data, since, now);
      if (event) failures.push({...row,...event});
      seen.set(row.id, stamp);
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  for (const id of seen.keys()) if (!ids.has(id)) seen.delete(id);
  return failures;
}

function recheckFailure(home, roots, ref, since) {
  if (!idOK(ref?.id) || !idOK(ref.turnId) || !Number.isFinite(ref.at)) return null;
  const row = readDb(home, db => db.prepare('SELECT ' + fields + ' FROM threads WHERE id=?').get(ref.id));
  if (!eligible(row, home, roots)) return null;
  const event = lastFailure(tail(row.rollout_path,fs.statSync(row.rollout_path).size),since,Date.now(),ref);
  if (!event || event.turnId !== ref.turnId || event.at !== ref.at) return null;
  return {...row,...event,recheck:ref};
}

// Only an explicit user repair may look back beyond the automatic detection window.
function repairSource(home, roots, entry) {
  if (!idOK(entry?.source) || !idOK(entry.turn) || !idOK(entry.child)) return null;
  const row = readDb(home, db => db.prepare('SELECT ' + fields + ' FROM threads WHERE id=?').get(entry.source));
  if (!eligible(row, home, roots) || key(row.cwd)!==key(entry.cwd)) return null;
  const event = lastFailure(tail(row.rollout_path,fs.statSync(row.rollout_path).size),0,Date.now(),null,86400000);
  return event?.turnId===entry.turn ? {...row,...event} : null;
}

function current(home, roots, job, since, scope) {
  const row = readDb(home, db => db.prepare('SELECT ' + fields + (scope?.extra || '') + ' FROM threads WHERE id=?').get(job.id));
  if (!(scope?.eligible || eligible)(row, home, roots) || key(row.cwd) !== key(job.cwd)) return false;
  if (scope && !scope.unchanged(row,job)) return false;
  const event = lastFailure(tail(row.rollout_path, fs.statSync(row.rollout_path).size), since, Date.now(),job.recheck);
  return event?.turnId === job.turnId && (!scope || event.at===job.at);
}

function resumed(home, job) {
  const prefix = command(job.id);
  const rows = readDb(home, db => db.prepare(
    "SELECT id,cwd FROM threads " +
    "WHERE source='vscode' AND created_at>=? AND id<>? AND instr(lower(first_user_message),?)>0")
    .all(Math.floor(job.at/1000) - 30, job.id, prefix.toLowerCase()));
  return rows.find(r => key(r.cwd) === key(job.cwd))?.id;
}

function started(home, job, child) {
  const target = readDb(home, db => db.prepare(
    'SELECT cwd,first_user_message FROM threads WHERE id=?').get(child));
  return !!target && key(target.cwd) === key(job.cwd) && target.first_user_message.trim() === command(job.id);
}

module.exports = { CAP_WINDOW_MS:cap.windowMs, CLIENT, MAX_AGE, idOK, key, plainPath, command, capped, lastFailure, eligible, recent, current, resumed, started, recheckFailure, repairSource, readDb };
