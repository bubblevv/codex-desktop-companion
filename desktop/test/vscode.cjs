'use strict';
// Opt-in test of the actual VSIX, VS Code editor, Codex extension and app-server.
// Only the model is simulated. Never use an existing profile or navigate ChatGPT.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn,execFileSync}=require('node:child_process');
const {createInterface}=require('node:readline');
const {setTimeout:delay}=require('node:timers/promises');
const assert=require('node:assert/strict');
const {installed}=require('../editor');
const detect=require('../../src/detect'),desk=require('../core'),handoff=require('../../src/handoff');
const root=path.resolve(__dirname,'../..');
const version=require('../../package.json').version;

function target(){
  const code=fs.realpathSync(process.env.PIRTEN_TEST_CODE);
  const dir=path.dirname(code);
  const cli=[dir,...fs.readdirSync(dir).filter(n=>/^[a-f0-9]{10,}$/i.test(n)).map(n=>path.join(dir,n))]
    .map(d=>path.join(d,'resources/app/out/cli.js')).find(f=>fs.existsSync(f));
  assert.ok(cli,'VS Code CLI missing');
  const folder=path.join(os.homedir(),'.vscode/extensions');
  const extension=fs.readdirSync(folder).filter(n=>installed(n))
    .sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}))[0];
  assert.ok(extension,'install the official Codex extension before the opt-in integration test');
  const pkg=path.resolve(process.env.PIRTEN_TEST_PACKAGE||path.join(root,'dist','Pirten-Pro-'+version));
  return {code,cli,bin:installed(extension),official:path.join(folder,extension),extension,pkg};
}

async function check({base,home,cwd,requests,hold,startFailure,target,port,objective}){
  const {code,cli,official,pkg}=target;
  const profile=path.join(base,'profile'),extensions=path.join(base,'extensions');
  const prefs=path.join(base,'Pirten','CodexCompanion');
  for(const d of [path.join(profile,'User'),extensions,prefs])fs.mkdirSync(d,{recursive:true});
  fs.writeFileSync(path.join(home,'isolated-test'),'');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    !/^(?:CODEX_|VSCODE_|ELECTRON_|OPENAI_|PIRTEN_|ANTHROPIC_)/i.test(k)));
  const proxy='http://127.0.0.1:'+port;
  Object.assign(env,{CODEX_HOME:home,APPDATA:base,LOCALAPPDATA:base,GIT_ALLOW_PROTOCOL:'file',
    PIRTEN_GATEWAY_DISABLE:'1',HTTP_PROXY:proxy,HTTPS_PROXY:proxy,NO_PROXY:'127.0.0.1,localhost'});
  const config={cwd,env,windowsHide:true,timeout:25000,stdio:'pipe'};
  execFileSync('python',['-I','-X','utf8',path.join(pkg,'tools/install_skill.py')],config);
  fs.writeFileSync(path.join(profile,'User/settings.json'),JSON.stringify({
    'pirtenFullAccess.enabled':true,'workbench.startupEditor':'none','extensions.autoUpdate':false,
    'extensions.autoCheckUpdates':false,'telemetry.telemetryLevel':'off','update.mode':'none',
    'git.enabled':false,'window.restoreWindows':'none','workbench.welcomePage.walkthroughs.openOnInstall':false
  }));
  fs.writeFileSync(path.join(prefs,'monitor.json'),JSON.stringify({enabled:true,paused:[],gatewayEnabled:false}));
  const args=['--user-data-dir',profile,'--extensions-dir',extensions];
  const vsix=path.join(pkg,'Pirten-Pro-VSCode-'+version+'.vsix');
  execFileSync(code,[cli,...args,'--install-extension',vsix,'--force'],
    {...config,env:{...env,ELECTRON_RUN_AS_NODE:'1'}});
  assert.ok(fs.readdirSync(extensions).some(n=>n==='paul-local.codex-pirten-full-'+version));
  const marker=name=>fs.existsSync(path.join(home,name));
  const signal=name=>fs.writeFileSync(path.join(home,name),'');
  let host,service;
  const packets=[];
  const send=m=>service.stdin.write(JSON.stringify(m)+'\n');
  async function until(check,label,ms=20000){
    const end=Date.now()+ms;
    do{
      if(check())return;
      if(service.exitCode!==null||host?.exitCode!=null||marker('test-failed'))break;
      await delay(100);
    }while(Date.now()<end);
    const step=fs.readdirSync(home).filter(f=>f.startsWith('step-')).join(',');
    const state=packets.filter(p=>p.event==='status').at(-1);
    const inspection=desk.list(home,null,true).map(r=>{
      const events=fs.readFileSync(r.rollout_path,'utf8').trim().split('\n').map(line=>JSON.parse(line))
        .filter(m=>m.type==='event_msg').map(m=>m.payload.type).slice(-6);
      return [r.originator,...events,require('../../src/goals').read(home,r.id)?.status].join('/');
    });
    assert.fail('Missing '+label+' ('+step+', editor exit '+host?.exitCode+', linked '+state?.editorCount+
      ', events '+inspection.join(',')+
      ', readiness '+!!state?.problem+', requests '+requests.length+', '+packets.slice(-8).map(m=>m.phase||m.event).join(',')+')');
  }
  try{
    service=spawn(process.execPath,['--no-warnings',path.join(pkg,'desktop/service.js')],
      {...config,timeout:120000});
    createInterface({input:service.stdout}).on('line',line=>packets.push(JSON.parse(line)));
    service.stderr.resume();
    send({op:'view',visible:false,bin:'',editor:true});
    await until(()=>fs.existsSync(path.join(prefs,'vscode-link.json')),'service pipe');
    // The bundled link is installed normally. Load the official extension
    // as a read-only development path, separate from the install directory.
    host=spawn(code,[...args,'--extensionDevelopmentPath='+official,
      '--extensionTestsPath='+path.join(__dirname,'vscode-host.cjs'),'--skip-welcome','--skip-release-notes',
      '--disable-updates','--disable-workspace-trust','--disable-telemetry','--disable-gpu','--new-window',cwd],
      {...config,timeout:100000,stdio:'ignore'});
    const linked=()=>packets.some(p=>p.event==='status'&&p.globalEnabled&&!p.problem&&p.editorCount===1);
    await until(()=>marker('step-ready')&&linked(),'ready VS Code link',50000);
    const source=await startFailure();
    await until(()=>packets.some(p=>p.phase==='已送达'),'editor pickup',25000);
    const child=packets.find(p=>p.phase==='已送达').child;
    await until(()=>requests.length>=2,'one continuation');
    if(objective){
      const goals=require('../../src/goals');
      const original=goals.read(home,source),carried=goals.read(home,child);
      assert.equal(carried?.objective,objective);
      assert.equal(carried.token_budget,original.token_budget-original.tokens_used);
      assert.equal(carried.status,'active');
      await until(()=>requests.length===3,'goal follow-up');
      assert.ok(requests[2].includes(objective));
    }
    hold.resolve();
    assert.ok(requests[1].includes(detect.command(source)));
    assert.ok(!requests[1].includes('mock desktop failure'));
    assert.ok(detect.started(home,{id:source,cwd},child));
    fs.writeFileSync(path.join(home,'expected-child'),child);
    await until(()=>marker('step-tab'),'native editor tab');
    send({op:'tree'});
    await until(()=>packets.some(p=>p.event==='tree'),'task tree');
    const [task]=packets.find(p=>p.event==='tree').items;
    assert.equal(task.id,source);
    assert.deepEqual(task.rounds.map(x=>x.id),[child]);
    assert.ok(task.folder.startsWith('VS Code'));
    assert.equal(desk.list(home).length,0);
    const rows=desk.list(home,null,true);
    assert.equal(rows.length,2);
    const next=rows.find(r=>r.id===child);
    assert.equal(next.originator,detect.CLIENT);
    assert.equal(next.thread_source,detect.CLIENT);
    assert.equal(next.label,'演示任务 · 第 2 轮');
    send({op:'navigate',id:source});
    await until(()=>marker('step-source'),'navigate back to source');
    await until(()=>marker('step-latest'),'open the latest round in the same editor');
    await until(()=>marker('step-manual'),'task tree navigation in the editor');
    await until(()=>packets.filter(p=>p.event==='status').at(-1)?.editorCount===0,'link pause');
    signal('resume-link');
    await until(()=>marker('step-resumed')&&packets.filter(p=>p.event==='status').at(-1)?.editorCount===1,'link resumption');
    await delay(1000);
    assert.equal(requests.length,objective?3:2);
    assert.equal(requests.slice(1).filter(req=>req.includes(detect.command(source))).length,objective?2:1);
    assert.equal(packets.some(p=>['open','restore','navigate'].includes(p.event)),false);
    const records=handoff.history(path.join(base,'Code/User/globalStorage/paul-local.codex-pirten-full/handoffs'));
    assert.equal(records.length,1);
    assert.ok(records[0].editor&&records[0].delivered);
    assert.equal(records[0].child,child);
    signal('finish-test');
    await until(()=>marker('step-passed'),'test completion');
  }finally{
    hold.resolve();signal('finish-test');
    if(service)service.stdin.end();
    for(const proc of [host,service]){
      if(!proc||proc.exitCode!==null||proc.signalCode)continue;
      const done=new Promise(resolve=>proc.once('close',resolve));
      const timer=setTimeout(()=>proc.kill(),7000);
      await done;clearTimeout(timer);
    }
  }
}
module.exports={target,check};
