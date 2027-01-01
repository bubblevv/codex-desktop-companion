'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {spawn,spawnSync}=require('node:child_process');
const {createInterface}=require('node:readline');
const {DatabaseSync}=require('node:sqlite');

function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'companion-privacy-'));
  const cwd=path.join(home,'password=folder-fixture-secret');
  fs.mkdirSync(cwd);
  const db=new DatabaseSync(path.join(home,'state_5.sqlite'));
  t.after(()=>{db.close();fs.rmSync(home,{recursive:true,force:true,maxRetries:3});});
  db.exec('CREATE TABLE threads(id TEXT,source TEXT,originator TEXT,thread_source TEXT,archived INTEGER,cwd TEXT,rollout_path TEXT,agent_path TEXT,attached_thread_parent_id TEXT,updated_at INTEGER,name TEXT,title TEXT,first_user_message TEXT,created_at INTEGER)');
  const id=randomUUID(),label='x'.repeat(80)+' password="display fixture secret"';
  db.prepare("INSERT INTO threads VALUES(?,'vscode','codex_work_desktop','user',0,?,?,null,null,1,?,?,?,1)")
    .run(id,cwd,path.join(home,'sessions','rollout-'+id+'.jsonl'),label,label,'fixture body');
  const skill=path.join(home,'skills','resume-text-only');
  fs.cpSync(path.resolve(__dirname,'../../skills/resume-text-only'),skill,{recursive:true});
  fs.copyFileSync(path.resolve(__dirname,'../../rules/resume-text-only.md'),path.join(home,'AGENTS.md'));
  const bin=path.join(home,'codex.exe');
  fs.writeFileSync(bin,'');
  async function run(callback,readOnly=true){
    const proc=spawn(process.execPath,['--no-warnings',path.resolve(__dirname,'../service.js')],{
      windowsHide:true,timeout:12000,env:{...process.env,USERPROFILE:home,LOCALAPPDATA:home,APPDATA:home,
        CODEX_HOME:home,PIRTEN_DESKTOP_READONLY:readOnly?'1':'0'}});
    const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]();
    const closed=new Promise(resolve=>proc.on('close',resolve));
    try{
      await callback(async (packet,event)=>{
        proc.stdin.write(JSON.stringify(packet)+'\n');
        for(;;){
          const {value}=await lines.next();
          assert.ok(value,'expected service response');
          const result=JSON.parse(value);
          if(!event || result.event===event)return result;
        }
      });
    }finally{proc.stdin.end();assert.equal(await closed,0);}
  }
  return {home,cwd,id,label,skill,bin,run};
}

test('desktop display masks before clipping while project controls keep exact identity',async t=>{
  const f=fixture(t);
  const records=path.join(f.home,'Code','User','globalStorage','paul-local.codex-pirten-full','handoffs');
  fs.mkdirSync(records,{recursive:true});
  fs.writeFileSync(path.join(records,f.id+'.jsonl'),JSON.stringify({time:Date.now(),source:f.id,
    desktop:true,cwd:f.cwd,state:'password="history fixture secret"'})+'\n');
  await f.run(async send=>{
    const status=await send({op:'view',title:f.label,visible:true,bin:f.bin},'status');
    assert.equal(status.id,f.id);
    assert.equal(status.cwd,f.cwd);
    assert.ok(!status.label.includes('display'));
    assert.ok(!status.folder.includes('folder-fixture'));
    assert.ok(!JSON.stringify(status.choices).includes('folder-fixture'));
    assert.ok(!JSON.stringify(status.last).includes('history fixture'));
    for(const output of [await send({op:'tree'}),await send({op:'history'})]){
      const text=JSON.stringify(output);
      for(const secret of ['display fixture','folder-fixture','history fixture','fixture body'])
        assert.ok(!text.includes(secret));
    }
  });
});

test('monitoring refuses missing or stale installed privacy dependencies',async t=>{
  const f=fixture(t);
  const view={op:'view',title:f.label,visible:true,bin:f.bin};
  await f.run(async send=>assert.equal((await send(view,'status')).enabled,true),false);
  for(const name of ['privacy.py','privacy_rules.json','resume_legacy.py']){
    const installed=path.join(f.skill,'scripts',name),original=fs.readFileSync(installed);
    for(const mode of ['missing','stale']){
      if(mode==='missing')fs.unlinkSync(installed);
      else fs.writeFileSync(installed,'stale dependency fixture');
      try{
        await f.run(async send=>{
          const status=await send(view,'status');
          assert.equal(status.enabled,false,name+' '+mode);
          assert.match(status.problem,/更新续接组件/);
        },false);
      }finally{fs.writeFileSync(installed,original);}
    }
  }
});

function compileForm(t,name){
    const folder=fs.mkdtempSync(path.join(os.tmpdir(),'companion-native-'));
    t.after(()=>fs.rmSync(folder,{recursive:true,force:true,maxRetries:3}));
    const fx=path.join(process.env.WINDIR,'Microsoft.NET','Framework64','v4.0.30319');
    const refs=['System.dll','System.Core.dll','System.Web.Extensions.dll','System.Drawing.dll','Microsoft.CSharp.dll',
      'System.Windows.Forms.dll','WPF/WindowsBase.dll','WPF/UIAutomationClient.dll','WPF/UIAutomationTypes.dll'];
    const executable=path.join(folder,'Ui'+name+'.exe');
    const ui=path.resolve(__dirname,'../ui');
    const compiled=spawnSync(path.join(fx,'csc.exe'),['/nologo','/target:winexe','/platform:x64','/optimize+',
      '/codepage:65001','/warn:4','/warnaserror+','/nowarn:0649','/main:Pirten.Strip','/out:'+executable,
      ...refs.map(r=>'/r:'+path.join(fx,r)),path.join(__dirname,name+'.cs'),
      ...fs.readdirSync(ui).filter(name=>name.endsWith('.cs')).map(name=>path.join(ui,name))],
      {windowsHide:true,encoding:'utf8',timeout:20000});
    assert.equal(compiled.status,0,compiled.stdout+compiled.stderr);
    fs.mkdirSync(path.join(folder,'desktop'));
    return {folder,executable};
}

test('native menu masks the project name and controls redaction even with automatic resume paused',
  {skip:process.platform!=='win32'},t=>{
    const {folder,executable}=compileForm(t,'Privacy');
    fs.writeFileSync(path.join(folder,'desktop','service.js'),
      "const fs=require('node:fs'),path=require('node:path');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(['project','gateway'].includes(m.op))fs.writeFileSync(path.join(__dirname,m.op+'.json'),JSON.stringify(m));});");
    const result=spawnSync(executable,[],{windowsHide:true,encoding:'utf8',timeout:12000,
      env:{...process.env,PATH:path.dirname(process.execPath)+path.delimiter+process.env.PATH}});
    assert.equal(result.status,0,result.stderr||'native privacy check failed with code '+result.status);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder,'desktop','gateway.json'),'utf8')),
      {op:'gateway',enabled:false});
  });

test('native steering window matches acknowledgements, protects drafts and never retargets a new turn',
  {skip:process.platform!=='win32'},t=>{
    const {folder,executable}=compileForm(t,'Steer');
    fs.writeFileSync(path.join(folder,'desktop','service.js'),`
      let sent=0;
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {op,id,turn,request,text}=JSON.parse(line);
        if(op!=='steer')return;
        const ok=text===['第一条\\r\\n保留草稿','第二条'][sent++];
        console.log(JSON.stringify({event:'steered',id,turn,request,ok,message:'未发送，请修改'}));
      });`);
    const result=spawnSync(executable,[],{windowsHide:true,encoding:'utf8',timeout:15000,
      env:{...process.env,PATH:path.dirname(process.execPath)+path.delimiter+process.env.PATH}});
    assert.equal(result.status,0,result.stderr||'native steering check failed at step '+result.status);
  });
