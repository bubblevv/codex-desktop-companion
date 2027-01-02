'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {spawnSync}=require('node:child_process');
const detect=require('../../src/detect'),handoff=require('../../src/handoff');
const desk=require('../core');
const codex=require('../../src/codex');

const cap='CC Switch local proxy failed while handling Codex endpoint /responses. Provider: Pirten 开发者计划; model: gpt-6.3-astra; upstream_status: HTTP 400; cause: 当前会话已达 80 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。';
function fixture(t) {
  const root=fs.realpathSync(os.tmpdir());
  const home=fs.mkdtempSync(path.join(root,'desk-pirten-'));
  const cwd=path.join(home,'测试目录'), storage=path.join(home,'handoffs');
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  const file=path.join(home,'proxy.db'), cc=new DatabaseSync(file);
  const now=Date.now(),roots=new Set([detect.key(cwd)]);
  fs.mkdirSync(cwd);fs.mkdirSync(path.join(home,'sessions'));
  t.after(()=>{
    db.close();cc.close();
    assert.equal(path.dirname(fs.realpathSync(home)),root);
    assert.ok(path.basename(home).startsWith('desk-pirten-'));
    fs.rmSync(home,{recursive:true,force:true});
  });
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,source TEXT,originator TEXT,thread_source TEXT,archived INTEGER,cwd TEXT,rollout_path TEXT,agent_path TEXT,attached_thread_parent_id TEXT,created_at INTEGER,updated_at INTEGER,model TEXT,model_provider TEXT,reasoning_effort TEXT,project_id TEXT,history_mode TEXT,name TEXT,title TEXT,first_user_message TEXT,sandbox_policy TEXT,approval_mode TEXT)');
  cc.exec('CREATE TABLE proxy_request_logs(session_id TEXT,app_type TEXT,data_source TEXT,status_code INTEGER,error_message TEXT,created_at INTEGER,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,latency_ms INTEGER,total_cost_usd REAL)');
  function add(originator='codex_work_desktop',label='修复构建',overrides={}) {
    const id=randomUUID(),turn_id=randomUUID(), rollout=path.join(home,'sessions','rollout-test-'+id+'.jsonl');
    const client=originator.startsWith('pirten_');
    const row={id,source:'vscode',originator,thread_source:client?originator:'user',archived:0,cwd,rollout_path:rollout,agent_path:null,attached_thread_parent_id:null,created_at:Math.floor(now/1000),updated_at:Math.floor(now/1000),model:'gpt-5.4',model_provider:'localmock',reasoning_effort:'high',project_id:null,history_mode:'paginated',name:label,title:label,first_user_message:'私人正文',sandbox_policy:'{"type":"disabled"}',approval_mode:'never',...overrides};
    db.prepare('INSERT INTO threads VALUES('+Object.keys(row).map(()=>'?').join(',')+')').run(...Object.values(row));
    const events=[
      ['session_meta',{id,source:row.source,originator,cwd,history_mode:row.history_mode}],
      ['event_msg',{type:'item_completed',thread_id:id,item:{type:'UserMessage',content:[{type:'text',text:row.first_user_message}]}}],
      ['response_item',{type:'message',role:'user',content:[]}],
      ['response_item',{type:'function_call'}],
      ['token_usage_record',{thread_id:id,session_id:id,usage:{input_tokens:100,output_tokens:10,cached_input_tokens:80}}],
      ['event_msg',{type:'task_complete',turn_id,error:{message:cap}}]
    ];
    fs.writeFileSync(rollout,events.map(([type,payload])=>JSON.stringify({timestamp:new Date(now).toISOString(),type,payload})+'\n').join(''));
    return row;
  }
  return {home,cwd,db,cc,roots,now,add,file,storage};
}

test('meter, handoff and goal recovery agree on session caps regardless of the reported limit',async t=>{
  const rule=require('../../skills/resume-text-only/scripts/cap.json');
  const {capPattern}=require('../../counter/meter');
  assert.ok(rule.message.endsWith(capPattern.source.slice(1)),'sync the shared cap.json notice with the standalone meter');
  const f=fixture(t);
  const cases=[];
  const insert=f.cc.prepare("INSERT INTO proxy_request_logs VALUES(?,'codex','proxy',400,?,1,0,0,0,500,0)");
  for(const [notice,kind] of [
    [cap.split('cause: ')[1],'rounds'],
    ['本会话累计调用已达 95 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。','calls'],
    ['当前会话已达80轮上限，请新开会话继续','rounds'],
    ['本会话累计调用已达95次上限，请新开会话继续','calls'],
    ['当前会话已达 100 轮上限，请新开会话继续','rounds'],
    ['本会话累计调用已达 100 次上限，请新开会话继续','calls'],
    ['GPT 本会话累计调用已达 100 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。','calls'],
    ['GPT 当前会话已达 100 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。','rounds'],
    ['GPT 当前会话已达 100 轮上限，请稍后重试',undefined],
    ['GPT 本会话累计调用已达 80 次上限，请新开会话继续','calls'],
    ['GPTX 当前会话已达 100 轮上限，请新开会话继续',undefined],
    ['提示 GPT 本会话累计调用已达 100 次上限，请新开会话继续',undefined],
    ['当前会话上下文已接近 250K 上限，请直接新开一个会话继续','context'],
    ['GPT '+cap.split('cause: ')[1].replace('80','130'),'rounds'],
    ['当前会话已达 95 轮上限，请新开会话继续','rounds'],
    ['本会话累计调用已达 137 次上限，请新开会话继续','calls'],
    ['GPT 本会话累计调用已达 166 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。','calls'],
    ['当前会话已达到 174 轮上限，请新建一个会话继续。','rounds'],
    ['GPT 当前会话已达到 165 轮上限。请新开会话继续。轮数按助手消息统计，工具调用也计入轮数。本次请求不再计分。','rounds'],
    ['本会话累计调用已达 208 次上限，跨日仍然累计，重发也会计次。请新开会话继续。此前记录保留。','calls'],
    ['当前会话已达 181 轮上限，请开启新会话继续（统计包含工具调用）','rounds'],
    ['当前会话上下文已接近 512K 上限，请直接新开一个会话继续','context'],
    ['当前会话上下文已达到或接近 250K 上限，请新开会话继续。此前已通过的会话不受影响，符合平台截断免计条件的短会话不计入通过率。','context'],
    ['当前会话包含敏感密钥，请新开会话继续。',undefined],
    ['当前会话已达 0 轮上限，请新开会话继续',undefined],
    ['当前会话已达 1.3 轮上限，请新开会话继续',undefined],
    ['当前会话已达 130 轮上限',undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。检测到凭证，已拦截。',undefined],
    ['当前会话已达 130 次上限，请新开会话继续',undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。请勿继续。',undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。上限按历史记录计算，请勿继续。',undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。工具调用含有凭证。',undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。已有账号配额耗尽。',undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。已有记录要求暂停。',undefined],
    ['本会话累计调用已达 208 次上限，跨日额度耗尽，请新开会话继续。',undefined],
    ['本会话累计调用已达 208 次上限，重发已被拦截，请新开会话继续。',undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。轮数'+'计'.repeat(500),undefined],
    ['当前会话已达 130 轮上限，请新开会话继续。上限按历史轮数计算。未经确认的新要求。',undefined],
    ['本账号累计调用已达 130 次上限，请新开会话继续',undefined],
    ['当前会话已达 130 轮上限，请稍后重试',undefined],
    ['当前会话已达 80 轮上限，请稍后重试',undefined]
  ]){
    const row=f.add();
    const message=cap.replace(/cause: .+$/,'cause: '+notice);
    fs.writeFileSync(row.rollout_path,fs.readFileSync(row.rollout_path,'utf8').replace(cap,message));
    insert.run('codex_'+row.id,'上游错误 (400): '+JSON.stringify({error:{message:notice}}));
    const reading=await desk.reading(f,desk.list(f.home),row,{});
    assert.equal(reading.cap,kind,notice);
    assert.equal(reading.calls,0);
    assert.equal(desk.failures(f.home,f.roots,f.now-1,f.now,new Map()).some(j=>j.id===row.id),!!kind,notice);
    const event=JSON.parse(fs.readFileSync(row.rollout_path,'utf8').trim().split('\n').at(-1));
    cases.push([event,!!kind]);
    const wrapped=(fields={})=>({...event,payload:{...event.payload,error:{message:JSON.stringify({
      error:{message,endpoint:'/responses',provider:'Pirten 开发者计划',upstream_status:400,...fields}
    })}}});
    cases.push([wrapped(),!!kind],[wrapped({upstream_status:429}),false],
      [wrapped({provider:'Other'}),false],[wrapped({endpoint:'/chat/completions'}),false]);
  }
  const expected=cases.map(([,valid])=>valid);
  assert.deepEqual(cases.map(([event])=>detect.capped(event.payload)),expected);
  const script=path.resolve(__dirname,'../../skills/resume-text-only/scripts/resume_text_only.py');
  const result=spawnSync('python',['-I','-X','utf8','-c',[
    'import json, runpy, sys',
    "cap_time=runpy.run_path(sys.argv[1])['cap_time']",
    'print(json.dumps([cap_time(e) is not None for e in json.load(sys.stdin)]))'
  ].join('\n'),script],{input:JSON.stringify(cases.map(([e])=>e)),encoding:'utf8',windowsHide:true,timeout:10000});
  assert.equal(result.status,0);
  assert.deepEqual(JSON.parse(result.stdout),expected);
});

test('unified scanner respects linked roots and editor metadata, and deduplicates scans',t=>{
  const f=fixture(t),deskRow=f.add(),user=f.add('codex_vscode'),child=f.add('pirten_handoff');
  f.add('codex_vscode','模拟',{thread_source:'subagent'});
  f.add('codex_vscode','模拟',{attached_thread_parent_id:user.id});
  f.add('pirten_handoff','模拟',{thread_source:'user'});
  const seen=new Map();
  const scan=on=>desk.monitor(f.home,f.roots,f.now-5,f.now,seen,r=>on||!desk.isEditor(r));
  assert.deepEqual(scan(false).map(r=>r.id),[deskRow.id]);
  const jobs=scan(true);
  assert.deepEqual(jobs.map(r=>r.id).sort(),[user.id,child.id].sort());
  assert.ok(jobs.every(r=>desk.current(f.home,f.roots,r,f.now-5)));
  assert.equal(scan(true).length,0);
  assert.equal(desk.list(f.home,null,true).length,3);
  assert.equal(desk.list(f.home).length,1);
});

test('one project switch controls both clients even when a menu takes focus',async t=>{
  const {wire,address,tag}=require('../../vscode/wire');
  const {setTimeout:delay}=require('node:timers/promises');
  const {home,cwd,add}=fixture(t);
  const desktop=add('codex_work_desktop','桌面任务'),editor=add('codex_vscode','编辑器任务');
  const other=add('codex_vscode','另一项目',{cwd:path.join(home,'其他目录')});
  const round=add('pirten_handoff','编辑器任务 · 第 2 轮',{first_user_message:detect.command(editor.id)});
  const newer=add('pirten_handoff','另一项目 · 第 2 轮',{cwd:other.cwd,
    first_user_message:detect.command(other.id),created_at:round.created_at+1});
  const dir=path.join(home,'Pirten/CodexCompanion'),link=path.join(dir,'vscode-link.json');
  fs.cpSync(path.resolve(__dirname,'../../skills'),path.join(home,'skills'),{recursive:true});
  fs.copyFileSync(path.resolve(__dirname,'../../rules/resume-text-only.md'),path.join(home,'AGENTS.md'));
  const extension='openai.chatgpt-0.0.1-win32-x64';
  const bin=path.join(home,'.vscode/extensions',extension,'bin/windows-x86_64/codex.exe');
  fs.mkdirSync(path.dirname(bin),{recursive:true});fs.writeFileSync(bin,'');
  const proc=require('node:child_process').spawn(process.execPath,['--no-warnings',path.resolve(__dirname,'../service.js')],{
    windowsHide:true,timeout:18000,env:{...process.env,CODEX_HOME:home,HOME:home,USERPROFILE:home,
      APPDATA:home,LOCALAPPDATA:home,PIRTEN_GATEWAY_DISABLE:'1',PIRTEN_DESKTOP_READONLY:'0'}});
  const closed=new Promise(resolve=>proc.once('close',resolve));
  const packets=[],edit=[];
  require('node:readline').createInterface({input:proc.stdout}).on('line',line=>packets.push(JSON.parse(line)));
  const send=m=>proc.stdin.write(JSON.stringify(m)+'\n');
    const view=(inEditor,executable=bin)=>send({op:'view',editor:inEditor,visible:true,bin:executable,
      viewId:inEditor?2:1,
    title:inEditor?'':desktop.name,windowId:inEditor?'editor':'desktop'});
  const status=()=>packets.filter(m=>m.event==='status').at(-1);
  const until=async fn=>{
    for(let i=0;i<150;i++){if(fn())return;await delay(25);}
    assert.fail('missing expected project/link status');
  };
  let socket;
  try{
    view(true,'');
    await until(()=>fs.existsSync(link));
    const {id}=JSON.parse(fs.readFileSync(link,'utf8'));
    const root=tag(id,detect.key(cwd)),second=tag(id,detect.key(other.cwd));
    socket=require('node:net').createConnection(address(id));
    const notify=wire(socket,m=>edit.push(m));
    const focus=(focused,active=editor.id)=>notify({op:'view',version:1,trusted:true,enabled:true,
      extension,home:tag(id,detect.key(home)),roots:[root,second],active,focused});
    focus(true);
    await until(()=>status()?.id===editor.id&&status().enabled&&edit.at(-1)?.linked);
    assert.equal(status().mode,'VS Code');
    assert.equal(status().viewId,2);
    assert.equal(edit.at(-1).latest,round.id);
    assert.equal(edit.at(-1).root,root);
    focus(true,null);
    await until(()=>!status().id && edit.at(-1).latest===undefined);
    focus(true,other.id);
    await until(()=>status().id===other.id && edit.at(-1).latest===newer.id);
    focus(true);
    await until(()=>status().id===editor.id && edit.at(-1).latest===round.id);
    focus(false);
    await until(()=>!status().editorFocused);
    assert.equal(status().id,editor.id);
    send({op:'project',id:editor.id,cwd,enabled:false});
    await until(()=>status().pausedCount===1&&edit.at(-1)?.partial);
    assert.equal(status().enabled,false);
    view(false);
    await until(()=>status().id===desktop.id);
    assert.equal(status().viewId,1);
    assert.equal(status().enabled,false);
    // The visible page can be a local VS Code thread opened in ChatGPT.
    // Its identity, not another project's title, decides which meter to display.
    const g=new DatabaseSync(path.join(home,'.codex-global-state.sqlite'));
    try{
      g.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
      g.prepare("INSERT INTO settings VALUES('desktop-last-route-v1',?)").run(JSON.stringify('/local/'+editor.id));
      const desktopPage=(viewId,title)=>send({op:'view',visible:true,windowId:'desktop',bin,viewId,title});
      desktopPage(3,editor.name);
      await until(()=>status().viewId===3);
      assert.equal(status().id,editor.id);
      assert.ok(status().byId && !status().enabled);
      desktopPage(4,desktop.name);
      await until(()=>status().viewId===4);
      assert.equal(status().id,undefined);
      assert.equal(status().matchIssue,'title');
      assert.equal(status().calls,null);
      g.exec('DELETE FROM settings');
      view(false);
      await until(()=>status().id===desktop.id);
    }finally{g.close();}
    const capNow=row=>fs.appendFileSync(row.rollout_path,JSON.stringify({timestamp:new Date().toISOString(),
      type:'event_msg',payload:{type:'task_complete',turn_id:randomUUID(),error:{message:cap}}})+'\n');
    capNow(desktop);capNow(editor);
    await delay(650);
    send({op:'project',id:desktop.id,cwd,enabled:true});
    await until(()=>status().enabled&&!edit.at(-1)?.partial);
    view(true);focus(true,other.id);
    await until(()=>status().id===other.id);
    send({op:'project',id:editor.id,cwd,enabled:false});
    await until(()=>packets.at(-1)?.event==='notice');
    assert.equal(status().pausedCount,0);
    send({op:'global',enabled:false});
    await until(()=>!status().globalEnabled && edit.at(-1)?.enabled===false);
    capNow(editor);
    await delay(150);
    send({op:'global',enabled:true});
    await until(()=>status().globalEnabled && edit.at(-1)?.enabled);
    socket.end();
    await until(()=>status().editorCount===0);
    capNow(editor);
    await delay(650);
    assert.ok(!packets.some(p=>p.event==='progress'||p.pending>0));
    assert.ok(!edit.some(p=>p.op==='open'));
    assert.ok(!JSON.stringify(edit).includes(JSON.stringify(detect.key(cwd))));
    assert.equal(handoff.history(path.join(home,'Code/User/globalStorage/paul-local.codex-pirten-full/handoffs')).length,0);
  }finally{
    socket?.destroy();proc.stdin.end();assert.equal(await closed,0);
  }
});

test('desktop caps respect the root filter, VS Code never takes their children',t=>{
  const f=fixture(t), a=f.add(), b=f.add('pirten_desktop'), v=f.add('codex_vscode'), c=f.add('pirten_handoff');
  for(const change of [{agent_path:'/a'},{attached_thread_parent_id:a.id},{archived:1},{cwd:f.home},{thread_source:'subagent'}]) f.add(undefined,'忽略',change);
  const scan=(roots,since=f.now-1)=>desk.failures(f.home,roots,since,f.now,new Map());
  assert.deepEqual(scan(new Set()),[]);
  assert.deepEqual(scan(f.roots,f.now+1),[]);
  assert.deepEqual(scan(f.roots).map(r=>r.id).sort(),[a.id,b.id].sort());
  assert.deepEqual(detect.recent(f.home,f.roots,f.now-1,f.now,new Map()).map(r=>r.id).sort(),[v.id,c.id].sort());
  const [job]=scan(f.roots);
  assert.ok(desk.current(f.home,f.roots,job,f.now-1));
  fs.appendFileSync(job.rollout_path,JSON.stringify({type:'event_msg',payload:{type:'turn_aborted'}})+'\n');
  assert.equal(!!desk.current(f.home,f.roots,job,f.now-1),false);
});

test('independent sessions group by a verified chain, never by project, title or last access',t=>{
  const f=fixture(t),root=f.add(),other=f.add();
  const next=(a,overrides={})=>f.add('pirten_desktop','后续',{first_user_message:'codex resume '+a.id,...overrides});
  const second=next(root),third=next(second),different=next(other);
  next(root,{attached_thread_parent_id:root.id});
  next(root,{agent_path:'/worker'});
  const elsewhere=next(root,{cwd:f.home});
  const manual=f.add('codex_work_desktop','手动',{first_user_message:'codex resume '+root.id});
  f.db.prepare('UPDATE threads SET updated_at=updated_at+10 WHERE id=?').run(second.id);
  const rows=desk.list(f.home),latest=desk.latestRounds(rows);
  assert.equal(rows.length,7);
  assert.equal(latest.get(root.id).id,third.id);
  assert.equal(latest.get(second.id).id,third.id);
  assert.equal(latest.get(other.id).id,different.id);
  assert.equal(latest.has(elsewhere.id),false);
  assert.equal(latest.has(manual.id),false);
  const tree=desk.taskTree(rows).filter(t=>t.rounds.length);
  assert.equal(tree.length,2);
  assert.deepEqual(tree.find(t=>t.id===root.id).rounds.map(r=>r.id),[second.id,third.id]);
  assert.deepEqual(tree.find(t=>t.id===other.id).rounds.map(r=>r.id),[different.id]);
});

test('only a unique title follows automatically, manual choice resets when title changes',t=>{
  const f=fixture(t),a=f.add(),b=f.add('codex_work_desktop','打包'),state={};
  const select=title=>desk.select(desk.list(f.home),title,state);
  assert.equal(select(' 修复构建 ').row.id,a.id);
  f.add();
  assert.equal(select('修复构建').row,undefined);
  state.pin=a.id;
  assert.equal(select('修复构建').row.id,a.id);
  assert.equal(select('打包').row.id,b.id);
  assert.equal(select('ChatGPT').row,undefined);
  assert.equal(select('').row,undefined);
  assert.equal(JSON.stringify(desk.list(f.home)).includes('私人正文'),false);
});

test('follow the local route across duplicate titles and release a pin on navigation',t=>{
  let g;
  t.after(()=>g?.close());
  const f=fixture(t),a=f.add(),b=f.add(),c=f.add(undefined,'打包'),state={};
  const rows=desk.list(f.home);
  const select=(title=a.name,window='1',multiple=false)=>desk.select(rows,title,state,desk.route(f.home),window,multiple);
  assert.equal(select().row,undefined);
  g=new DatabaseSync(path.join(f.home,'.codex-global-state.sqlite'));
  g.exec('CREATE TABLE settings(scope TEXT,key TEXT,value TEXT)');
  const put=(route,scope='owner')=>g.prepare("INSERT INTO settings VALUES(?,'desktop-last-route-v1',?)").run(scope,JSON.stringify(route));
  const set=route=>{g.exec('DELETE FROM settings');put(route);};
  set('/local/'+a.id);
  assert.equal(select().row.id,a.id);
  state.pin=c.id;
  assert.equal(select().row.id,c.id);
  set({route:'/local/'+b.id,row:{sidebarThreadLocationId:'pinned:'+a.id}});
  assert.equal(select().row.id,b.id);
  assert.equal(state.pin,null);
  assert.equal(select(c.name).row,undefined); // window title and route still disagree
  assert.equal(select(a.name,'1',true).row,undefined); // global route may belong to another window
  state.pin=a.id;
  assert.equal(select(a.name,'1',true).row.id,a.id);
  assert.equal(select(a.name,'2',true).row,undefined);
  set('/local/'+randomUUID());
  assert.equal(select(c.name).row,undefined);
  for(const route of ['/settings','/remote/'+a.id,'/local/'+a.id+'/other',{row:{id:a.id}}]){
    set(route);
    assert.equal(select(c.name).row,undefined);
  }
  set('/local/'+a.id);put('/local/'+b.id,'other');
  assert.equal(select().row,undefined);
  g.exec('DELETE FROM settings');
  assert.equal(select(c.name).row.id,c.id);
});

test('split shared calls, keep main rounds after late agents and leave zero or ambiguous usage separate',async t=>{
  const f=fixture(t),root=f.add(),agent=f.add(undefined,'代理',{agent_path:'/a'}),nested=f.add(undefined,'代理',{agent_path:'/b'});
  f.db.exec('CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)');
  const edge=f.db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)');
  edge.run(root.id,agent.id);edge.run(agent.id,nested.id);
  const proxy=(input,at=1)=>f.cc.prepare("INSERT INTO proxy_request_logs VALUES(?,'codex','proxy',200,null,?,?,?,?,500,0)").run(
    'codex_'+root.id,at,input,input?10:0,input?80:0);
  const record=(thread,input,session=root.id)=>{
    const events=[['response_item',{type:'message',role:'user'}],['response_item',{type:'function_call'}],
      ['token_usage_record',{thread_id:thread.id,session_id:session,usage:{input_tokens:input,output_tokens:10,cached_input_tokens:80}}]];
    fs.appendFileSync(thread.rollout_path,events.map(([type,payload])=>JSON.stringify({timestamp:'now',type,payload})+'\n').join(''));
  };
  for(const thread of [agent,nested])fs.truncateSync(thread.rollout_path);
  record(agent,200);record(agent,300);record(nested,400);
  proxy(100);proxy(200,2);proxy(300,3);proxy(400,4);proxy(0,5);
  const cache={},read=()=>desk.reading(f,desk.list(f.home),root,cache);
  const values=async()=>{
    const r=await read();
    return [r.calls,r.mainCalls,r.agentCalls,r.empty,r.unknownCalls,r.users,r.assistant];
  };
  assert.deepEqual(await values(),[5,1,3,1,0,1,0]);
  proxy(400,4); // a same-second tie and a repeated signature
  assert.deepEqual(await values(),[6,1,2,1,2,1,0]);
  record(nested,500,randomUUID());proxy(500,6);
  assert.deepEqual(await values(),[7,1,2,1,3,1,0]);
  fs.unlinkSync(agent.rollout_path);
  proxy(600,7);
  assert.deepEqual(await values(),[8,1,0,1,6,1,0]);
  record(root,600);cache.retry=0;
  assert.deepEqual(await values(),[8,2,0,1,5,2,1]);
  fs.appendFileSync(root.rollout_path,JSON.stringify({timestamp:'now',type:'compacted'})+'\n');
  record(root,700);proxy(700,8);
  assert.deepEqual(await values(),[9,3,0,1,5,undefined,undefined]);
});

test('a signature present in both histories cannot be assigned to either side',async t=>{
  const f=fixture(t),root=f.add(),child=f.add(undefined,'代理',{agent_path:'/sub'});
  f.db.exec('CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)');
  f.db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?)').run(root.id,child.id);
  const log=fs.readFileSync(child.rollout_path,'utf8').replace('"session_id":"'+child.id+'"','"session_id":"'+root.id+'"');
  fs.writeFileSync(child.rollout_path,log);
  f.cc.prepare("INSERT INTO proxy_request_logs VALUES(?,'codex','proxy',200,null,1,100,10,80,500,0)").run('codex_'+root.id);
  const r=await desk.reading(f,desk.list(f.home),root,{});
  assert.deepEqual([r.mainCalls,r.agentCalls,r.unknownCalls,r.assistant],[0,0,1,undefined]);
});

test('match only selected proxy traffic, show estimate, ignore imported rows and other projects',async t=>{
  const f=fixture(t),a=f.add(),b=f.add(undefined,'其他',{cwd:f.home});
  const add=(id,source)=>f.cc.prepare("insert into proxy_request_logs values(?,'codex',?,200,null,?,100,10,80,500,0.1)").run('codex_'+id,source,Math.floor(f.now/1000));
  add(a.id,'proxy');add(a.id,'import');add(b.id,'proxy');
  const r=await desk.reading(f,desk.list(f.home),a,{});
  assert.deepEqual([r.calls,r.users,r.assistant,r.speed,r.hit,r.total,r.today],[1,1,0,20,80,'0.10','0.10']);
  assert.equal((await desk.reading({...f,file:f.file+'.absent'},[],a,{})).calls,null);
});

test('desktop snapshot and its automatic child recover visible text only, not a different project',t=>{
  const f=fixture(t),a=f.add(),b=f.add('pirten_desktop','第二轮',{first_user_message:'codex resume '+a.id});
  const script=path.resolve(__dirname,'../../skills/resume-text-only/scripts/resume_text_only.py');
  const run=cwd=>spawnSync('python',['-I','-X','utf8',script,b.id],{cwd,encoding:'utf8',env:{...process.env,CODEX_HOME:f.home,CODEX_THREAD_ID:randomUUID()}});
  const result=run(f.cwd);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).messages,[{role:'user',text:'私人正文'}]);
  assert.notEqual(run(f.home).status,0);
});

test('75 independent continuations remain siblings and text recovery reaches the original task',t=>{
  const f=fixture(t),root=f.add(),chain=[];
  let prev=root;
  for(let n=1;n<=75;n++){
    const row=f.add('pirten_desktop','后续 '+n,{first_user_message:'codex resume '+prev.id});
    fs.appendFileSync(row.rollout_path,JSON.stringify({type:'event_msg',payload:{type:'item_completed',
      thread_id:row.id,item:{type:'AgentMessage',content:[{type:'text',text:'进展 '+n}]}}})+'\n');
    chain.push(row.id);
    prev=row;
  }
  const tree=desk.taskTree(desk.list(f.home));
  assert.equal(tree.length,1);
  assert.equal(tree[0].id,root.id);
  assert.deepEqual(tree[0].rounds.map(r=>r.id),chain);
  const script=path.resolve(__dirname,'../../skills/resume-text-only/scripts/resume_text_only.py');
  const result=spawnSync('python',['-I','-X','utf8',script,prev.id],
    {cwd:f.cwd,encoding:'utf8',env:{...process.env,CODEX_HOME:f.home,CODEX_THREAD_ID:randomUUID()}});
  assert.equal(result.status,0,result.stderr);
  const {messages}=JSON.parse(result.stdout);
  assert.equal(messages.length,76);
  assert.equal(messages[0].text,root.first_user_message);
  assert.equal(messages.at(-1).text,'进展 75');
});

test('same cross-client claim prevents creation, even when enabled twice',async t=>{
  const f=fixture(t);const a=f.add();
  const [job]=desk.failures(f.home,f.roots,f.now-1,f.now,new Map());
  handoff.claim(f.storage,a.id)({source:a.id,state:'claimed'});
  const result=await desk.deliver({...f,since:f.now-1,active:()=>true},job);
  assert.equal(result,undefined);
  assert.equal(handoff.history(f.storage).length,1);
  assert.equal(handoff.history(f.storage)[0].state,'claimed');
});

test('stopped or exhausted goals never submit a new desktop message',async t=>{
  const f=fixture(t);
  const db=new DatabaseSync(path.join(f.home,'goals_1.sqlite'));
  db.exec('CREATE TABLE thread_goals(thread_id TEXT,goal_id TEXT,objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER,updated_at_ms INTEGER)');
  const stopped=['paused','complete','blocked','budgetLimited','active'];
  for(const state of stopped){
    const r=f.add();
    db.prepare("insert into thread_goals values(?,?,'do not relaunch',?,20,?,?)")
      .run(r.id,randomUUID(),state,state==='active'?20:0,f.now-3000);
  }
  db.close();
  for(const job of desk.failures(f.home,f.roots,f.now-1,f.now,new Map()))
    await desk.deliver({...f,since:f.now-1,active:()=>true},job);
  const history=handoff.history(f.storage);
  assert.equal(history.length,5);
  assert.ok(history.every(h=>!h.child && !h.delivered && !h.code));
});

test('manual recovery wins and a freshly capped child does not loop',async t=>{
  const f=fixture(t),first=f.add(), second=f.add('pirten_desktop','新会话',{first_user_message:'codex resume '+first.id});
  const [a,b]=[first,second].map(r=>desk.failures(f.home,f.roots,f.now-1,f.now,new Map()).find(j=>j.id===r.id));
  const opts={...f,since:f.now-1,active:()=>true};
  await desk.deliver(opts,a);
  assert.equal(handoff.history(f.storage).length,0);
  handoff.claim(f.storage,first.id)({time:f.now-5000,source:first.id,child:second.id,cwd:f.cwd});
  await desk.deliver(opts,b);
  assert.equal(handoff.history(f.storage)[0].child,undefined);
  assert.match(handoff.history(f.storage)[0].state,/一分钟/);
});

test('source permission changes, a new input, a later stop and an abort all cancel delivery',async t=>{
  const f=fixture(t);
  for(let i=0;i<4;i++){
    const a=f.add();
    const job=desk.failures(f.home,f.roots,f.now-1,f.now,new Map()).find(r=>r.id===a.id);
    const control=new AbortController();
    if(i===0)f.db.prepare("update threads set approval_mode='on-request' where id=?").run(a.id);
    if(i===1)fs.appendFileSync(a.rollout_path,JSON.stringify({type:'event_msg',payload:{type:'item_completed',item:{type:'UserMessage'}}})+'\n');
    if(i===2)fs.appendFileSync(a.rollout_path,JSON.stringify({type:'event_msg',payload:{type:'thread_goal_cleared'}})+'\n');
    if(i===3)control.abort();
    await desk.deliver({...f,since:f.now-1,signal:control.signal,active:()=>true},job);
  }
  assert.equal(handoff.history(f.storage).length,0);
});

test('desktop pickup verifies the exact original queued input',async()=>{
  const source=randomUUID(),child=randomUUID(),id=randomUUID();
  const text='codex resume '+source;
  const item={clientUserMessageId:id,input:[{type:'text',text}]};
  const matches=data=>codex.queueMatches(async(method,params)=>{
    assert.equal(method,'thread/queue/list');
    assert.deepEqual(params,{threadId:child});
    return {data};
  },source,child,id);
  assert.equal(await matches([item]),true);
  for(const data of [[],[item,item],[{...item,clientUserMessageId:randomUUID()}],
    [{...item,input:[...item.input,...item.input]}],[{...item,input:[{type:'text',text:text+'!'}]}],
    [{...item,input:[{type:'other',text}]}]])assert.equal(await matches(data),false);
});

for(const situation of ['queue changed','source changed','open failed','received','agent-created source','user switched','late route','no route','return failed'])
test('desktop owns the turn and never resends when '+situation,async t=>{
  const f=fixture(t),messageId=randomUUID();
  const source=situation==='agent-created source'
    ?f.add('Codex Desktop','Independent',{thread_source:'agent_created_thread'}):f.add();
  const [job]=desk.failures(f.home,f.roots,f.now-1,f.now,new Map());
  const previous=randomUUID(),original=randomUUID();
  handoff.claim(f.storage,previous)({source:previous,child:job.id,time:f.now,deliveredAt:f.now-3600000});
  let child,queued=0,route=situation==='no route'?null:original,connected=false;
  const events=[];
  t.mock.method(codex,'create',async()=>{
    child=f.add(desk.client,'续接',{first_user_message:''});
    return child.id;
  });
  t.mock.method(codex,'addToQueue',async()=>{queued++;return messageId;});
  t.mock.method(codex,'syncTitle',async()=>{});
  t.mock.method(codex,'session',async(opts,run)=>{
    connected=true;
    try{return await run(async(method,params)=>{
      assert.equal(params.threadId,child.id);
      assert.equal(method,'thread/queue/list','companion must not own the turn');
      if(situation==='source changed')f.db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(source.id);
      return {data:situation==='queue changed'?[]:[{clientUserMessageId:messageId,
        input:[{type:'text',text:detect.command(source.id)}]}]};
    });}finally{connected=false;}
  });
  const run=()=>desk.deliver({...f,since:f.now-1,active:()=>true,readRoute:()=>route,
    open(id){
      assert.equal(connected,false);
      assert.equal(id,child.id);
      events.push('open');
      if(situation==='open failed')throw Error('desktop unavailable');
      if(situation==='late route')setTimeout(()=>{route=id;},30);
      else route=id;
      f.db.prepare('UPDATE threads SET first_user_message=? WHERE id=?').run(detect.command(source.id),id);
    },
    onDelivered(){
      events.push('receipt');
      if(situation==='user switched')route=randomUUID();
    },
    restore(id,page){
      events.push('return');
      assert.equal(id,child.id);assert.equal(page,original);
      if(situation==='return failed')throw Error('return failed');
      route=page;
    }},job);
  const sent=!['queue changed','source changed','open failed'].includes(situation);
  if(situation==='open failed')await assert.rejects(run(),/desktop unavailable/);
  else assert.equal((await run()).delivered,sent);
  await run();
  assert.equal(queued,1);
  const expected=sent?['open','receipt']:situation==='open failed'?['open']:[];
  if(['received','agent-created source','late route','return failed'].includes(situation))expected.push('return');
  assert.deepEqual(events,expected);
  assert.equal(!!handoff.history(f.storage)[0].delivered,sent);
});

test('independent agent-created threads share the meter, task tree and cap scanner',async t=>{
  const f=fixture(t), plain=f.add('Codex Desktop','Regular');
  const make=(label,attrs={},origin='Codex Desktop')=>f.add(origin,label,{thread_source:'agent_created_thread',...attrs});
  const a=make('Mirror A'), b=make('Mirror B',{},'codex_work_desktop'), editor=make('Editor',{},'codex_vscode');
  for(const opts of [{archived:1},{attached_thread_parent_id:plain.id},{agent_path:'/task'},
      {thread_source:'subagent'},{rollout_path:path.join(f.home,'invalid')},{cwd:'relative'}])make('ignore',opts);
  for(const name of ['other','pirten_desktop','pirten_handoff'])make('ignore',{},name);
  const all=desk.list(f.home,null,true), desktop=[plain,a,b], linked=[...desktop,editor];
  const ids=rows=>rows.map(r=>r.id).sort();
  assert.deepEqual(ids(desk.list(f.home)),ids(desktop));
  assert.deepEqual(ids(all),ids(linked));
  assert.deepEqual(ids(desk.taskTree(all)),ids(linked));
  for(const accepted of [a,b,editor]) {
    const sel=desk.select(all,accepted.name,{},accepted.id,'1',false);
    assert.ok(sel.byId && sel.row.id===accepted.id);
    assert.equal(desk.select(all,plain.name,{},accepted.id,'1').row,undefined);
  }
  const insert=f.cc.prepare("insert into proxy_request_logs values(?,'codex','proxy',200,null,?,100,10,80,500,0.1)");
  for(const row of [plain,a,b,b,editor])insert.run('codex_'+row.id,Math.floor(f.now/1000));
  const cache={};
  for(const [r,n] of [[a,1],[b,2],[plain,1],[b,2],[editor,1]]){
    const read=await desk.reading(f,all,all.find(v=>v.id===r.id),cache);
    assert.equal(read.calls,n);
    // Repeated signatures in B are deliberately ambiguous; do not invent rounds.
    assert.equal(read.users,n===1?1:undefined);
    assert.equal(read.mainCalls+read.agentCalls+read.unknownCalls+read.empty,n);
  }
  const since=f.now-1, seen=new Map();
  const scan=connected=>desk.monitor(f.home,f.roots,since,f.now,seen,connected);
  assert.deepEqual(ids(desk.failures(f.home,f.roots,since,f.now,new Map())),ids(desktop));
  const jobs=scan(r=>!desk.isEditor(r));
  assert.deepEqual(ids(jobs),ids(desktop));
  const connected=scan(()=>true);
  assert.deepEqual(ids(connected),[editor.id]);
  assert.deepEqual(scan(()=>true),[]);
  for(const job of [...jobs,...connected]){
    assert.ok(desk.current(f.home,f.roots,job,since));
    assert.ok(!desk.current(f.home,new Set(),job,since));
    f.db.prepare("UPDATE threads SET thread_source=? WHERE id=?").run(
      job.thread_source==='user'?'agent_created_thread':'user',job.id);
    assert.ok(!desk.current(f.home,f.roots,job,since),'a changed source must invalidate the pending job');
  }
});
test('same-name independent threads stay separate across windows and handoff rounds',t=>{
  const f=fixture(t),r=f.add('Codex Desktop','Twin');
  const a=f.add('Codex Desktop','Twin',{thread_source:'agent_created_thread'});
  const child=f.add(desk.client,'Twin · 第 2 轮',{first_user_message:detect.command(a.id)});
  const rows=desk.list(f.home,null,true), st={};
  const tree=desk.taskTree(rows);
  assert.equal(tree.length,2);
  assert.deepEqual(tree.find(x=>x.id===a.id).rounds.map(x=>x.id),[child.id]);
  assert.deepEqual(tree.find(x=>x.id===r.id).rounds,[]);
  assert.equal(desk.latestRounds(rows).get(a.id).id,child.id);
  assert.equal(desk.select(rows,'Twin',st,a.id,'w',false).row.id,a.id);
  assert.equal(desk.select(rows,'Twin',st,undefined,'w',false).row,undefined);
  assert.equal(desk.select(rows,'Twin',st,a.id,'w',true).row,undefined);
  st.pin=a.id;
  assert.equal(desk.select(rows,'Twin',st,a.id,'w',true).row.id,a.id);
  assert.equal(desk.select(rows,'Twin',st,r.id,'w',false).row.id,r.id);
  assert.equal(st.pin,null);
  assert.equal(desk.select(rows,'Twin',st,null,'w',false).row,undefined);
});

test('service shares project controls, task tree and meter for ordinary and agent-created threads',async t=>{
  const f=fixture(t);
  const a=f.add('Codex Desktop','Stat view',{thread_source:'agent_created_thread'});
  const b=f.add('Codex Desktop','Ordinary');
  fs.cpSync(path.resolve(__dirname,'../../skills'),path.join(f.home,'skills'),{recursive:true});
  fs.copyFileSync(path.resolve(__dirname,'../../rules/resume-text-only.md'),path.join(f.home,'AGENTS.md'));
  fs.writeFileSync(path.join(f.home,'codex.exe'),'');
  fs.mkdirSync(path.join(f.home,'.cc-switch'));
  f.cc.prepare("insert into proxy_request_logs values(?,'codex','proxy',200,null,?,100,10,80,500,0.1)").run('codex_'+a.id,Math.floor(f.now/1000));
  f.cc.exec("VACUUM INTO '"+path.join(f.home,'.cc-switch','cc-switch.db').replaceAll("'","''")+"'");
  const routes=new DatabaseSync(path.join(f.home,'.codex-global-state.sqlite'));
  routes.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT)');
  const go=r=>routes.prepare("INSERT OR REPLACE INTO settings VALUES('desktop-last-route-v1',?)").run(JSON.stringify('/local/'+r.id));
  const child=require('node:child_process').spawn(process.execPath,['--no-warnings',path.resolve(__dirname,'../service.js')],{
    windowsHide:true,env:{...process.env,USERPROFILE:f.home,HOME:f.home,LOCALAPPDATA:f.home,APPDATA:f.home,CODEX_HOME:f.home,
    PIRTEN_DESKTOP_READONLY:'0',PIRTEN_GATEWAY_DISABLE:'1'},timeout:10000});
  const next=require('node:readline').createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const closed=new Promise(resolve=>child.on('close',resolve));
  const call=async obj=>{
    child.stdin.write(JSON.stringify(obj)+'\n');
    const {value}=await next.next();assert.ok(value);return JSON.parse(value);
  };
  const view={op:'view',title:'ChatGPT',visible:true,windowId:'main',bin:path.join(f.home,'codex.exe')};
  try{
    go(a);
    const s=await call(view);
    assert.equal(s.id,a.id);assert.equal(s.byId,true);
    assert.equal(s.calls,1);assert.equal(s.users,1);assert.equal(s.assistant,0);
    assert.equal(s.local,true);assert.equal(s.enabled,true);
    const paused=await call({op:'project',enabled:false,id:a.id,cwd:s.cwd});
    assert.equal(paused.event,'status');assert.equal(paused.enabled,false);assert.equal(paused.pausedCount,1);
    const tree=await call({op:'tree'});
    assert.deepEqual(tree.items.map(r=>r.id).sort(),[a.id,b.id].sort());
    go(b);
    const ordinary=await call(view);assert.equal(ordinary.id,b.id);assert.equal(ordinary.calls,null);
    assert.equal(ordinary.enabled,false);
    const resumed=await call({op:'project',enabled:true,id:b.id,cwd:ordinary.cwd});
    assert.equal(resumed.enabled,true);assert.equal(resumed.pausedCount,0);
    const manual=await call({op:'pin',id:a.id});assert.equal(manual.id,a.id);assert.equal(manual.calls,1);
    assert.equal(manual.enabled,true);
    const auto=await call({op:'pin',id:''});assert.equal(auto.id,b.id);
    const editor=await call({...view,editor:true});
    assert.ok(editor.choices.some(r=>r.id===a.id));assert.equal(editor.id,undefined);
  }finally{routes.close();child.stdin.end();assert.equal(await closed,0);}
});
