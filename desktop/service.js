'use strict';
// Private stdin/stdout with the notification area app. No listeners on the network.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createInterface}=require('node:readline');
const {setTimeout:wait}=require('node:timers/promises');
const {execFileSync}=require('node:child_process');
const desk=require('./core'),detect=require('../src/detect'),handoff=require('../src/handoff');
const {redact,redactValue}=require('../src/privacy');
const {RequestGateway}=require('./gateway');
const {Editors}=require('./editor');
const home=path.resolve(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
const file=path.join(os.homedir(),'.cc-switch','cc-switch.db');
const storage=path.join(process.env.APPDATA||os.homedir(),'Code','User','globalStorage','paul-local.codex-pirten-full','handoffs');
const state={},cache={},pending=new Map(),seen=new Map(),resumedAt=new Map();
// Link empty children in the task tree without replaying an earlier command.
const queued=new Map();
const readOnly=process.env.PIRTEN_DESKTOP_READONLY==='1';
const settings=path.join(process.env.LOCALAPPDATA||os.homedir(),'Pirten','CodexCompanion','monitor.json');
let globalEnabled=!readOnly,gatewayEnabled=!readOnly,paused=new Set(),since=Date.now(),settingsError=false;
let problem='',checkedBin=null,retryAt=0,scanError=false;
const local=key=>/^[a-z]:\\/i.test(key);
const roots={has:key=>globalEnabled && !problem && local(key) && !paused.has(key)};
if(!readOnly){
  try{
    const saved=JSON.parse(fs.readFileSync(settings,'utf8'));
    if(typeof saved.enabled!=='boolean'||
       (saved.gatewayEnabled!==undefined && typeof saved.gatewayEnabled!=='boolean')||
       !Array.isArray(saved.paused)||
       !saved.paused.every(k=>typeof k==='string' && local(k)))throw Error();
    paused=new Set(saved.paused.map(detect.key));
    globalEnabled=saved.enabled;
    gatewayEnabled=saved.gatewayEnabled??true;
  }catch(e){
    if(e.code!=='ENOENT'){
      globalEnabled=false;gatewayEnabled=false;settingsError=true;
      problem='无法读取设置，已暂停自动续接和模型请求脱敏。请检查 monitor.json。';
    }
  }
}
let title='',visible=false,bin='',last=null,stop=false,working=false,need=false,lastScan=0;
let windowId='',desktopWindowId='',viewId=0,multiple=false,activityChanged=false;
let inEditor=false, desktopSince=since;
const links=new Editors(home,path.dirname(settings),()=>{
  if(stop)return;
  activityChanged=true;
  for(const task of pending.values())if(task.editor && !task.opened &&
    links.resolve(task.key,task.source)!==task.editor)task.control.abort();
  checkReady();
  void refresh();
});
const threadRoots=new Map(),recentEditors=new Map();
links.status=c=>{
  const root=c.roots.size===1?c.roots.keys().next().value:threadRoots.get(c.active);
  const last=c.roots.has(root)?recentEditors.get(root):null;
  const pausedCount=[...paused].filter(k=>c.roots.has(links.root(k))).length;
  return {enabled:globalEnabled,problem:!!problem,paused:!!pausedCount && pausedCount===c.roots.size,
    partial:pausedCount>0 && pausedCount<c.roots.size,
    latest:last?.id,root:last?root:undefined};
};
function selection(rows){
  // Opening the companion menu blurs the editor before its project action
  // arrives. Retain the last verified window only while it is still connected.
  const prior=state.editor;
  const editor=inEditor?(links.foreground || (state.window===windowId && prior?.roots.size &&
    links.clients.has(prior) && !prior.socket.destroyed ? prior : null)):null;
  const routeId=inEditor?editor?.active:(bin?desk.route(home):undefined);
  if(state.inEditor!==inEditor || prior!==editor)state.pin=null;
  state.editor=editor;
  state.inEditor=inEditor;
  if(state.pin && state.window===windowId && state.title===title &&
     state.routeId===routeId && state.multiple===multiple){
    const pinned=rows.find(r=>r.id===state.pin);
    if(pinned)return {row:pinned,mode:'手动选择'};
  }
  if(inEditor){
    const row=editor && rows.find(r=>r.id===editor.active && links.opened(editor,detect.key(r.cwd)));
    Object.assign(state,{title,window:windowId,routeId,multiple,pin:null});
    return row?{row,mode:'VS Code',byId:true}:{mode:'请选择 VS Code 会话',matchIssue:'editor'};
  }
  // An exact local page ID may belong to either app. Title-only fallback
  // cannot prove a cross-app match. Delivery still follows the originator.
  const match=desk.select(rows,title,state,routeId,windowId,multiple);
  if(!match.byId && desk.isEditor(match.row))return {mode:'请选择会话',matchIssue:'origin'};
  return match;
}
function available(r){
  return desk.isEditor(r)?!!links.resolve(detect.key(r.cwd),r.id):!!bin;
}
async function navigate(id){
  const row=desk.list(home,queued,true).find(r=>r.id===id);
  if(!row)return warn('会话已变化，请刷新任务树。');
  if(!desk.isEditor(row))return send({event:'navigate',id});
  const key=detect.key(row.cwd);
  await links.open(links.resolve(key,id),key,id,true);
}
const send=msg=>{
  const packet=redactValue(msg);
  // cwd identifies a project when the UI changes its local monitoring setting.
  // Display labels and messages are redacted; this private control value stays exact.
  if(Object.hasOwn(msg,'cwd'))packet.cwd=msg.cwd;
  process.stdout.write(JSON.stringify(packet)+'\n');
};
const text=s=>redact(String(s||'')).replace(/[\r\n\t\0]+/g,' ').trim().slice(0,100);
function warn(message){send({event:'notice',message:text(message)});}
let phaseTimer;
function report(message,child,source,extra){
  const phase=extra.delivered?'已送达':extra.capAt?'新建中':extra.queued?'发送中':
    extra.round?'发送中':extra.opening?'接收中':undefined;
  last={message:text(message),child,source,phase};
  clearTimeout(phaseTimer);
  if(phase)phaseTimer=setTimeout(()=>{delete last.phase;activityChanged=true;},8000).unref();
  send({event:'progress',...last});
}
let gatewayNotice=false,gatewayErrorAt=0;
const requestGateway=readOnly||process.env.PIRTEN_GATEWAY_DISABLE==='1'?null:new RequestGateway({
  configFile:path.join(home,'config.toml'),dbFile:file,
  stateFile:path.join(path.dirname(settings),'gateway.json'),
  onSanitized(){if(!gatewayNotice){gatewayNotice=true;warn('已在本机把敏感信息替换为占位符，再发送给模型服务。');}},
  onError(message){if(Date.now()-gatewayErrorAt>30000){gatewayErrorAt=Date.now();warn(message);}}
});
function syncGateway(){
  if(!requestGateway)return;
  return requestGateway.setEnabled(gatewayEnabled).catch(()=>warn('本机请求脱敏代理未能启动，请检查端口占用。'));
}
function ready(exe=bin||links.binary){
  if(!exe || !fs.existsSync(exe))throw Error('请打开 ChatGPT 或连接本机 VS Code 项目。');
  const rel=path.join('skills','resume-text-only');
  for(const part of ['scripts/resume_text_only.py','scripts/resume_legacy.py','scripts/privacy.py',
    'scripts/privacy_rules.json','scripts/safe_output.py','scripts/cap.json','SKILL.md']){
    const installed=path.join(home,rel,part);
    if(!fs.existsSync(installed)||!fs.readFileSync(installed).equals(fs.readFileSync(path.join(__dirname,'..',rel,part))))
      throw Error('请先双击配套的“更新续接组件.cmd”，再开启续接。');
  }
  const agents=path.join(home,'AGENTS.md');
  const rule=fs.readFileSync(path.join(__dirname,'../rules/resume-text-only.md'),'utf8').replace(/\r\n/g,'\n').trim();
  if(!fs.existsSync(agents) || !fs.readFileSync(agents,'utf8').replace(/\r\n/g,'\n').includes(rule))
    throw Error('请先更新配套续接与工具输出脱敏规则。');
  try{
    execFileSync('python',['-I','-c','import sys;sys.exit(sys.version_info<(3,10))'],{timeout:4000,windowsHide:true,stdio:'ignore'});
  }catch{throw Error('续接需要 Python 3.10 或更新版本。');}
}
function cancel(key){
  // After opening, a pause must not prevent returning to the previous page.
  for(const task of pending.values())if((!key||task.key===key) && (stop||!task.opened))task.control.abort();
}
function saveSettings(master,gateway,projects){
  const temp=settings+'.'+process.pid+'.tmp';
  try{
    fs.mkdirSync(path.dirname(settings),{recursive:true});
    fs.writeFileSync(temp,JSON.stringify({enabled:master,gatewayEnabled:gateway,paused:[...projects]}),{flag:'wx'});
    fs.renameSync(temp,settings);
  }catch{
    try{fs.unlinkSync(temp);}catch{}
    throw Error('设置未保存，开关未变。请检查本地设置目录。');
  }
}
function configure(enabled,key){
  if(readOnly || settingsError || typeof enabled!=='boolean')throw Error('当前无法修改续接设置。');
  if(key && (!globalEnabled || !local(key)))throw Error('请先开启总开关，并选择本机项目。');
  const next=new Set(paused);
  if(key){if(enabled)next.delete(key);else next.add(key);}
  const master=key?globalEnabled:enabled;
  saveSettings(master,gatewayEnabled,next);
  paused=next;
  globalEnabled=master;
  if(!enabled)cancel(key);
  if(key)resumedAt.set(key,Date.now());
  else{
    since=Date.now();resumedAt.clear();seen.clear();scanError=false;checkedBin=null;
    checkReady();
  }
}
function configureGateway(enabled){
  if(readOnly || settingsError || typeof enabled!=='boolean')throw Error('当前无法修改脱敏设置。');
  saveSettings(globalEnabled,enabled,paused);
  gatewayEnabled=enabled;
  return syncGateway();
}
function checkReady(){
  if(!globalEnabled){checkedBin=bin;if(!settingsError)problem='';return;}
  const executable=bin||links.binary;
  if(checkedBin===executable && Date.now()<retryAt)return;
  const old=problem;
  checkedBin=executable;
  try{ready(executable);problem='';}
  catch(e){problem=text(e.message);}
  retryAt=Date.now()+(problem?15000:60000);
  if(problem!==old){
    if(problem){cancel();if(bin)warn(problem);}
    else{since=Date.now();seen.clear();}
  }
}
// Serialize navigation, including the return trip, when two projects cap together.
let delivery=Promise.resolve();
async function handle(job){
  const key=detect.key(job.cwd),editor=desk.isEditor(job)?links.resolve(key,job.id):null;
  if(desk.isEditor(job) && !editor)return;
  const openedAt=editor?links.opened(editor,key):desktopSince;
  const start=Math.max(since,resumedAt.get(key)||0,openedAt);
  const executable=editor?editor.bin:bin;
  const validHost=()=>editor?links.resolve(key,job.id)===editor &&
    links.opened(editor,key)===openedAt && editor.bin===executable:!!bin && bin===executable && desktopSince===openedAt;
  if(pending.has(job.id)||job.at<start||!roots.has(key)||!validHost())return;
  const control=new AbortController(),signal=control.signal;
  const task={key,control,opened:false,editor,source:job.id};
  pending.set(job.id,task);
  activityChanged=true;
  try{
    // Only a final task_complete qualifies. Recheck after a short settling
    // interval for a late cancellation or a just-blocked Goal.
    await wait(250,undefined,{signal});
    const run=async()=>{
      signal.throwIfAborted();
      if(!validHost())return;
      ready(executable);
      if(!fs.statSync(job.cwd).isDirectory())throw Error('找不到本地项目目录。');
      const originalWindow=desktopWindowId;
      const result=await desk.deliver({home,storage,roots:new Set([key]),since:start,bin:executable,signal,editor:!!editor,
        active:()=>!stop&&!signal.aborted&&validHost()&&roots.has(key),
        report(message,child,source,extra){
          if(child && extra.queued)queued.set(child,source);
          report(message,child,source,extra);
        },
        readRoute:()=>!editor && !multiple && originalWindow && desktopWindowId===originalWindow?desk.route(home):null,
        open(child){
          signal.throwIfAborted();
          if(!validHost())throw Error('接收窗口已改变，请检查已有队列。');
          task.opened=true;
          if(editor)return links.open(editor,key,child);
          send({event:'open',child});
        },
        restore(child,id){send({event:'restore',child,id});},
        onDelivered({child,goalOK}){
          queued.delete(child);
          if(editor)void refresh();
          warn(goalOK?(editor?'VS Code':'桌面端')+'已接收恢复指令，可在新会话直接回复。':'新会话已收到恢复命令，请检查 Goal。');
        }},job);
      if(!result?.delivered && last?.source===job.id)warn(last.message||'请检查续接记录。');
    };
    const scheduled=editor?(editor.delivery||Promise.resolve()).then(run):delivery.then(run);
    if(editor)editor.delivery=scheduled.catch(()=>{});
    else delivery=scheduled.catch(()=>{});
    await scheduled;
  }catch(e){
    if(!signal.aborted)warn('续接已停止。'+text(e.message)+' 请核对记录，避免重复发送。');
  }finally{pending.delete(job.id);activityChanged=true;}
}
function scan(){
  if(stop||!globalEnabled||problem||(!bin&&!links.count)||Date.now()-lastScan<400)return;
  lastScan=Date.now();
  try{
    for(const job of desk.monitor(home,roots,since,lastScan,seen,available))void handle(job);
    scanError=false;
  }catch{
    if(!scanError)warn('暂时无法读取本地会话，稍后自动重试。');
    scanError=true;
  }
}
function choice(r){
  return {id:r.id,label:text(r.label)||'未命名会话',
    folder:(desk.isEditor(r)?'VS Code · ':'')+text(path.basename(detect.plainPath(r.cwd)))};
}
let lastApplied;
function monitor(){
  const gateway=requestGateway?.status()||null;
  lastApplied=gateway?.applied;
  return {viewId,globalEnabled,gatewayEnabled,editorCount:links.count,editorFocused:!!links.foreground,pausedCount:paused.size,problem,scanError,pending:pending.size,
    gateway};
}
function tree(){
  return desk.taskTree(desk.list(home,queued,true)).map(g=>({
    ...choice(g),rounds:g.rounds.map(row=>({...choice(row),waiting:row.waiting,time:row.created_at?
      new Date(row.created_at*1000).toLocaleString('sv-SE').slice(5,16):''}))
  }));
}
async function refresh(){
  if(working){need=true;return;}
  working=true;
  try{
    do{
      need=false;
      const requestedView=viewId;
      const rows=desk.list(home,queued,true);
      const latestRounds=desk.latestRounds(rows);
      threadRoots.clear();recentEditors.clear();
      if(links.count)for(const r of rows){
        const root=links.root(detect.key(r.cwd));
        threadRoots.set(r.id,root);
        if(r.originator!==detect.CLIENT || latestRounds.get(r.id)?.id!==r.id)continue;
        const previous=recentEditors.get(root);
        if(!previous || previous.created_at<r.created_at)recentEditors.set(root,{id:r.id,created_at:r.created_at});
      }
      const {row,mode,byId,matchIssue}=selection(rows);
      let reading={calls:null};
      if(row && visible){
        try{reading=await desk.reading({file,home},rows,row,cache);}
        catch{reading.issue='代理记录暂时不可用';}
      }
      if(requestedView!==viewId){need=true;continue;}
      if(row && visible){
        const current=selection(rows);
        if(current.row?.id!==row.id || current.mode!==mode || current.byId!==byId){
          need=true;
          continue;
        }
      }else if(need)continue;
      const key=row && detect.key(row.cwd);
      const latest=row && latestRounds.get(row.id);
      const status={event:'status',mode,byId,matchIssue,...(row?choice(row):{}),cwd:row?detect.plainPath(row.cwd):'',
        ...monitor(),enabled:!!key && roots.has(key),local:!!key && local(key),latest:latest?.id,
        choices:rows.slice(0,60).map(choice),last,...reading};
      send(status);
      links.publish();
    }while(need);
  }catch{
    threadRoots.clear();recentEditors.clear();
    send({event:'status',mode:'等待本地会话',matchIssue:'storage',enabled:false,...monitor(),choices:[],last});
    links.publish();
  }
  finally{working=false;}
}
function history(){
  const all=handoff.history(storage).filter(e=>e.desktop || e.editor || e.desktop==null);
  for(const e of all)if((e.queueOnly || e.queued) && !e.delivered && detect.idOK(e.child) && detect.idOK(e.source))queued.set(e.child,e.source);
  const entries=all.slice(0,12);
  if(entries.length)last={message:text(entries[0].state),child:entries[0].child,source:entries[0].source};
  return entries.map(e=>({time:new Date(e.time).toLocaleString('zh-CN',{hour12:false}),
    state:text(e.state),folder:(e.desktop?'':'VS Code · ')+text(path.basename(e.cwd||'')),child:e.child,source:e.source}));
}
try{history();}catch{/* Can still run the meter without a handoff directory. */}
const input=createInterface({input:process.stdin,crlfDelay:Infinity});
input.on('line',async line=>{
  let m;
  try{m=JSON.parse(line.replace(/^\uFEFF/,''));}catch{return;}
  try{
    if(m.op==='view'){
      const initial=checkedBin===null,oldProblem=problem,oldError=scanError,oldTitle=title,oldView=viewId;
      viewId=Number.isSafeInteger(m.viewId)?m.viewId:0;
      title=typeof m.title==='string'?m.title:'';
      windowId=typeof m.windowId==='string'?m.windowId:'';
      multiple=m.multiple===true;
      visible=!!m.visible;
      inEditor=m.editor===true;
      desktopWindowId=inEditor?(typeof m.desktopWindowId==='string'?m.desktopWindowId:''):windowId;
      const previousBin=bin;
      bin=typeof m.bin==='string' && path.isAbsolute(m.bin) && path.basename(m.bin).toLowerCase()==='codex.exe'?m.bin:'';
      if(previousBin!==bin && !initial){
        desktopSince=Date.now();
        for(const task of pending.values())if(!task.editor && !task.opened)task.control.abort();
      }
      checkReady();
      scan();
      // Refresh the tray on the next view tick, without injecting an extra
      // status reply into an outstanding tree or history request.
      if(!visible && !initial && !activityChanged && oldView===viewId && oldProblem===problem && oldError===scanError && oldTitle===title &&
         lastApplied===requestGateway?.applied)return;
      activityChanged=false;
    }else if(m.op==='steer' || m.op==='interrupt'){
      return warn('请在桌面端或 VS Code 的新会话中直接回复或停止。');
    }else if(m.op==='navigate'){
      if(detect.idOK(m.id))await navigate(m.id);
      return;
    }else if(m.op==='pin'){
      state.pin=detect.idOK(m.id)?m.id:null;
    }else if(m.op==='project'){
      const row=selection(desk.list(home,queued,true)).row;
      if(!row || row.id!==m.id || detect.plainPath(row.cwd)!==m.cwd)throw Error('会话已变化，请重新选择。');
      configure(m.enabled,detect.key(row.cwd));
    }else if(m.op==='global'){configure(m.enabled);}
    else if(m.op==='gateway'){await configureGateway(m.enabled);}
    else if(m.op==='tree'){send({event:'tree',items:tree()});return;}
    else if(m.op==='history'){send({event:'history',items:history()});return;}
    else return;
    void refresh();
  }catch(e){warn(e.message);}
});
// Detection is independent of slower meter updates and window visibility.
if(!readOnly)setInterval(scan,500).unref();
input.on('close',()=>{stop=true;cancel();links.stop();requestGateway?.stop();});
process.once('exit',()=>{links.stop();requestGateway?.stop();});
if(!readOnly){
  try{links.start(()=>warn('VS Code 联动启动失败，请重新启动伴侣。'));}
  catch{warn('无法初始化 VS Code 联动。');}
}
syncGateway();
