'use strict';

const path = require('node:path');
const {CLIENT, idOK, key, plainPath, readDb} = require('./detect');
const {redact} = require('./privacy');

// Legacy threads store their generated title in title. Paginated threads use
// name. Never use the raw first prompt or a resume command as a title.
function clean(value) {
  const text = redact(value).replace(/\s+/g,' ').trim();
  if (!text || idOK(text) || /^codex resume\b/i.test(text) ||
      /^(?:恢复\s*Codex\s*会话|Resume Codex session)(?:\s+[0-9a-f-]{8,36})?$/i.test(text)) return '';
  return text.replace(/(?: · 续接 [0-9a-f]{8})+$/i,'');
}

function resolve(job, entries, lookup) {
  const cwd = key(job.cwd);
  const parents = new Map(entries.filter(h=>h.cwd && key(h.cwd)===cwd && idOK(h.child) && idOK(h.source))
    .map(h=>[h.child,h.source]));
  const seen = new Set();
  let id = job.id, base = '', round = 1;
  while (idOK(id) && !seen.has(id)) {
    seen.add(id);
    const row = lookup(id) || (id===job.id ? job : null);
    if (row && (key(row.cwd)!==cwd || row.agent_path || row.attached_thread_parent_id ||
        row.thread_source==='subagent' || (row.source && row.source!=='vscode'))) break;
    // A meaningful manual title or additional instructions start a new series.
    // Older bare resumes often have only "恢复 Codex 会话 <id>" as their title.
    const title = clean(row?.name) || clean(row?.title);
    const automatic = [CLIENT,'pirten_desktop'].includes(row?.originator) && row.thread_source===row.originator;
    const placeholder = !title && ['codex_vscode','codex_work_desktop','Codex Desktop'].includes(row?.originator) && ['user','agent_created_thread'].includes(row.thread_source);
    let parent = parents.get(id);
    if (!parent && (automatic || placeholder)) {
      const match = /^codex resume (\S+)$/i.exec(row.first_user_message?.trim());
      if (idOK(match?.[1])) parent = match[1].toLowerCase();
    }
    if (!parent || seen.has(parent)) {
      base = title;
      break;
    }
    id = parent;
    round++;
  }
  return {base:redact(base || path.basename(plainPath(job.cwd)) || 'Codex'), round};
}

function series(home, job, entries = []) {
  // Look up a handful of IDs only at handoff/status time, never on every poll.
  if (home) {
    try {
      return readDb(home,db=>{
        const query = db.prepare("SELECT id,cwd,source,originator,thread_source,agent_path,attached_thread_parent_id,name," +
          "CASE WHEN title<>coalesce(first_user_message,'') THEN title END AS title," +
          "CASE WHEN length(first_user_message)<=64 THEN first_user_message END AS first_user_message FROM threads WHERE id=?");
        return resolve(job,entries,id=>query.get(id));
      });
    } catch {
      // If the index is briefly busy, a local title is optional for recovery.
    }
  }
  return resolve(job,entries,()=>null);
}

function label({base,round}, offset = 0) {
  return (redact(base).replace(/\s+/g,' ').trim() || 'Codex') + ' · 第 ' + (round + offset) + ' 轮';
}

module.exports = {series, label};
