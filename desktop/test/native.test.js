'use strict';
// Only loopback. Each test has a separate profile, project and simulated model.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {execFileSync,spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os'),http=require('node:http');
const {setTimeout:delay}=require('node:timers/promises');
const codex=require('../../src/codex'),goals=require('../../src/goals'),detect=require('../../src/detect');
const handoff=require('../../src/handoff'),desk=require('../core');
const bin=process.env.PIRTEN_TEST_CODEX;
const roundLimit='当前会话已达 80 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。';
const callLimit='本会话累计调用已达 95 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。';
// Run the real monitor with a hidden strip. Testing deliver() alone would miss
// a navigation event emitted by service.js after the delivery callback.
// Separate test client, using only a temporary CODEX_HOME and local mock.
async function receiveInDesktop(opts,threadId,release){
  return codex.session(opts,async call=>{
    const {thread}=await call('thread/resume',{threadId,excludeTurns:true});
    assert.equal(thread.id,threadId);
    await release.promise;
    for(let i=0;i<100;i++){
      const {thread}=await call('thread/read',{threadId,includeTurns:false});
      if(thread.status.type!=='active')return;
      await delay(100);
    }
    assert.fail('desktop remained busy');
  });
}

async function serviceHandoff({base,home,requests,hold,startFailure,opts,expectedGoal}){
  const root=path.resolve(__dirname,'../..');
  fs.cpSync(path.join(root,'skills'),path.join(home,'skills'),{recursive:true});
  fs.copyFileSync(path.join(root,'rules/resume-text-only.md'),path.join(home,'AGENTS.md'));
  const prefs=path.join(base,'Pirten','CodexCompanion','monitor.json');
  fs.mkdirSync(path.dirname(prefs),{recursive:true});
  fs.writeFileSync(prefs,JSON.stringify({enabled:true,paused:[],gatewayEnabled:false,queueOnly:true}));
  const original=randomUUID(),g=new (require('node:sqlite').DatabaseSync)(path.join(home,'.codex-global-state.sqlite'));
  // The service can read the simulated route while the test switches pages.
  g.exec('PRAGMA busy_timeout=3000');
  g.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT)');
  const change=id=>g.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('desktop-last-route-v1',?)").run(JSON.stringify('/local/'+id));
  change(original);
  const proc=spawn(process.execPath,['--no-warnings',path.join(root,'desktop/service.js')],{
    windowsHide:true,timeout:55000,stdio:['pipe','pipe','ignore'],
    env:{...process.env,APPDATA:base,LOCALAPPDATA:base,CODEX_HOME:home,
      PIRTEN_DESKTOP_READONLY:'0',PIRTEN_GATEWAY_DISABLE:'1'}});
  const closed=new Promise(resolve=>proc.once('close',resolve));
  const packets=[],release=Promise.withResolvers();
  let desktop;
  createInterface({input:proc.stdout}).on('line',line=>packets.push(JSON.parse(line)));
  const view=()=>proc.stdin.write(JSON.stringify({op:'view',visible:false,windowId:'1',bin})+'\n');
  async function until(condition){
    for(let i=0;i<250;i++){
      if(condition())return;
      if(proc.exitCode!==null)break;
      await delay(100);
    }
    assert.fail('missing desktop event: '+packets.map(p=>p.event).join(','));
  }
  try{
    view();
    await until(()=>packets.some(p=>p.event==='status' && p.globalEnabled && !p.problem));
    const source=await startFailure();
    await until(()=>packets.some(p=>p.event==='open'));
    const child=packets.find(p=>p.event==='open').child;
    assert.equal(requests.length,1,'only the desktop should start a second request');
    const queue=await codex.session(opts,call=>call('thread/queue/list',{threadId:child}));
    assert.equal(queue.data.length,1);
    assert.equal(queue.data[0].input[0].text,detect.command(source));
    if(expectedGoal){
      const before=goals.read(home,source),after=goals.read(home,child);
      assert.equal(before.status,'blocked');
      assert.equal(after.status,'active');
      assert.equal(after.objective,expectedGoal);
      assert.equal(after.token_budget,before.token_budget-before.tokens_used);
    }
    change(child);
    desktop=receiveInDesktop(opts,child,release);
    desktop.catch(()=>{});
    await until(()=>packets.some(p=>p.event==='restore'));
    const back=packets.find(p=>p.event==='restore');
    assert.equal(back.id,original);assert.equal(back.child,child);
    assert.ok(detect.started(home,{id:source,cwd:opts.cwd},child));
    change(original);
    const expected=expectedGoal?3:2;
    await until(()=>requests.length>=expected);
    assert.ok(requests[1].includes(detect.command(source)));
    if(expectedGoal){
      assert.ok(requests[2].includes(expectedGoal));
      assert.ok(requests[2].includes('partial desktop progress'));
    }
    assert.deepEqual(packets.filter(p=>p.event==='progress').map(p=>p.phase),
      ['新建中','发送中',...(expectedGoal?[undefined]:[]),'发送中','接收中','已送达']);
    assert.deepEqual(packets.filter(p=>['open','restore'].includes(p.event)).map(p=>p.event),['open','restore']);
    // Leaving the companion must not cancel the desktop's in-flight request.
    proc.stdin.end();
    assert.equal(await closed,0);
    assert.equal(requests.length,expected);
  }finally{
    hold.resolve();release.resolve();proc.stdin.end();
    await closed;g.close();
    if(desktop)await desktop;
  }
}

for(const [kind,notice,withGoal,service,threadSource='user'] of [
  ['automatically created 130-round thread via service', 'GPT '+roundLimit.replace('80','130'),false,true,'agent_created_thread'],
  ['VS Code without ChatGPT', 'GPT '+callLimit.replace('95','100'),false,'editor'],
  ['VS Code with a goal', 'GPT '+roundLimit.replace('80','130'),true,'editor'],
  ['95 calls via service after upgrade',callLimit,false,true],
  ['GPT 100 calls via service', 'GPT '+callLimit.replace('95','100'),false,true],
  ['GPT 100 rounds with a goal', 'GPT '+roundLimit.replace('80','100'),true],
  ['GPT 130 rounds via service with a goal', 'GPT '+roundLimit.replace('80','130'),true,true],
  ['80 rounds without a goal',roundLimit,false],
  ['80 rounds with a goal',roundLimit,true],
  ['95 calls with a goal',callLimit,true]
])
test((service==='editor'?'editor picks up a single queued turn in ':'desktop receives once before responding at ')+kind,
  {skip:service==='editor'?!process.env.PIRTEN_TEST_CODE:!bin,timeout:service==='editor'?160000:80000},async t=>{
    const root=fs.realpathSync(os.tmpdir()),base=fs.mkdtempSync(path.join(root,'pirten-desk-test-'));
    const home=path.join(base,'home'),cwd=path.join(base,'模拟工程'),storage=path.join(base,'handoffs');
    fs.mkdirSync(home);fs.mkdirSync(cwd);
    process.env.GIT_ALLOW_PROTOCOL='file';
    const requests=[],since=Date.now()-500,roots=new Set([detect.key(cwd)]);
    const objective='Prove the next automatic action in an isolated process';
    const hold=Promise.withResolvers(), expected=withGoal?3:2;
    const allowFailure=Promise.withResolvers();
    const server=http.createServer(async(req,res)=>{
      const body=[];for await(const chunk of req)body.push(chunk);
      if(req.url!=='/v1/responses')return res.writeHead(404).end();
      requests.push(Buffer.concat(body).toString());
      if(requests.length===1) {
        if(service && withGoal)await allowFailure.promise;
        const message='CC Switch local proxy failed while handling Codex endpoint /responses. Provider: Pirten 开发者计划; model: gpt-5.4; upstream_status: HTTP 400; cause: '+notice;
        return res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({error:{message,type:'invalid_request_error',upstream_status:400,endpoint:'/responses',provider:'Pirten 开发者计划'}}));
      }
      if(requests.length===expected){
        await hold.promise;
        // End the goal's follow-up turn deterministically, without starting a loop.
        if(withGoal)return res.writeHead(400,{'Content-Type':'application/json'}).end(
          JSON.stringify({error:{message:'mock end of follow-up',type:'invalid_request_error'}}));
      }
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const events=[
        {type:'response.created',response:{id:'resp_2'}},
        {type:'response.output_item.done',item:{type:'message',role:'assistant',id:'msg_2',content:[{type:'output_text',text:'partial desktop progress'}]}},
        {type:'response.completed',response:{id:'resp_2',status:'completed',output:[],usage:{input_tokens:10,output_tokens:10,total_tokens:20}}}
      ];
      res.end(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''));
    });
    t.after(async()=>{
      allowFailure.resolve();server.closeAllConnections();server.close();
      assert.equal(path.dirname(fs.realpathSync(base)),root);
      assert.ok(path.basename(base).startsWith('pirten-desk-test-'));
      await fs.promises.rm(base,{recursive:true,maxRetries:10,retryDelay:300});
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    fs.writeFileSync(path.join(home,'config.toml'),[
      'model_provider="localmock"','model="gpt-5.4"','[model_providers.localmock]','name="localmock"',
      'base_url="http://127.0.0.1:'+server.address().port+'/v1"','wire_api="responses"',
      'requires_openai_auth=false','[analytics]','enabled=false',''].join('\n'));
    const editor=service==='editor';
    const vscode=editor?require('./vscode.cjs'):null;
    const target=editor?vscode.target():null;
    const opts={home,cwd,bin:editor?target.bin:bin,client:editor?'codex_vscode':'codex_work_desktop'};
    const startFailure=()=>codex.session(opts,async call=>{
      const {thread}=await call('thread/start',{cwd,model:'gpt-5.4',modelProvider:'localmock',historyMode:'paginated',threadSource,approvalPolicy:'never',permissions:':danger-full-access'});
      const threadId=thread.id;
      await call('thread/name/set',{threadId,name:'演示任务'});
      await call('turn/start',{threadId,input:[{type:'text',text:'mock desktop failure'}]});
      // Attach the goal to the active request. Setting it after task_complete
      // would start a new source turn, invalidating this cap by design.
      if(service && withGoal){
        try{
          await call('thread/goal/set',{threadId,objective,origin:'automatic',status:'active',tokenBudget:5555});
        }finally{allowFailure.resolve();}
      }
      for(let i=0;i<80;i++){
        if(desk.monitor(home,roots,since,Date.now(),new Map(),()=>true).length)break;
        await delay(100);
      }
      return threadId;
    });
    if(editor)return vscode.check({base,home,cwd,requests,hold,startFailure,target,port:server.address().port,
      objective:withGoal?objective:null});
    if(service)return serviceHandoff({base,home,requests,hold,startFailure,opts,expectedGoal:withGoal?objective:null});
    const src=await startFailure();
    const failures=desk.failures(home,roots,since,Date.now(),new Map());
    if(!failures.length){
      const row=detect.readDb(home,db=>db.prepare("select source,originator,thread_source,sandbox_policy,approval_mode,rollout_path from threads where id=?").get(src));
      const events=fs.readFileSync(row.rollout_path,'utf8').trim().split('\n').map(x=>JSON.parse(x).payload).filter(p=>p.type==='task_complete');
      console.log({row,events:JSON.stringify(events).slice(0,900),calls:requests.length});
    }
    assert.equal(failures.length,1);
    const job=failures[0];
    assert.equal(job.id,src);
    if(withGoal)await codex.session(opts,call=>call('thread/goal/set',{threadId:src,objective,origin:'automatic',status:'active',tokenBudget:5555}));
    const release=Promise.withResolvers(),actions=[],times=[];
    let desktop,result,page=src;
    try{
      result=await desk.deliver({home,cwd,bin,roots,storage,since,active:()=>true,
        readRoute:()=>page,
        report(state){times.push([state,Date.now()-job.at]);},
        open(child){
          assert.equal(requests.length,1);
          actions.push('open');
          page=child;
          desktop=receiveInDesktop(opts,child,release);
          desktop.catch(()=>{});
        },
        onDelivered(){actions.push('received');},
        restore(child,id){
          assert.equal(page,child);assert.equal(id,src);
          actions.push('return');page=id;
        }},job);
      console.log(kind,JSON.stringify(times));
      assert.deepEqual(actions,['open','received','return']);
      assert.ok(result.delivered);
      assert.equal(result.goalOK,true);
      for(let i=0;i<160 && requests.length<expected;i++)await delay(100);
      assert.equal(requests.length,expected);
      assert.ok(requests[1].includes('codex resume '+src));
      assert.ok(!requests[1].includes('mock desktop failure'),'no old turns in the new request');
      const entry=handoff.history(storage)[0];
      assert.equal(entry.delivered,true);
      assert.equal(entry.child,result.child);
      if(withGoal){
        assert.equal(goals.read(home,entry.child).token_budget,5555);
        assert.equal(goals.read(home,entry.child).status,'active');
        assert.ok(requests[2].includes(objective));
        assert.ok(requests[2].includes('partial desktop progress'));
      }else assert.equal(goals.read(home,entry.child),null);
    }finally{
      hold.resolve();release.resolve();
      if(desktop)await desktop;
    }
    await codex.session(opts,async call=>{
      const threadId=result.child;
      const {thread}=await call('thread/read',{threadId,includeTurns:false});
      assert.equal(thread.forkedFromId,null);
      assert.equal(thread.attachedToThreadId,null);
      assert.equal(thread.name,'演示任务 · 第 2 轮');
      assert.equal((await call('thread/queue/list',{threadId})).data.length,0);
    });
    assert.equal(handoff.history(storage)[0].child,result.child);
    const rows=desk.list(home),branch=rows.find(r=>r.id===result.child);
    assert.equal(branch.thread_source,'pirten_desktop');
    assert.equal(branch.attached_thread_parent_id,null);
    assert.equal(desk.latestRounds(rows).get(src).id,result.child);
    const script=path.resolve(__dirname,'../../skills/resume-text-only/scripts/resume_text_only.py');
    const recovered=JSON.parse(execFileSync('python',['-I','-X','utf8',script,result.child],
      {cwd,windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_HOME:home,CODEX_THREAD_ID:randomUUID()}}));
    assert.equal(recovered.messages[0].text,'mock desktop failure');
    assert.ok(recovered.messages.some(m=>m.role==='assistant' && m.text==='partial desktop progress'));
    assert.ok(!recovered.messages.some(m=>m.text==='codex resume '+src));
    assert.equal(detect.recent(home,roots,since,Date.now(),new Map()).length,0);
    // Reopen the restricted fallback independently. No message is sent.
    const restricted={...opts,client:desk.client,profile:desk.profile({sandbox_policy:'{"type":"workspace-write"}',approval_mode:'on-request'})};
    const readOnly=await codex.create(restricted,job,{base:'只读项目',round:1});
    const reopened=await codex.session(opts,call=>call('thread/resume',{threadId:readOnly}));
    assert.equal(reopened.sandbox.type,'readOnly');
    assert.equal(reopened.approvalPolicy,'on-request');
    assert.equal(requests.length,expected);
    // Every new session starts independently, with a link to its predecessor.
    const nextJob={...job,id:result.child};
    const nextOptions={...opts,client:desk.client,profile:desk.profile(job)};
    const sibling=await codex.create(nextOptions,nextJob,{base:'演示任务',round:2});
    assert.ok(goals.related(home,nextJob,sibling,false,desk.client));
    await codex.enqueue(nextOptions,result.child,sibling);
    await codex.session(opts,async call=>{
      const {thread}=await call('thread/read',{threadId:sibling,includeTurns:false});
      assert.equal(thread.forkedFromId,null);
      assert.equal(thread.attachedToThreadId,null);
      await call('thread/resume',{threadId:sibling,excludeTurns:true});
      for(let i=0;i<80&&!detect.started(home,nextJob,sibling);i++)await delay(100);
      for(let i=0;i<80&&requests.length<=expected;i++)await delay(100);
      assert.ok(requests[expected].includes('codex resume '+result.child));
      assert.ok(!requests[expected].includes('partial desktop progress'));
    });
    const task=desk.taskTree(desk.list(home)).find(t=>t.id===src);
    assert.deepEqual(task.rounds.map(r=>r.id),[result.child,sibling]);
    const round3=JSON.parse(execFileSync('python',['-I','-X','utf8',script,sibling],
      {cwd,windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_HOME:home,CODEX_THREAD_ID:randomUUID()}}));
    assert.equal(round3.messages[0].text,'mock desktop failure');
    assert.equal(round3.messages.filter(m=>m.text.startsWith('codex resume ')).length,0);
    assert.ok(round3.messages.some(m=>m.text==='partial desktop progress'));
  });
