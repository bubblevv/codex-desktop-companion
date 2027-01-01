'use strict';
// Private stdin/stdout with the notification area app. No listeners on the network.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createInterface}=require('node:readline');
const {setTimeout:wait}=require('node:timers/promises');
const {execFileSync}=require('node:child_process');
const desk=require('./core'),detect=require('../src/detect'),handoff=require('../src/handoff');
const {redact,redactValue,redactGateway}=require('../src/privacy');
const {RequestGateway}=require('./gateway');
const home=path.resolve(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'));
const file=path.join(os.homedir(),'.cc-switch','cc-switch.db');
const storage=path.join(process.env.APPDATA||os.homedir(),'Code','User','globalStorage','paul-local.codex-pirten-full','handoffs');
const state={},cache={},pending=new Map(),seen=new Map(),resumedAt=new Map();
const queued=new Map();
let queueOnly=false;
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
       (saved.queueOnly!==undefined && typeof saved.queueOnly!=='boolean')||
       (saved.gatewayEnabled!==undefined && typeof saved.gatewayEnabled!=='boolean')||
       !Array.isArray(saved.paused)||
       !saved.paused.every(k=>typeof k==='string' && local(k)))throw Error();
    paused=new Set(saved.paused.map(detect.key));
    globalEnabled=saved.enabled;
    queueOnly=saved.queueOnly??false;
    gatewayEnabled=saved.gatewayEnabled??true;
  }catch(e){
    if(e.code!=='ENOENT'){
      globalEnabled=false;gatewayEnabled=false;settingsError=true;
      problem='无法读取设置，已暂停自动续接和模型请求脱敏。请检查 monitor.json。';
    }
  }
}
let title='',visible=false,bin='',last=null,stop=false,working=false,need=false,lastScan=0;
let windowId='',multiple=false,activityChanged=false;
function selection(rows){
  return desk.select(rows,title,state,bin?desk.route(home):undefined,windowId,multiple);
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
function report(message,child,source){
  last={message:text(message),child,source};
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
function ready(){
  if(!bin || !fs.existsSync(bin))throw Error('请先打开 Windows 版 ChatGPT。');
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
  // A pause stops new handoffs. Only shutdown may interrupt an existing turn.
  for(const task of pending.values())if((!key||task.key===key) && (stop||!task.running))task.control.abort();
}
function saveSettings(master,gateway,projects,manual=queueOnly){
  const temp=settings+'.'+process.pid+'.tmp';
  try{
    fs.mkdirSync(path.dirname(settings),{recursive:true});
    fs.writeFileSync(temp,JSON.stringify({enabled:master,gatewayEnabled:gateway,queueOnly:manual,paused:[...projects]}),{flag:'wx'});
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
  if(checkedBin===bin && Date.now()<retryAt)return;
  const old=problem;
  checkedBin=bin;
  try{ready();problem='';}
  catch(e){problem=text(e.message);}
  retryAt=Date.now()+(problem?15000:60000);
  if(problem!==old){
    if(problem){cancel();if(bin)warn(problem);}
    else{since=Date.now();seen.clear();}
  }
}
async function handle(job){
  const key=detect.key(job.cwd),start=Math.max(since,resumedAt.get(key)||0);
  if(pending.has(job.id)||job.at<start||!roots.has(key))return;
  const control=new AbortController(),signal=control.signal;
  const task={key,control,running:false};
  pending.set(job.id,task);
  activityChanged=true;
  try{
    await wait(2500,undefined,{signal});
    ready();
    if(!fs.statSync(job.cwd).isDirectory())throw Error('找不到本地项目目录。');
    const result=await desk.deliver({home,storage,roots:new Set([key]),since:start,bin,signal,queueOnly,
      active:()=>!stop&&!signal.aborted&&!!bin&&roots.has(key),report,
      onStart(child,interrupt,steer){
        Object.assign(task,{running:true,child,interrupt,steer,requests:new Set()});
      },
      onTurn(turn){task.turn=turn;activityChanged=true;},
      onAssistant(message){
        // Keep just the most recent sanitized excerpt in memory for this task.
        task.preview=text(message);
        activityChanged=true;
      },
      onDelivered({goalOK}){warn(goalOK?'恢复命令已在后台送达。':'恢复命令已在后台送达，请检查 Goal。');},
      onInteraction(){
        if(!task.notified)warn('后台续接无法代答交互请求，请从任务树手动查看。');
        task.notified=true;
      }},job);
    if(result?.queueOnly)queued.set(result.child,job.id);
    if((!result?.delivered || result.failed) && last?.source===job.id)warn(last.message||'请检查续接记录。');
  }catch(e){
    if(!signal.aborted)warn('续接已停止。'+text(e.message)+' 请核对记录，避免重复发送。');
  }finally{pending.delete(job.id);activityChanged=true;}
}
// Replies contain identifiers and fixed messages only. Never echo user input
// into tray notifications, diagnostics, monitor.json or the handoff history.
async function steer(m){
  const {id,turn,request}=m;
  if(![id,turn,request].every(detect.idOK))return warn('无法识别任务或指令编号。');
  const reply=(ok,message,uncertain=false)=>send({event:'steered',id,turn,request,ok,message,uncertain});
  const task=[...pending.values()].find(t=>t.child===id && t.turn===turn);
  if(!task?.steer || task.control.signal.aborted)
    return reply(false,'原轮次已结束或已变化，未发送。请核对当前任务。');
  if(typeof m.text!=='string' || !m.text.trim() || m.text.length>12000 || m.text.includes('\0') || !m.text.isWellFormed())
    return reply(false,'请输入 1 至 12000 个有效字符。');
  if(task.requests.has(request))return reply(false,'这条指令已经提交过，请核对进度。',true);
  if(task.sending)return reply(false,'上一条指令还在发送，请稍后再试。');
  const instruction=m.text.trim();
  if(redactGateway(instruction)!==instruction)return reply(false,'检测到疑似敏感信息，请移除后再发送。');
  task.requests.add(request);
  task.sending=true;
  try{
    await task.steer(turn,request,instruction);
    reply(true,'当前轮次已接收，可继续追加。');
  }catch{
    reply(false,'未确认送达。请先核对任务进度，避免重复发送。',true);
  }finally{task.sending=false;}
}
function scan(){
  if(stop||!globalEnabled||problem||!bin||Date.now()-lastScan<2000)return;
  lastScan=Date.now();
  try{
    for(const job of desk.failures(home,roots,since,lastScan,seen))void handle(job);
    scanError=false;
  }catch{
    if(!scanError)warn('暂时无法读取本地会话，稍后自动重试。');
    scanError=true;
  }
}
function choice(r){
  return {id:r.id,label:text(r.label)||'未命名会话',folder:text(path.basename(detect.plainPath(r.cwd)))};
}
let lastApplied;
function monitor(){
  const gateway=requestGateway?.status()||null;
  lastApplied=gateway?.applied;
  return {globalEnabled,gatewayEnabled,queueOnly,pausedCount:paused.size,problem,scanError,pending:pending.size,
    gateway};
}
function tree(){
  return desk.taskTree(desk.list(home,queued)).map(g=>({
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
      const rows=desk.list(home,queued);
      const {row,mode,byId}=selection(rows);
      let reading={calls:null};
      if(row && visible){
        try{reading=await desk.reading({file,home},rows,row,cache);}
        catch{reading.issue='代理记录暂时不可用';}
      }
      if(row && visible){
        const current=selection(rows);
        if(current.row?.id!==row.id || current.mode!==mode || current.byId!==byId){
          need=true;
          continue;
        }
      }else if(need)continue;
      const key=row && detect.key(row.cwd);
      const latest=row && desk.latestRounds(rows).get(row.id);
      const running=[];
      for(const task of pending.values()){
        if(!task.turn)continue;
        const child=rows.find(r=>r.id===task.child);
        if(child)running.push({...choice(child),turn:task.turn,preview:task.preview});
      }
      const status={event:'status',mode,byId,running,...(row?choice(row):{}),cwd:row?detect.plainPath(row.cwd):'',
        ...monitor(),enabled:!!key && roots.has(key),local:!!key && local(key),latest:latest?.id,
        choices:rows.slice(0,60).map(choice),last,...reading};
      send(status);
    }while(need);
  }catch{send({event:'status',mode:'等待本地会话',enabled:false,...monitor(),choices:[],last});}
  finally{working=false;}
}
function history(){
  const all=handoff.history(storage).filter(e=>e.desktop);
  for(const e of all)if(e.queueOnly && detect.idOK(e.child) && detect.idOK(e.source))queued.set(e.child,e.source);
  const entries=all.slice(0,12);
  if(entries.length)last={message:text(entries[0].state),child:entries[0].child,source:entries[0].source};
  return entries.map(e=>({time:new Date(e.time).toLocaleString('zh-CN',{hour12:false}),
    state:text(e.state),folder:text(path.basename(e.cwd||'')),child:e.child,source:e.source}));
}
try{history();}catch{/* Can still run the meter without a handoff directory. */}
const input=createInterface({input:process.stdin,crlfDelay:Infinity});
input.on('line',async line=>{
  let m;
  try{m=JSON.parse(line.replace(/^\uFEFF/,''));}catch{return;}
  try{
    if(m.op==='view'){
      const initial=checkedBin===null,oldProblem=problem,oldError=scanError,oldTitle=title;
      title=typeof m.title==='string'?m.title:'';
      windowId=typeof m.windowId==='string'?m.windowId:'';
      multiple=m.multiple===true;
      visible=!!m.visible;
      bin=typeof m.bin==='string' && path.isAbsolute(m.bin) && path.basename(m.bin).toLowerCase()==='codex.exe'?m.bin:'';
      checkReady();
      scan();
      // Refresh the tray on the next view tick, without injecting an extra
      // status reply into an outstanding tree or history request.
      if(!visible && !initial && !activityChanged && oldProblem===problem && oldError===scanError && oldTitle===title &&
         lastApplied===requestGateway?.applied)return;
      activityChanged=false;
    }else if(m.op==='steer'){
      await steer(m);
      return;
    }else if(m.op==='interrupt'){
      const task=[...pending.values()].find(t=>t.child===m.id && t.turn===m.turn);
      if(!task || !detect.idOK(m.id) || !detect.idOK(m.turn))throw Error('后台轮次已变化，请刷新菜单。');
      await task.interrupt(m.turn);
    }else if(m.op==='pin'){
      state.pin=detect.idOK(m.id)?m.id:null;
    }else if(m.op==='project'){
      const row=selection(desk.list(home)).row;
      if(!row || row.id!==m.id || detect.plainPath(row.cwd)!==m.cwd)throw Error('会话已变化，请重新选择。');
      configure(m.enabled,detect.key(row.cwd));
    }else if(m.op==='queueOnly'){
      if(readOnly || settingsError || typeof m.enabled!=='boolean')throw Error('当前无法修改续接方式。');
      saveSettings(globalEnabled,gatewayEnabled,paused,m.enabled);
      queueOnly=m.enabled;
    }else if(m.op==='global'){configure(m.enabled);}
    else if(m.op==='gateway'){await configureGateway(m.enabled);}
    else if(m.op==='tree'){send({event:'tree',items:tree()});return;}
    else if(m.op==='history'){send({event:'history',items:history()});return;}
    else return;
    void refresh();
  }catch(e){warn(e.message);}
});
input.on('close',()=>{stop=true;cancel();requestGateway?.stop();});
process.once('exit',()=>requestGateway?.stop());
syncGateway();
