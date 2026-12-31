'use strict';

const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const CLIENT = 'pirten_handoff';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const idOK = value => typeof value === 'string' && UUID.test(value);
const CLIENTS = new Set(['codex_vscode', CLIENT]);

function plainPath(value) {
  return path.normalize(path.toNamespacedPath(value).replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, ''));
}
function key(value) {
  return plainPath(path.resolve(value)).toLowerCase();
}
function eligible(row, home, roots) {
  if (!row || row.source !== 'vscode' || !CLIENTS.has(row.originator) || row.archived ||
      row.agent_path || row.attached_thread_parent_id || !idOK(row.id) ||
      !row.cwd || !row.rollout_path || !roots.has(key(row.cwd))) return false;
  return isRollout(row,home);
}
function isRollout(row, home) {
  if (!idOK(row.id) || !row.rollout_path) return false;
  const rel = path.relative(key(path.join(home, 'sessions')), key(row.rollout_path));
  return !rel.startsWith('..') && !path.isAbsolute(rel) &&
    path.basename(rel).endsWith('-' + row.id.toLowerCase() + '.jsonl');
}

function readDb(home, fn) {
  const file = path.join(home, 'state_5.sqlite');
  const db = new DatabaseSync(file, {readOnly: true, allowExtension: false});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100');
    return fn(db);
  } finally { db.close(); }
}

module.exports = { idOK, key, eligible, isRollout, readDb };
