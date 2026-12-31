'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {setTimeout:wait} = require('node:timers/promises');
const detect = require('./detect');
const codex = require('./codex');
const names = require('./names');
const goals = require('./goals');
const {redact} = require('./privacy');

function claim(storage, id) {
  if (!detect.idOK(id)) throw Error('原会话编号无效');
  fs.mkdirSync(storage,{recursive:true});
  const file = path.join(storage, id + '.jsonl');
  try { fs.writeFileSync(file,'',{flag:'wx'}); }
  catch(e) { if (e.code === 'EEXIST') return null; throw e; }
  return data => {
    const entry={time:Date.now(),...data};
    // Paths and IDs remain exact for local handoff lookup and race checks.
    for(const field of ['state','goalState','code'])if(typeof entry[field]==='string')entry[field]=redact(entry[field]);
    fs.appendFileSync(file,JSON.stringify(entry)+'\n');
  };
}

function history(storage) {
  if (!fs.existsSync(storage)) return [];
  const entries = [];
  for (const file of fs.readdirSync(storage)) {
    if (!file.endsWith('.jsonl') || !detect.idOK(file.slice(0,-6))) continue;
    const lines = fs.readFileSync(path.join(storage,file),'utf8').trim().split('\n');
    let entry;
    for (const line of lines) {
      try { entry = {...entry, ...JSON.parse(line)}; } catch { break; }
    }
    if (entry?.source) entries.push(entry);
  }
  return entries.sort((a,b)=>b.time-a.time);
}

async function run(options, job, services = {...codex, ...detect, wait}) {
  const {storage, home, signal, log, open, active, notify} = options;
  const opts = {...options, cwd:detect.plainPath(job.cwd)};
  const valid = () => !signal.aborted && active() &&
    services.current(home, options.roots(), job, options.since);
  const shouldSkip = () => !valid() || services.resumed(home,job);
  if (shouldSkip()) return;
  const save = claim(storage,job.id);
  if (!save) return;
  const info = {source:job.id,turn:job.turnId,cwd:opts.cwd};
  const entries = history(storage);
  const series = names.series(home,job,entries);
  const sourceLabel = names.label(series), targetLabel = names.label(series,1);
  let child, proposal, initial, bound=false;
  const record = (state, extra = {}) => {
    state=redact(state);
    save({state,...extra});
    log(redact((child ? targetLabel : sourceLabel) + '  ' + state));
  };
  record('已识别会话上限', info);
  try {
    const prior = entries.find(h => h.child === job.id);
    if (prior && job.at - prior.time < 60_000) {
      record('新会话一分钟内再次触顶，已停止连续接续');
      notify('新会话立即再次触顶，已停止自动接续。请检查服务商返回的限制。',job);
      return;
    }
    if (shouldSkip()) { record('原会话有更新、已手动恢复或已暂停'); return; }
    try {
      proposal=goals.plan(goals.read(home,job.id),job);
      if (proposal.capBlocked) record('已识别触顶时的 Goal 阻塞，将在新会话自动续接');
      if (proposal.note) record(proposal.note,{goalState:proposal.note});
    } catch {
      proposal=null;
      record('读取 Goal 失败',{goalState:'未确认 Goal，按文本续接'});
      notify('无法读取原 Goal，按文本续接，请在新会话核对。',job);
    }
    if (shouldSkip()) { record('已暂停或原会话有更新'); return; }
    child = await services.create(opts,job,series);
    record('已创建新会话',{child});
    if (shouldSkip()) { record('已取消发送，原会话有更新、已手动恢复或已暂停'); return; }
    const messageId=await services.enqueue(opts,job.id,child);
    record('已排队');
    if (!valid()) { record('未打开，恢复消息在新会话队列中'); return; }
    if (proposal?.row) {
      try {
        await (services.transfer || goals.transfer)(opts,job,child,proposal,false,valid);
        bound=true;
        record('已写入并读回新 Goal',{goalState:'新 Goal 已绑定，等待接收消息'});
      } catch (e) {
        if (signal.aborted) return;
        record('未确认 Goal：' + e.message,{goalState:'未确认，需核对'});
        notify('未确认新 Goal，保留已排队的文本。请核对，勿重复发送恢复命令。',job,child);
      }
    }
    if (!valid()) { record('已停止，恢复消息在新会话队列中'); return; }
    if (bound && options.reopen && detect.idOK(messageId)) {
      try { initial=goals.read(home,child); } catch { /* disable the optional wake-up */ }
    }
    await open(child);
    record('已请求打开');
    for (let i=0; i<=90; i++) {
      if (i===45 && !services.started(home,job,child)) {
        let reopened=false;
        try {
          const unchanged=()=>initial && !shouldSkip() && !services.started(home,job,child) &&
            goals.waiting(home,job,child,proposal,initial);
          if (unchanged() && await services.stillQueued(opts,job.id,child,messageId) && unchanged()) {
            reopened=await options.reopen(child);
            if (reopened) record('已核对原队列，仅重新打开同一会话一次');
          }
        } catch { /* never requeue or create another thread on probe failure */ }
        if (signal.aborted) return;
        if (!reopened && !services.started(home,job,child)) break;
      }
      if (services.started(home,job,child)) {
        record('已确认新会话收到恢复命令');
        if (bound) {
          let ok=false;
          try { ok=(services.verified || goals.verified)(home,child,proposal); } catch { /* report below */ }
          const goalState=ok?'已核实 Goal 为 active':'Goal 不再活动或无法核实';
          record(goalState,{goalState});
          if (!ok) notify('恢复消息已收到，但 Goal 未保持活动，请查看新会话。',job,child);
        }
        try { await services.syncTitle(opts,job.id,child,targetLabel); }
        catch (e) { if (!signal.aborted) log(redact(targetLabel + '  同步标题索引失败：' + e.message)); }
        return;
      }
      if (i<90) await services.wait(1000,undefined,{signal});
    }
    record('尚未确认发送，请检查新会话');
    notify('未确认新会话收到消息。请打开同一个新对话核对，扩展不会重复发送。',job,child);
  } catch(e) {
    if (signal.aborted) { record('已停止'); return; }
    record('续接失败：' + e.message);
    notify('自动续接失败，详见“Codex 触顶续接”输出。',job,child);
  }
}

module.exports = {claim,history,run};
