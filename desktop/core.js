'use strict';
const fs=require('node:fs'), path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {setTimeout:wait}=require('node:timers/promises');
const meter=require('../counter/meter');
const {sessionBreakdown}=require('../counter/rounds');
const detect=require('../src/detect'), names=require('../src/names'), goals=require('../src/goals');
const codex=require('../src/codex'), handoff=require('../src/handoff');

const {desktopRuntime}=require('./runtime');

const client='pirten_desktop';
const clients=new Set(['codex_work_desktop','Codex Desktop',client]);
const editors=new Set(['codex_vscode',detect.CLIENT]);
function isEditor(row){return editors.has(row?.originator);}
function adapter(row){return isEditor(row)?detect.CLIENT:client;}
function eligible(row,home,roots,allowed){
  if(!row || !detect.eligible(row,home,roots,allowed) || !path.isAbsolute(row.cwd))return false;
  return row.originator===adapter(row) ? row.thread_source===row.originator :
    row.thread_source==null || row.thread_source==='user' || row.thread_source==='agent_created_thread';
}
const scope={
  extra:', thread_source,sandbox_policy,approval_mode',
  eligible(r,home,roots){
    return eligible(r,home,roots,clients);
  },
  unchanged(row,job){
    return ['originator','thread_source','rollout_path','model','model_provider','project_id',
      'history_mode','reasoning_effort','sandbox_policy','approval_mode'].every(k=>row[k]===job[k]);
  }
};
function failures(home,roots,since,now,seen){
  return roots.size===0?[]:detect.recent(home,roots,since,now,seen,scope);
}
const unified={...scope,eligible:(r,h,roots)=>eligible(r,h,roots,isEditor(r)?editors:clients)};
function monitor(home,roots,since,now,seen,connected){
  return detect.recent(home,roots,since,now,seen,{...unified,eligible(r,h,keys){
    return unified.eligible(r,h,keys) && connected(r);
  }});
}
function current(home,roots,job,since){return detect.current(home,roots,job,since,unified);}
const clean=value=>String(value||'').replace(/\s+/g,' ').trim();

function list(home,queued,includeEditors=false){
  const rows=detect.readDb(home,db=>db.prepare(
    "SELECT id,cwd,source,originator,thread_source,archived,agent_path,attached_thread_parent_id,rollout_path,"+
    "coalesce(nullif(name,''),CASE WHEN title<>first_user_message THEN title END) AS label,created_at,"+
    "coalesce(first_user_message,'')='' AS empty, "+
    "CASE WHEN originator IN ('pirten_desktop','pirten_handoff') AND length(first_user_message)=49 "+
    "AND substr(first_user_message,1,13)='codex resume ' THEN substr(first_user_message,14) END AS previous "+
    "FROM threads WHERE archived=0 AND source='vscode' AND originator IN (?,?,?,?,?) "+
    "ORDER BY updated_at DESC,id DESC").all(...clients,...editors));
  // Before pickup there is no first message yet. Use only this companion's
  // recorded pair for an empty child. taskTree also checks both project paths.
  for(const r of rows){
    if(r.empty && r.originator===adapter(r) && r.thread_source===r.originator && queued?.has(r.id)){
      r.previous=queued.get(r.id);
      r.waiting=true;
    }
  }
  return rows.filter(r=>r.cwd && (includeEditors?unified:scope).eligible(r,home,new Set([detect.key(r.cwd)])));
}

// The app creates independent sessions. Only the companion's exact resume
// marker links them. Never group unrelated tasks by shared title or folder.
function taskTree(rows){
  const byId=new Map(rows.map(r=>[r.id,r])),groups=new Map(),edges=new Map();
  for(const row of rows){
    const parent=byId.get(row.previous);
    if(!parent || isEditor(row)!==isEditor(parent) || row.id===parent.id || detect.key(parent.cwd)!==detect.key(row.cwd))continue;
    // A parent may have just one automatic continuation. Ambiguity is safer
    // as separate entries than opening the wrong thread from 'latest'.
    edges.set(parent.id,edges.has(parent.id)?null:row);
  }
  const children=new Set([...edges.values()].filter(Boolean).map(r=>r.id));
  for(const root of rows){
    if(children.has(root.id))continue;
    const rounds=[];
    let row=root;
    while((row=edges.get(row.id)))rounds.push(row);
    const task={...root,rounds};
    groups.set(root.id,task);
    for(const r of rounds)groups.set(r.id,task);
  }
  // Preserve recent task order while keeping round numbers chronological.
  return [...new Set(rows.map(r=>groups.get(r.id)).filter(Boolean))];
}
function latestRounds(rows){
  const map=new Map();
  for(const root of taskTree(rows)){
    const last=root.rounds.at(-1);
    if(!last)continue;
    map.set(root.id,last);
    for(const r of root.rounds)map.set(r.id,last);
  }
  return map;
}

// The desktop stores either a JSON string or a navigation object. Sidebar
// location IDs may be unrelated to the open thread, even for pinned rows.
// undefined = no route support, null = known but not a unique local thread.
function route(home){
  const file=path.join(home,'.codex-global-state.sqlite');
  if(!fs.existsSync(file))return;
  let db;
  try{
    db=new DatabaseSync(file,{readOnly:true,allowExtension:false});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=50');
    const values=db.prepare("SELECT value FROM settings WHERE key='desktop-last-route-v1' LIMIT 2").all();
    if(!values.length)return;
    if(values.length!==1)return null;
    const value=JSON.parse(values[0].value);
    const url=typeof value==='string'?value:value?.route;
    const id=typeof url==='string' && url.startsWith('/local/') && url.slice(7);
    return detect.idOK(id)?id.toLowerCase():null;
  }catch{return null;}
  finally{db?.close();}
}

function select(rows,title,state,routeId,window='',multiple=false){
  const value=clean(title);
  if(state.title!==value || state.routeId!==routeId || state.window!==window || state.multiple!==multiple){
    Object.assign(state,{title:value,routeId,window,multiple,pin:null});
  }
  if (state.pin) {
    const row=rows.find(r=>r.id===state.pin);
    if(row)return {row,mode:'手动选择'};
    state.pin=null;
  }
  const named=value && !/^(?:ChatGPT|Codex)$/i.test(value);
  // The last route is app-wide. A second window must not borrow it.
  if(!multiple && routeId!==undefined){
    const row=routeId && rows.find(r=>r.id===routeId);
    if(!row)return {mode:'请选择会话',matchIssue:routeId?'unlisted':'route'};
    if(named && row.label && clean(row.label)!==value)return {mode:'请选择会话',matchIssue:'title'};
    return {row,mode:'自动跟随',byId:true};
  }
  const matches=named ? rows.filter(r=>clean(r.label)===value) : [];
  if(matches.length===1)return {row:matches[0],mode:'自动跟随'};
  return {mode:matches.length>1?'同名会话，请选择':'请选择会话',
    matchIssue:matches.length>1?'duplicate':(multiple?'windows':'unknown')};
}

// An app-server may flush token_usage_record after the proxy commits its response.
// Reuse a successful match until the request changes. Retry missed matches at most
// every 4s, without ever assigning another thread's numbers to this one.
async function reading({file,home},rows,row,cache){
  const empty={calls:null};
  if(!row || !fs.existsSync(file))return empty;
  const [m]=meter.readCounts(file,[row.id],Date.now(),{includeUsage:true});
  if(!m.attempts)return empty;
  const result={calls:m.successes,empty:m.empty,cap:m.cap,
    speed:m.speed==null?null:Math.round(m.speed*10)/10,hit:m.hit==null?null:Math.round(m.hit*100),
    total:m.cost?.toFixed(2)};
  try{
    const same=rows.filter(r=>detect.key(r.cwd)===detect.key(row.cwd));
    cache.spend??=meter.projectSpend(file);
    result.today=cache.spend(same,row.id,m)?.toFixed(2);
  }catch{/* An unavailable daily total should not blank the session. */}
  if(m.successes){
    // Compaction and rollback can change the input estimate without a new 2xx.
    let modified;
    try{modified=fs.statSync(row.rollout_path).mtimeMs;}catch{}
    const k=JSON.stringify([row.id,modified,m.successes,m.empty,m.usage]);
    if(cache.k!==k || Date.now()>=cache.retry){
      const r=await sessionBreakdown(home,row,m.usage);
      r.unknownCalls=m.successes-m.empty-r.mainCalls-r.agentCalls;
      cache.rounds=r;cache.k=k;
      cache.retry=r.unknownCalls>0?Date.now()+4000:Infinity;
    }
    Object.assign(result,cache.rounds);
  }else Object.assign(result,{mainCalls:0,agentCalls:0,unknownCalls:0});
  return result;
}

// Never silently convert a restricted workspace into an unrestricted one.
// For profiles we cannot reproduce, fail closed and allow manual recovery.
function profile(job){
  const policy=JSON.parse(job.sandbox_policy);
  const approvalPolicy=job.approval_mode;
  if(!['never','on-request','untrusted','on-failure'].includes(approvalPolicy))
    throw Error('无法确认审批设置，已停止');
  const unrestricted=['disabled','danger-full-access'].includes(policy?.type);
  if(!unrestricted && !['read-only','workspace-write'].includes(policy?.type))
    throw Error('无法确认权限，已停止');
  return {permissions:unrestricted?':danger-full-access':':read-only',approvalPolicy};
}

// Keep the two navigations together. Only the desktop consumes the input.
// The last route is app-wide, so never infer a return page from a title or pin.
async function pickup(options,job,child,confirm){
  const {home,signal,open,restore,readRoute=()=>route(home)}=options;
  const previous=readRoute();
  let canReturn=detect.idOK(previous) && previous!==child && !!restore;
  let sawChild=false;
  function observe(){
    if(!canReturn)return;
    const page=readRoute();
    if(page===child)sawChild=true;
    else if(sawChild || page!==previous)canReturn=false;
  }
  if(!detect.started(home,job,child)){
    await open(child);
  }else canReturn=false;
  const until=Date.now()+45000;
  for(;;){
    observe();
    if(detect.started(home,job,child))break;
    if(Date.now()>=until)return false;
    await wait(180,undefined,{signal});
  }
  confirm();
  // Route persistence can trail the first message. Don't pull the user back
  // from a new page, or hold up another handoff waiting for the answer.
  if(canReturn){
    for(let i=0;i<16 && canReturn && !sawChild;i++){
      await wait(100,undefined,{signal});
      observe();
    }
    if(canReturn && sawChild && readRoute()===child && !signal?.aborted){
      await restore(child,previous);
      for(let i=0;i<15 && readRoute()===child;i++)await wait(100,undefined,{signal});
    }
  }
  return true;
}

async function deliver(options,job){
  const {home,roots,storage,since,active,signal}=options;
  const client=adapter(job),editor=isEditor(job);
  if(editor && options.editor!==true)throw Error('此会话需要 VS Code 联动。');
  const valid=()=>!signal?.aborted && active() && current(home,roots,job,since) && !detect.resumed(home,job);
  if(!valid())return;
  const save=handoff.claim(storage,job.id);
  if(!save)return;
  const cwd=detect.plainPath(job.cwd);
  let child,receipt;
  function record(state,extra={}){
    save({state,...extra});
    options.report?.(state,child,job.id,extra);
  }
  record('已识别会话上限，正在新建',{source:job.id,cwd,turn:job.turnId,desktop:!editor,editor,capAt:job.at});
  try{
    const entries=handoff.history(storage);
    const prior=entries.find(h=>h.child===job.id);
    // Later status records (e.g. a cap after hours of work) are not the start
    // of the last handoff. Older records only have time.
    if(prior && job.at-(prior.deliveredAt??prior.time)<60000){record('一分钟内再次触顶，已停止');return;}
    const snapshot=goals.read(home,job.id);
    const proposal=goals.plan(snapshot,job);
    if(snapshot && !proposal.row){record(proposal.note);return;}
    const stillValid=()=>{
      if(!valid())return false;
      const latest=goals.read(home,job.id);
      return snapshot?goals.sameSource(latest,snapshot):!latest;
    };
    const bin=editor?options.bin:await desktopRuntime(options.bin,signal);
    if(!stillValid())return record('来源已变化，已停止');
    const series=names.series(home,job,entries);
    const opts={bin,cwd,home,signal,client,profile:profile(job)};
    child=await codex.create(opts,job,series);
    record('已创建独立续接会话',{child,round:series.round+1});
    const safe=()=>stillValid() && goals.related(home,job,child,false,client);
    if(!safe())return record('会话状态发生变化，未发送');
    const ready=()=>safe() && (proposal.row?goals.verified(home,child,proposal):!goals.read(home,child));
    // The creating connection has exited. Bind, enqueue and verify on a
    // single short-lived connection without ever loading the new turn.
    const verified=await codex.session(opts,async call=>{
      if(proposal.row){
        await goals.bind(call,child,proposal,false,safe);
        record('已绑定并读回剩余 Goal',{goalState:'active'});
      }
      if(!ready())return false;
      const messageId=await codex.addToQueue(call,job.id,child);
      record('恢复指令已排队，正在核对',{queued:true});
      return codex.queueMatches(call,job.id,child,messageId);
    });
    if(!verified || !ready()){
      record('会话或队列已变化，请核对，勿重复发送');
      return {child,delivered:false};
    }
    record(editor?'正在打开 VS Code 会话，等待接收':'正在打开桌面会话，等待接收',{opening:true});
    await pickup(options,job,child,()=>{
      const goalOK=!proposal.row || goals.verified(home,child,proposal);
      receipt={child,delivered:true,goalOK};
      const deliveredAt=Date.now(),elapsed=((deliveredAt-job.at)/1000).toFixed(1);
      record((editor?'VS Code':'桌面')+(goalOK?'已确认送达，用时 '+elapsed+' 秒':'已送达，请核对 Goal'),
        {...receipt,deliveredAt});
      options.onDelivered?.(receipt);
    });
    if(!receipt)record('未确认送达，请打开新会话核对，勿重复发送');
    if(receipt){
      try{await codex.syncTitle(opts,job.id,child,names.label(series,1));}catch{/* Delivery is final. */}
    }
    return receipt || {child,delivered:false};
  }catch(e){
    if(receipt){
      record('桌面已收到指令，未确认返回原页');
      return receipt;
    }
    record(signal?.aborted?'已暂停，请核对已有队列':'续接未完成，请核对记录',{code:e.code||'handoff'});
    throw e;
  }
}
module.exports={isEditor,monitor,list,route,select,taskTree,latestRounds,failures,current,reading,deliver,profile,client};
