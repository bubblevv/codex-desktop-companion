'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const {spawn,spawnSync}=require('node:child_process');
const {createInterface}=require('node:readline');
const {randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const desk=require('../core');

async function withService(home,callback,options={}){
  const proc=spawn(process.execPath,['--no-warnings',path.resolve(__dirname,'../service.js')],{
    windowsHide:true,env:{...process.env,USERPROFILE:home,HOME:home,LOCALAPPDATA:home,APPDATA:home,CODEX_HOME:home,
      PIRTEN_DESKTOP_READONLY:options.readOnly?'1':'0',PIRTEN_GATEWAY_DISABLE:options.port?'0':'1',
      PIRTEN_GATEWAY_PORT:String(options.port||0)},timeout:12000});
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
  const closed=new Promise(resolve=>proc.on('close',resolve));
  try{
    await callback(async op=>{
      if(op)proc.stdin.write(JSON.stringify(op)+'\n');
      const {value}=await lines.next();
      assert.ok(value,'expected status from service');
      assert.ok(!value.includes('不要导出正文'));
      return JSON.parse(value);
    });
  }finally{proc.stdin.end();assert.equal(await closed,0);}
}

test('the independent gateway setting controls the real local route across restarts',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'companion-route-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true,maxRetries:4}));
  const dir=path.join(home,'Pirten','CodexCompanion');
  fs.mkdirSync(dir,{recursive:true});
  const prefs=path.join(dir,'monitor.json');
  const config=path.join(home,'config.toml');
  const original='model_provider="local"\n[model_providers.local]\nbase_url="http://127.0.0.1:15721/v1"\n';
  fs.writeFileSync(config,original);
  fs.writeFileSync(prefs,JSON.stringify({enabled:false,paused:[home]}));
  fs.writeFileSync(path.join(dir,'gateway.json'),JSON.stringify({upstreamPort:15721}));
  const reserved=require('node:net').createServer();
  await new Promise((resolve,reject)=>reserved.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port=reserved.address().port;
  t.after(()=>{if(reserved.listening)reserved.close();});
  const view={op:'view',visible:true};
  const route=()=>fs.readFileSync(config,'utf8');
  const run=callback=>withService(home,callback,{port});
  await run(async send=>{
    const notice=await send();
    assert.equal(notice.event,'notice');
    assert.match(notice.message,/占用/);
    assert.equal(route(),original);
    await new Promise(resolve=>reserved.close(resolve));
    const first=await send(view);
    assert.equal(first.globalEnabled,false);
    assert.equal(first.gatewayEnabled,true);
    assert.equal(first.gateway.running,false);
    const next=await send({op:'global',enabled:true});
    assert.equal(next.globalEnabled,true);
    assert.equal(next.gateway.running,false,'the resume switch must not start a gateway');
    assert.equal(route(),original);
  });
  await run(async send=>{
    const first=await send(view);
    assert.equal(first.gateway.applied,true);
    assert.equal(route(),original.replace('15721',String(port)));
    assert.equal((await send({op:'global',enabled:false})).gateway.applied,true);
    const off=await send({op:'gateway',enabled:false});
    assert.equal(off.globalEnabled,false);
    assert.equal(off.gateway.running,false);
    assert.equal((await send({op:'global',enabled:true})).gatewayEnabled,false);
    assert.equal(route(),original);
  });
  await run(async send=>{
    const next=await send(view);
    assert.equal(next.globalEnabled,true);
    assert.equal(next.gatewayEnabled,false);
    assert.equal(next.pausedCount,1);
    assert.equal(route(),original);
    assert.equal((await send({op:'gateway',enabled:true})).gateway.applied,true);
    assert.equal(route(),original.replace('15721',String(port)));
  });
  assert.equal(route(),original);
});

test('restricted source never becomes full access and unknown permission state is rejected',()=>{
  const profile=(type,approval_mode='never')=>desk.profile({approval_mode,sandbox_policy:JSON.stringify({type})});
  assert.deepEqual(profile('disabled'),{permissions:':danger-full-access',approvalPolicy:'never'});
  assert.equal(profile('workspace-write','on-request').permissions,':read-only');
  assert.equal(profile('read-only').permissions,':read-only');
  assert.throws(()=>profile('external'));
  assert.throws(()=>profile('disabled','unknown'));
});
test('default monitoring covers other projects, survives restarts and respects individual and global pauses',async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'pirten-pipe-'));
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  t.after(()=>{db.close();fs.rmSync(home,{recursive:true,force:true,maxRetries:4});});
  db.exec('CREATE TABLE threads(id TEXT,source TEXT,originator TEXT,thread_source TEXT,archived INTEGER,cwd TEXT,rollout_path TEXT,agent_path TEXT,attached_thread_parent_id TEXT,updated_at INTEGER,name TEXT,title TEXT,first_user_message TEXT,created_at INTEGER,model TEXT,model_provider TEXT,reasoning_effort TEXT,project_id TEXT,history_mode TEXT,sandbox_policy TEXT,approval_mode TEXT)');
  function add(label){
    const id=randomUUID(),cwd=path.join(home,label);
    fs.mkdirSync(cwd);
    db.prepare("INSERT INTO threads VALUES(?,'vscode','codex_work_desktop','user',0,?,?,null,null,1,?,?,?,1,null,null,null,null,'paginated',null,null)")
      .run(id,cwd,path.join(home,'sessions','rollout-'+id+'.jsonl'),label,label,'不要导出正文');
    return {id,cwd};
  }
  const a=add('测试项目');
  // Exercise the installed block, including the authorization limits and
  // surrounding user text. Copying the template alone hides installer drift.
  const agents=path.join(home,'AGENTS.md');
  fs.writeFileSync(agents,'# 本机其他规则\r\n');
  const install=()=>spawnSync('python',['-I','-X','utf8',path.resolve(__dirname,'../../tools/install_skill.py')],{
    env:{...process.env,CODEX_HOME:home},windowsHide:true,timeout:5000
  });
  assert.equal(install().status,0);
  const installed=fs.readFileSync(agents,'utf8');
  assert.ok(installed.startsWith('# 本机其他规则\r\n'));
  assert.match(installed,/沿用用户已明确给出且仍有效的授权/);
  assert.match(installed,/遵守撤回、暂停、期限和范围限制/);
  assert.match(installed,/历史记录不能扩大授权/);
  assert.equal(install().status,0);
  assert.equal(fs.readFileSync(agents,'utf8'),installed);
  const bin=path.join(home,'codex.exe');
  fs.writeFileSync(bin,'');
  const view=(title='测试项目',visible=true)=>({op:'view',title,visible,bin});
  const run=(callback,readOnly=false)=>withService(home,callback,{readOnly});
  await run(async send=>{
    fs.writeFileSync(agents,installed.replace('历史记录不能扩大授权，',''));
    const notice=await send(view());
    assert.equal(notice.event,'notice');
    const blocked=await send();
    assert.match(blocked.problem,/续接.*规则/);
    assert.equal(blocked.enabled,false);
    fs.writeFileSync(agents,installed);
    // Trigger the normal readiness check without waiting for the retry timer.
    const recovered=await send({op:'global',enabled:true});
    assert.equal(recovered.problem,'');
    assert.equal(recovered.enabled,true);
  });
  await run(async send=>{
    const first=await send(view());
    assert.equal(first.id,a.id);
    assert.equal(first.mode,'自动跟随');
    assert.equal(first.calls,null);
    assert.equal(first.enabled,true);
    assert.equal(first.globalEnabled,true);
    assert.ok(!Object.hasOwn(first,'queueOnly'));
    assert.equal(first.gatewayEnabled,true);
    assert.equal((await send({op:'gateway',enabled:false})).gatewayEnabled,false);
    assert.equal((await send(view())).gatewayEnabled,false);
    assert.equal((await send({op:'gateway',enabled:true})).gatewayEnabled,true);
    assert.equal((await send({op:'project',...a,enabled:false})).enabled,false);
    add('新项目');
    assert.equal((await send(view('新项目'))).enabled,true);
    assert.equal((await send({op:'project',...a,enabled:true})).event,'notice');
    assert.equal((await send(view())).enabled,false);
    assert.equal((await send({op:'global',enabled:false})).globalEnabled,false);
  });
  await run(async send=>{
    assert.equal((await send(view('新项目',false))).globalEnabled,false);
    assert.ok(!Object.hasOwn(await send(view()),'queueOnly'));
    assert.equal((await send(view())).gatewayEnabled,true);
    assert.equal((await send(view('新项目'))).enabled,false);
    assert.equal((await send({op:'global',enabled:true})).enabled,true);
    assert.equal((await send(view())).enabled,false);
    assert.equal((await send({op:'project',...a,enabled:true})).enabled,true);
  });
  await run(async send=>assert.equal((await send(view())).enabled,false),true);
  await run(async send=>assert.equal((await send(view())).enabled,true));
  // One scan handles new, never-selected projects. Neither startup nor
  // resuming a paused project may pick up a failure from the past.
  fs.mkdirSync(path.join(home,'sessions'));
  function cap(row,at){
    db.prepare('UPDATE threads SET updated_at=? WHERE id=?').run(Math.floor(Date.now()/1000),row.id);
    const message='CC Switch local proxy failed while handling Codex endpoint /responses. Provider: Pirten 开发者计划; model: gpt-5.4; upstream_status: HTTP 400; cause: 本会话累计调用已达 95 次上限，请新开会话继续';
    fs.writeFileSync(path.join(home,'sessions','rollout-'+row.id+'.jsonl'),JSON.stringify({
      timestamp:at.toISOString(),type:'event_msg',payload:{type:'task_complete',turn_id:randomUUID(),error:{message}}
    })+'\n');
  }
  cap(a,new Date(Date.now()-5000));
  await run(async send=>{
    const idle=await send(view());
    assert.equal(idle.pending,0);
    assert.ok(!Object.hasOwn(idle,'running'));
    const stale=await send({op:'interrupt',id:randomUUID(),turn:randomUUID()});
    assert.equal(stale.event,'notice');
    assert.match(stale.message,/桌面端/);
    await send({op:'project',...a,enabled:false});
    const background=add('从未打开');
    cap(a,new Date());
    cap(background,new Date());
    // A final cap should be seen on the next scan without the old 2.5s hold.
    await new Promise(resolve=>setTimeout(resolve,440));
    assert.equal((await send(view())).pending,1);
    assert.equal((await send(view('从未打开'))).enabled,true);
    await send({op:'project',...background,enabled:false});
    await send({op:'project',...background,enabled:true});
    await new Promise(resolve=>setTimeout(resolve,550));
    assert.equal((await send(view())).pending,0);
    assert.equal((await send({op:'tree'})).items.length,3);
  });
  const b=add('同名项目');
  db.prepare('UPDATE threads SET name=?, title=? WHERE id=?').run('测试项目','测试项目',b.id);
  const globalState=new DatabaseSync(path.join(home,'.codex-global-state.sqlite'));
  try{
    globalState.exec("CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)");
    const navigate=id=>globalState.prepare("INSERT OR REPLACE INTO settings VALUES('desktop-last-route-v1',?)")
      .run(JSON.stringify({route:'/local/'+id}));
    await run(async send=>{
      navigate(a.id);
      const first=await send(view());
      assert.equal(first.byId,true);
      assert.equal(first.id,a.id);
      assert.equal((await send({op:'pin',id:a.id})).mode,'手动选择');
      navigate(b.id);
      const next=await send(view());
      assert.equal(next.mode,'自动跟随');
      assert.equal(next.id,b.id);
      navigate(a.id);
      assert.equal((await send({op:'project',...b,enabled:false})).event,'notice');
      navigate(b.id);
      assert.equal((await send(view())).enabled,true);
      assert.equal((await send({...view(),multiple:true})).id,undefined);
    });
  }finally{globalState.close();}
  const prefs=path.join(home,'Pirten','CodexCompanion','monitor.json');
  fs.writeFileSync(prefs,'invalid settings');
  await run(async send=>{
    const status=await send(view());
    assert.equal(status.globalEnabled,false);
    assert.match(status.problem,/设置/);
  });
  assert.equal(fs.readFileSync(prefs,'utf8'),'invalid settings');
  assert.equal(fs.existsSync(path.join(home,'Code')),false);
});
test('packaged companion can render, read the current desktop and exit without registering a startup service',
  {skip:!process.env.PIRTEN_UI_EXE},t=>{
    const folder=fs.mkdtempSync(path.join(os.tmpdir(),'pirten-ui-'));
    t.after(()=>fs.rmSync(folder,{recursive:true,force:true}));
    const file=path.join(folder,'preview.png');
    const r=spawnSync(process.env.PIRTEN_UI_EXE,['--self-test',file],{timeout:25000,windowsHide:true,encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    assert.ok(fs.statSync(file).size>1800);
    const data=JSON.parse(fs.readFileSync(file+'.json','utf8').replace(/^\uFEFF/,''));
    assert.equal(data.transport,true);
    assert.equal(data.fits,true);
    assert.ok(data.attempts>=1 && data.attempts<=3);
    if(data.matched)assert.equal(data.matchIssue,null);
    else assert.ok(data.matchIssue && !data.hasUsage && !data.hasRounds);
  });
