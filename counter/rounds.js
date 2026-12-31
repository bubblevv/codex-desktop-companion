'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {readDb,isRollout,key}=require('./sessions');

// The proxy groups concurrent agents under one session ID. Limit the lookup
// to this session's descendants, never other conversations in the workspace.
function branches(home,row) {
  return readDb(home,db=>{
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'").get()) return [];
    return db.prepare(
      'WITH RECURSIVE family(id) AS (SELECT ? UNION '+
      'SELECT e.child_thread_id FROM thread_spawn_edges e JOIN family f ON e.parent_thread_id=f.id) '+
      'SELECT t.id,t.rollout_path,t.cwd FROM threads t JOIN family f ON f.id=t.id WHERE t.id<>?'
    ).all(row.id,row.id).filter(t=>t.cwd && key(t.cwd)===key(row.cwd));
  });
}

// Keep only a bounded prefix. Tool outputs and attached images may be many
// megabytes. Only token_usage_record needs a complete JSON object.
async function* headers(file) {
  const prefix=Buffer.alloc(4096);
  let used=0;
  for await (const chunk of fs.createReadStream(file)) {
    let start=0;
    while (start<chunk.length) {
      const end=chunk.indexOf(10,start);
      used+=chunk.copy(prefix,used,start,end<0 ? chunk.length : end);
      if (end<0) break;
      yield prefix.toString('utf8',0,used);
      used=0;
      start=end+1;
    }
  }
  // A partially written last line will be picked up on the next refresh.
}

async function scan(file,thread,session,target) {
  let users=0, assistant=0, pending=false, match, last;
  function finishBlock() {
    if (pending) assistant++;
    pending=false;
  }
  for await (const line of headers(file)) {
    const record=/^\{\s*"timestamp"\s*:\s*"[^"]+",\s*(?:"ordinal"\s*:\s*\d+,\s*)?"type"\s*:\s*"(\w+)"/.exec(line)?.[1];
    if (!record || record==='compacted') return;
    if (record==='event_msg' && /"payload"\s*:\s*\{\s*"type"\s*:\s*"(?:thread_rolled_back|context_compacted)"/.test(line)) return;
    if (record==='response_item') {
      const kind=/"payload"\s*:\s*\{\s*"type"\s*:\s*"(\w+)"/.exec(line)?.[1];
      if (!kind) return;
      if (kind==='message') {
        const role=/"role"\s*:\s*"(\w+)"/.exec(line.split('"content"',1)[0])?.[1];
        if (!role) return;
        if (role==='user') { finishBlock(); users++; }
        else if (role==='assistant') pending=true;
        else if (role==='developer' || role==='system') finishBlock();
      } else if (kind==='function_call_output' || kind==='custom_tool_call_output') {
        finishBlock();
      } else if (kind==='reasoning' || kind==='function_call' || kind==='custom_tool_call') {
        // Commentary, reasoning and tool calls can belong to the same step.
        pending=true;
      }
    } else if (record==='token_usage_record') {
      const p=JSON.parse(line).payload;
      const u=p.usage;
      if (p.thread_id!==thread || p.session_id!==session) return;
      last=pending && users ? {users,assistant} : undefined;
      if (u?.input_tokens===target.input && u.output_tokens===target.output &&
          (target.cached==null || u.cached_input_tokens===target.cached)) {
        // Snapshot the input before committing this response. A cap, retry or
        // later user input must never change the snapshot for this request.
        if (!last || match) return;
        match={...last,branch:thread!==session};
      }
      finishBlock();
    }
  }
  return {match,last};
}

async function inputRounds(home,row,target) {
  if (!target || !isRollout(row,home)) return;
  try {
    const sessions=await fs.promises.realpath(path.join(home,'sessions'));
    let match,main;
    for (const thread of [row,...branches(home,row)]) {
      if (!isRollout(thread,home)) return;
      const file=await fs.promises.realpath(thread.rollout_path);
      if (!isRollout({...thread,rollout_path:file},path.dirname(sessions))) return;
      const result=await scan(file,thread.id,row.id,target);
      if (!result || (match && result.match)) return;
      if (thread.id===row.id) main=result.last;
      if (result.match) match=result.match;
    }
    // A late child may finish after the main request. Show both histories
    // without inferring which one was retained by the provider.
    if (match?.branch && main) match.main=main;
    return match;
  } catch {
    // Missing or incompatible rollouts do not affect the proxy measurements.
  }
}

module.exports={inputRounds};
