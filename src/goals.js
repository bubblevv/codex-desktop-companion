'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {DatabaseSync} = require('node:sqlite');
const {idOK, key, command, readDb, CLIENT, CAP_WINDOW_MS} = require('./detect');
const {redact, containsSensitive} = require('./privacy');

// Only inspect IDs validated by the handoff. Never import goal text from a prompt
// or write to the database. Keep the millisecond timestamps for race detection.
function read(home, id) {
  if (!idOK(id)) throw Error('无效 Goal 会话编号');
  const file = path.join(home, 'goals_1.sqlite');
  if (!fs.existsSync(file)) return null;
  const db = new DatabaseSync(file, {readOnly:true, allowExtension:false});
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=300');
    return db.prepare(`SELECT thread_id,goal_id,objective,status,token_budget,tokens_used,updated_at_ms
      FROM thread_goals WHERE thread_id=?`).get(id) || null;
  } finally { db.close(); }
}

// job comes from a verified terminal cap. Carry a simultaneous automatic block
// into the successor only; the old goal and unrelated stops remain untouched.
function plan(row, job) {
  if (!row) return {note:'原会话没有 Goal'};
  const capBlocked = row.status === 'blocked' && idOK(job.turnId) && Number.isSafeInteger(job.at) &&
    Number.isSafeInteger(row.updated_at_ms) && Math.abs(row.updated_at_ms-job.at) <= CAP_WINDOW_MS;
  if (!capBlocked && row.status !== 'active') return {note:'原 Goal 为 ' + redact(row.status) + '，不自动重启'};
  const {token_budget:limit,tokens_used:used} = row;
  if (typeof row.objective !== 'string' || !row.objective.trim() || row.thread_id !== job.id || !Number.isSafeInteger(used) || used < 0 ||
      (limit !== null && (!Number.isSafeInteger(limit) || limit <= used))) {
    return {note:'原 Goal 无效或预算已耗尽'};
  }
  if (containsSensitive(row.objective)) {
    return {redacted:true, note:'原 Goal 包含敏感信息，已停止自动复制，请在新会话核对脱敏后的目标'};
  }
  return {row:{...row}, capBlocked, budget:limit === null ? null : limit-used};
}

function sameSource(a, b) {
  return a && b && ['thread_id','goal_id','objective','status','token_budget','tokens_used','updated_at_ms']
    .every(k => a[k] === b[k]);
}

// Validate the source/child pair again at the boundary of a native goal mutation.
function related(home, job, child, delivered, client=CLIENT) {
  return readDb(home, db => {
    const get = db.prepare(`SELECT source,originator,thread_source,cwd,archived,agent_path,
      attached_thread_parent_id,first_user_message FROM threads WHERE id=?`);
    const a=get.get(job.id), b=get.get(child);
    return [a,b].every(r=>r && r.source==='vscode' && !r.archived && !r.agent_path &&
      !r.attached_thread_parent_id && key(r.cwd)===key(job.cwd)) &&
      b.originator===client && b.thread_source===client &&
      (b.first_user_message || '').trim()===(delivered ? command(job.id) : '');
  });
}

// Several independent tasks can share a workspace. Do not pick the most recent
// unrelated conversation or an earlier link whose child has since filled up.
function candidates(entries, lookup, now=Date.now()) {
  const parents=new Set(entries.map(e=>e.source));
  return entries.filter(e=>idOK(e.source) && idOK(e.child) && !parents.has(e.child) &&
    now-e.time<=86400000 && !lookup(e.child) && ['active','blocked'].includes(lookup(e.source)?.status));
}

function matches(goal, child, proposal) {
  return goal?.threadId===child && goal.status==='active' &&
    goal.objective===proposal.row.objective && goal.tokenBudget===proposal.budget;
}

async function bind(call, child, proposal, userRequested, valid) {
  const {row:source,budget,capBlocked}=proposal;
  const row=source && {...source};
  if (containsSensitive(row?.objective)) throw Error('Goal 包含敏感信息，已停止自动复制');
  if (!row || !idOK(child) || row.thread_id===child ||
      !(row.status==='active' || (row.status==='blocked' && capBlocked))) throw Error('Goal 不符合续接条件');
  const get = async threadId => (await call('thread/goal/get',{threadId})).goal;
  const src=await get(row.thread_id);
  if (src?.threadId!==row.thread_id || src.status!==row.status || src.objective!==row.objective ||
      src.tokenBudget!==row.token_budget || src.tokensUsed!==row.tokens_used) throw Error('原 Goal 已改变');
  if (await get(child) !== null) throw Error('新会话已有 Goal，不覆盖');
  if (!valid()) throw Error('会话或 Goal 已改变，取消绑定');
  await call('thread/goal/set',{threadId:child, origin:userRequested?'user':'automatic',
    objective:row.objective,status:'active',...(budget===null?{}:{tokenBudget:budget})});
  if (!matches(await get(child),child,proposal)) throw Error('未确认新 Goal 生效');
}

async function transfer(opts, job, child, proposal, userRequested, valid, delivered=false) {
  if (containsSensitive(proposal?.row?.objective)) throw Error('Goal 包含敏感信息，已停止自动复制');
  const {session}=require('./codex');
  await session(opts, async call => {
    if (!delivered) {
      const {data}=await call('thread/queue/list',{threadId:child});
      if (data?.length!==1 || data[0].input?.length!==1 || data[0].input[0].text!==command(job.id))
        throw Error('恢复队列已变化');
    }
    await bind(call, child, proposal, userRequested, () => valid() &&
      related(opts.home,job,child,delivered) && sameSource(read(opts.home,job.id),proposal.row));
  });
}

// Only reopen an undelivered, still-empty handoff. A pause, a new goal with
// identical text or a changed source must invalidate the original snapshot.
function waiting(home, job, child, proposal, initial) {
  return initial?.thread_id===child && idOK(initial.goal_id) && initial.status==='active' &&
    initial.tokens_used===0 && initial.objective===proposal.row.objective && initial.token_budget===proposal.budget &&
    sameSource(read(home,child),initial) && sameSource(read(home,job.id),proposal.row) &&
    related(home,job,child,false);
}

function verified(home, child, proposal) {
  const row=read(home,child);
  return row?.status==='active' && row.objective===proposal.row.objective && row.token_budget===proposal.budget;
}

module.exports={read,plan,related,bind,transfer,verified,sameSource,candidates,waiting};
