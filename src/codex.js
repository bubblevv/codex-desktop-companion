'use strict';

const {spawn} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {createInterface} = require('node:readline');
const {CLIENT, command, idOK, plainPath, key, readDb} = require('./detect');
const names = require('./names');
const {version} = require('../package.json');

// Use the app-server bundled with this window's Codex extension. No shell, API
// credentials, pasted input or direct writes to Codex storage are needed.
async function session(options, action) {
  const {bin, home, cwd, signal} = options;
  signal?.throwIfAborted();
  const env = {...process.env, CODEX_HOME:home};
  for (const name of ['CODEX_THREAD_ID','CODEX_TURN_ID','CODEX_INTERNAL_ORIGINATOR_OVERRIDE']) delete env[name];
  const p = spawn(bin, ['app-server', '--listen', 'stdio://'], {
    cwd, env, windowsHide:true, stdio:['pipe','pipe','ignore'], signal
  });
  const reader = createInterface({input:p.stdout, crlfDelay:Infinity});
  const pending = new Map();
  let closed = false;
  const finished = new Promise(resolve => {
    function done() {
      closed = true;
      for (const {fail} of pending.values()) fail(Error('Codex 本地接口已退出'));
      resolve();
    }
    // A helper can inherit the output pipe and keep it open after the server
    // exits. Close the unused reader once the server itself has gone away.
    p.on('exit', () => { if (!pending.size) p.stdout.destroy(); });
    p.on('close', done);
    p.on('error', done);
    p.stdin.on('error', done);
    reader.on('error', done);
  });
  const write = value => p.stdin.write(JSON.stringify(value) + '\n');
  reader.on('line', line => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method && m.id != null) {
      // Background delivery must never approve tools, provide answers or log in.
      write({id:m.id, error:{code:-32601,message:'Not supported by the handoff client'}});
      options.onInteraction?.();
      return;
    }
    if (m.method==='turn/started' || m.method==='turn/completed') {
      options.onTurn?.(m.params?.threadId,m.params?.turn?.id,m.method==='turn/started');
      return;
    }
    if (m.method==='item/completed') {
      const {threadId,turnId,item}=m.params||{};
      // Only final, user-visible assistant items. Never preview tool output,
      // reasoning, partial deltas or the user's own steering messages.
      if(item?.type==='agentMessage' && typeof item.text==='string')
        options.onAssistant?.(threadId,turnId,item.text);
      return;
    }
    const handler = pending.get(m.id);
    if (!handler) return;
    if (m.error) {
      // JSON-RPC error codes are integers. Do not echo arbitrary server text.
      const code=Number.isSafeInteger(m.error.code)?m.error.code:'unknown';
      handler.fail(Error(handler.method + ' 失败 (' + code + ')'));
    }
    else handler.ok(m.result);
  });
  function call(method, params) {
    if (closed) throw Error('Codex 本地接口不可用');
    signal?.throwIfAborted();
    const id = randomUUID();
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => fail(Error(method + ' 超时')), 20000);
      function clear() { clearTimeout(timer); pending.delete(id); }
      function fail(err) { clear(); reject(err); }
      function ok(data) { clear(); resolve(data); }
      pending.set(id,{ok,fail,method});
      write({id,method,params});
    });
  }
  try {
    await call('initialize',{clientInfo:{name:options.client || CLIENT,version},capabilities:{experimentalApi:true}});
    write({method:'initialized',params:{}});
    return await action(call);
  } finally {
    reader.close();
    p.stdin.end();
    const timer = setTimeout(() => p.kill(), 4000);
    try { await finished; } finally { clearTimeout(timer); }
  }
}

async function create(options, job, series = names.series(options.home,job)) {
  return session(options, async call => {
    const params = {
      cwd: plainPath(job.cwd), model:job.model, modelProvider:job.model_provider,
      threadSource:options.client || CLIENT, historyMode:job.history_mode || 'legacy',
      // The server only persists changed settings. Stage a different effort on
      // the empty thread and save the source value before any input is queued.
      ...(job.reasoning_effort ? {config:{model_reasoning_effort:job.reasoning_effort === 'low' ? 'medium' : 'low'}} : {}),
      ...(job.project_id ? {projectId:job.project_id} : {})
    };
    const result = await call('thread/start', params);
    const target = result?.thread;
    if (!idOK(target?.id) || target.id === job.id || !target.cwd ||
        key(target.cwd) !== key(job.cwd) || target.ephemeral) throw Error('无法验证新会话或工作目录');
    // Giving an idle thread a name persists its metadata before it has a user turn.
    await call('thread/name/set',{threadId:target.id, name:names.label(series,1)});
    // VS Code uses its explicit Full Access setting. Desktop supplies its own
    // source-checked profile. Neither changes the user's global configuration.
    await call('thread/settings/update',{threadId:target.id, model:job.model,
      ...(options.profile || {permissions:':danger-full-access',approvalPolicy:'never'}),
      ...(job.reasoning_effort ? {effort:job.reasoning_effort} : {})});
    return target.id;
  });
}

// Queue only after the creating app-server releases the thread. The next
// owner consumes this single input on resume, without a second turn/start.
async function enqueue(options, source, child) {
  if (!idOK(child) || child === source) throw Error('新会话编号无效');
  const text = command(source);
  return session(options, async call => {
    const before = await call('thread/queue/list',{threadId:child});
    if (before?.data?.length !== 0) throw Error('新会话已有排队输入');
    const id = randomUUID();
    const queued = await call('thread/queue/add',{threadId:child,
      clientUserMessageId:id,input:[{type:'text',text}]});
    if (queued?.queuedSubmission?.clientUserMessageId !== id ||
        queued.queuedSubmission.input?.[0]?.text !== text) throw Error('无法确认恢复命令已排队');
    return id;
  });
}

async function queueMatches(call, source, child, id) {
  if (![source,child,id].every(idOK) || source===child) return false;
  const {data}=await call('thread/queue/list',{threadId:child});
  const item=data?.[0];
  return data?.length===1 && item?.clientUserMessageId===id && item.input?.length===1 &&
    item.input[0].type==='text' && item.input[0].text===command(source);
}

// A stalled editor may have a bound Goal but never consume its original input.
async function stillQueued(options, source, child, id) {
  return session(options, call=>queueMatches(call,source,child,id));
}

// In legacy history mode the first user message overwrites SQLite's title
// while the app-server still returns the name set before opening the editor.
// Refresh that index only for the confirmed, unedited automatic handoff.
async function syncTitle(options, source, child, name) {
  const text = command(source);
  const unchanged = () => readDb(options.home,db=>{
    const r = db.prepare('SELECT cwd,name,title,first_user_message,source,originator,thread_source,archived ' +
      'FROM threads WHERE id=?').get(child);
    const client=options.client || CLIENT;
    return r && !r.archived && r.source==='vscode' && r.originator===client && r.thread_source===client &&
      key(r.cwd)===key(options.cwd) && !r.name && r.title===text && r.first_user_message===text;
  });
  if (!idOK(child) || child===source || !unchanged()) return;
  await session(options,async call=>{
    const {thread} = await call('thread/read',{threadId:child,includeTurns:false});
    if (thread?.id!==child || thread.name!==name || !unchanged()) return;
    await call('thread/name/set',{threadId:child,name});
  });
}

module.exports = {session, create, enqueue, queueMatches, stillQueued, syncTitle};
