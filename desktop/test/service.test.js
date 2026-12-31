'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const {spawn,spawnSync}=require('node:child_process');
const {createInterface}=require('node:readline');
const {randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const desk=require('../core');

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
  fs.cpSync(path.resolve(__dirname,'../../skills/resume-text-only'),path.join(home,'skills/resume-text-only'),{recursive:true});
  fs.copyFileSync(path.resolve(__dirname,'../../rules/resume-text-only.md'),path.join(home,'AGENTS.md'));
  const bin=path.join(home,'codex.exe');
  fs.writeFileSync(bin,'');
  const view=(title='测试项目',visible=true)=>({op:'view',title,visible,bin});
  async function run(test,readOnly=false){
    const proc=spawn(process.execPath,['--no-warnings',path.resolve(__dirname,'../service.js')],{
      windowsHide:true,env:{...process.env,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,CODEX_HOME:home,
        PIRTEN_DESKTOP_READONLY:readOnly?'1':'0'},timeout:12000});
    const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
    const closed=new Promise(resolve=>proc.on('close',resolve));
    try{
      await test(async op=>{
        proc.stdin.write(JSON.stringify(op)+'\n');
        const {value}=await lines.next();
        assert.ok(value,'expected status from service');
        assert.ok(!value.includes('不要导出正文'));
        return JSON.parse(value);
      });
    }finally{proc.stdin.end();assert.equal(await closed,0);}
  }
  await run(async send=>{
    const first=await send(view());
    assert.equal(first.id,a.id);
    assert.equal(first.mode,'自动跟随');
    assert.equal(first.calls,null);
    assert.equal(first.enabled,true);
    assert.equal(first.globalEnabled,true);
    assert.equal((await send({op:'project',...a,enabled:false})).enabled,false);
    add('新项目');
    assert.equal((await send(view('新项目'))).enabled,true);
    assert.equal((await send({op:'project',...a,enabled:true})).event,'notice');
    assert.equal((await send(view())).enabled,false);
    assert.equal((await send({op:'global',enabled:false})).globalEnabled,false);
  });
  await run(async send=>{
    assert.equal((await send(view('新项目',false))).globalEnabled,false);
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
    const message='CC Switch local proxy failed while handling Codex endpoint /responses. Provider: Pirten 开发者计划; model: gpt-5.4; upstream_status: HTTP 400; cause: 本会话累计调用已达 100 次上限，请新开会话继续';
    fs.writeFileSync(path.join(home,'sessions','rollout-'+row.id+'.jsonl'),JSON.stringify({
      timestamp:at.toISOString(),type:'event_msg',payload:{type:'task_complete',turn_id:randomUUID(),error:{message}}
    })+'\n');
  }
  cap(a,new Date(Date.now()-5000));
  await run(async send=>{
    assert.equal((await send(view())).pending,0);
    await send({op:'project',...a,enabled:false});
    const background=add('从未打开');
    cap(a,new Date());
    cap(background,new Date());
    await new Promise(resolve=>setTimeout(resolve,2100));
    assert.equal((await send(view())).pending,1);
    assert.equal((await send(view('从未打开'))).enabled,true);
    await send({op:'project',...background,enabled:false});
    await send({op:'project',...background,enabled:true});
    await new Promise(resolve=>setTimeout(resolve,2600));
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
  });
