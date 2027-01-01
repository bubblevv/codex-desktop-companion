'use strict';
// Only loopback; a completely separate profile, synthetic task and simulated desktop.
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
async function hiddenHandoff({base,home,requests,hold,startFailure,adjust,queueOnly,objective,opts}){
  const root=path.resolve(__dirname,'../..');
  fs.cpSync(path.join(root,'skills'),path.join(home,'skills'),{recursive:true});
  fs.copyFileSync(path.join(root,'rules/resume-text-only.md'),path.join(home,'AGENTS.md'));
  const proc=spawn(process.execPath,['--no-warnings',path.join(root,'desktop/service.js')],{
    windowsHide:true,timeout:55000,stdio:['pipe','pipe','ignore'],
    env:{...process.env,APPDATA:base,LOCALAPPDATA:base,CODEX_HOME:home,
      PIRTEN_DESKTOP_READONLY:'0',PIRTEN_GATEWAY_DISABLE:'1'}});
  const closed=new Promise(resolve=>proc.once('close',resolve));
  const events=[],acks=[],trees=[];
  let status,echoed=false;
  createInterface({input:proc.stdout}).on('line',line=>{
    if(/调整甲|调整乙|wrong task|stale change/.test(line))echoed=true;
    const packet=JSON.parse(line);
    if(packet.event==='tree')trees.push(packet.items);
    else if(packet.event==='steered')acks.push(packet);
    else events.push(packet.event);
    if(packet.event==='status')status=packet;
  });
  async function until(condition){
    for(let i=0;i<80 && proc.exitCode===null;i++){
      proc.stdin.write(JSON.stringify({op:'view',visible:false,bin})+'\n');
      await delay(200);
      if(await condition())return;
    }
    assert.fail('missing hidden status, events: '+events.join(','));
  }
  try{
    await until(()=>status?.globalEnabled && !status.problem);
    if(queueOnly){
      proc.stdin.write(JSON.stringify({op:'queueOnly',enabled:true})+'\n');
      await until(()=>status.queueOnly);
    }
    const source=await startFailure();
    if(queueOnly){
      if(objective)await codex.session(opts,call=>call('thread/goal/set',{
        threadId:source,objective,origin:'automatic',status:'active',tokenBudget:5555}));
      await until(()=>status.last?.child && status.pending===0);
      const child=status.last.child;
      assert.match(status.last.message,/排队/);
      assert.deepEqual(status.running,[]);
      proc.stdin.write(JSON.stringify({op:'tree'})+'\n');
      await until(()=>trees.length);
      const waiting=trees[0].find(r=>r.id===source)?.rounds[0];
      assert.equal(waiting?.id,child);
      assert.equal(waiting.waiting,true);
      if(objective)assert.equal(goals.read(home,child).token_budget,5555);
      assert.equal(requests.length,1,'no model call before the desktop opens the thread');
      await codex.session(opts,async call=>{
        const {data}=await call('thread/queue/list',{threadId:child});
        assert.equal(data.length,1);
        assert.equal(data[0].input[0].text,detect.command(source));
        hold.resolve();
        await call('thread/resume',{threadId:child,excludeTurns:true});
        await until(()=>requests.length===(objective?3:2));
        await until(async ()=>(await call('thread/read',{threadId:child,includeTurns:false})).thread.status.type!=='active');
        assert.ok(detect.started(home,{id:source,cwd:opts.cwd},child));
        assert.ok(requests[1].includes(detect.command(source)));
        assert.equal((await call('thread/queue/list',{threadId:child})).data.length,0);
      });
      if(objective)assert.ok(requests[2].includes(objective));
      assert.equal(requests.length,objective?3:2);
      proc.stdin.write(JSON.stringify({op:'tree'})+'\n');
      await until(()=>trees.length===2);
      const pickedUp=trees[1].find(r=>r.id===source)?.rounds[0];
      assert.equal(pickedUp?.id,child);
      assert.ok(!pickedUp.waiting);
      return;
    }
    await until(()=>status.running?.length===1 && requests.length>=2);
    assert.ok(requests[1].includes(detect.command(source)));
    const {id:child,turn}=status.running[0];
    if(adjust){
      proc.stdin.write(JSON.stringify({op:'queueOnly',enabled:true})+'\n');
      await until(()=>status.queueOnly);
      assert.equal(status.running[0]?.turn,turn,'changing the preference must not stop a live task');
      const send=async changes=>{
        const packet={op:'steer',id:child,turn,request:randomUUID(),...changes};
        const before=acks.length;
        proc.stdin.write(JSON.stringify(packet)+'\n');
        await until(()=>acks.length>before);
        const ack=acks[before];
        assert.equal(ack.request,packet.request);
        assert.equal(ack.id,packet.id);
        assert.equal(ack.turn,packet.turn);
        assert.ok(!packet.text?.trim() || !JSON.stringify(ack).includes(packet.text));
        return ack;
      };
      assert.equal((await send({turn:randomUUID(),text:'stale change'})).ok,false);
      assert.equal((await send({id:randomUUID(),text:'wrong task'})).ok,false);
      assert.equal((await send({text:'  '})).ok,false);
      assert.equal((await send({text:'x'.repeat(12001)})).ok,false);
      assert.equal((await send({text:'a\u0000b'})).ok,false);
      assert.equal((await send({text:'\ud800'})).ok,false);
      const sensitive=await send({text:['pass','word'].join('')+'='+randomUUID()});
      assert.equal(sensitive.ok,false);
      assert.match(sensitive.message,/敏感/);
      const first={request:randomUUID(),text:'调整甲：先看界面'};
      assert.equal((await send(first)).ok,true);
      assert.equal((await send(first)).ok,false);
      assert.equal((await send({text:'调整乙：保留草稿\n再验证'})).ok,true);
      assert.equal(status.running[0]?.turn,turn);
      assert.equal(requests.length,2);
    }
    hold.resolve();
    await until(()=>status.pending===0);
    assert.equal(status.last.child,child);
    assert.match(status.last.message,/后台已确认送达/);
    assert.equal(requests.length,adjust?3:2);
    if(adjust){
      const body=requests[2];
      assert.equal(body.split('调整甲').length,2);
      assert.equal(body.split('调整乙').length,2);
      assert.ok(body.indexOf('调整甲')<body.indexOf('调整乙'));
      assert.ok(!body.includes('stale change') && !body.includes('wrong task'));
      const request=randomUUID(),before=acks.length;
      proc.stdin.write(JSON.stringify({op:'steer',id:child,turn,request,text:'stale change'})+'\n');
      await until(()=>acks.length>before);
      assert.equal(acks[before].request,request);
      assert.equal(acks[before].ok,false);
      assert.match(acks[before].message,/已结束/);
      assert.equal(echoed,false);
      const history=path.join(base,'Code','User','globalStorage','paul-local.codex-pirten-full','handoffs');
      const prefs=path.join(base,'Pirten','CodexCompanion','monitor.json');
      for(const file of [path.join(history,source+'.jsonl'),prefs])
        assert.ok(!/调整甲|调整乙|wrong task|stale change/.test(fs.readFileSync(file,'utf8')));
      const reopened=await codex.session(opts,call=>call('thread/resume',{threadId:child,excludeTurns:true}));
      assert.equal(reopened.thread.status.type,'idle');
      assert.equal(requests.length,3);
    }
  }finally{
    hold.resolve();
    proc.stdin.end();
    assert.equal(await closed,0);
    assert.deepEqual(events.filter(e=>!['status','progress','notice'].includes(e)),[]);
  }
}

for(const [kind,notice,{withGoal=true,stop=false,hidden=false,adjust=false,queueOnly=false}={}] of [
  ['95 calls while another app is active',callLimit,{withGoal:false,hidden:true}],
  ['two live adjustments',callLimit,{withGoal:false,hidden:true,adjust:true}],
  ['manual desktop pickup',callLimit,{withGoal:false,hidden:true,queueOnly:true}],
  ['manual desktop pickup with a goal',roundLimit,{hidden:true,queueOnly:true}],
  ['80 rounds without a goal',roundLimit,{withGoal:false}],
  ['95 calls with a manual stop',callLimit,{withGoal:false,stop:true}],
  ['80 rounds',roundLimit],
  ['95 calls',callLimit]
])
test('native background delivery at '+kind+' never navigates or closes a running turn',
  {skip:!bin,timeout:80000},async t=>{
    const root=fs.realpathSync(os.tmpdir()),base=fs.mkdtempSync(path.join(root,'pirten-desk-test-'));
    const home=path.join(base,'home'),cwd=path.join(base,'模拟工程'),storage=path.join(base,'handoffs');
    fs.mkdirSync(home);fs.mkdirSync(cwd);
    process.env.GIT_ALLOW_PROTOCOL='file';
    const requests=[],since=Date.now()-500,roots=new Set([detect.key(cwd)]);
    const objective='Prove the next automatic action in an isolated process';
    const hold=Promise.withResolvers(), expected=withGoal?3:2;
    const server=http.createServer(async(req,res)=>{
      const body=[];for await(const chunk of req)body.push(chunk);
      if(req.url!=='/v1/responses')return res.writeHead(404).end();
      requests.push(Buffer.concat(body).toString());
      if(requests.length===1) {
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
      server.closeAllConnections();server.close();
      assert.equal(path.dirname(fs.realpathSync(base)),root);
      assert.ok(path.basename(base).startsWith('pirten-desk-test-'));
      await fs.promises.rm(base,{recursive:true,maxRetries:10,retryDelay:300});
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    fs.writeFileSync(path.join(home,'config.toml'),[
      'model_provider="localmock"','model="gpt-5.4"','[model_providers.localmock]','name="localmock"',
      'base_url="http://127.0.0.1:'+server.address().port+'/v1"','wire_api="responses"',
      'requires_openai_auth=false','[analytics]','enabled=false',''].join('\n'));
    const opts={home,cwd,bin,client:'codex_work_desktop'};
    const startFailure=()=>codex.session(opts,async call=>{
      const {thread}=await call('thread/start',{cwd,model:'gpt-5.4',modelProvider:'localmock',historyMode:'paginated',threadSource:'user',approvalPolicy:'never',permissions:':danger-full-access'});
      const threadId=thread.id;
      await call('thread/name/set',{threadId,name:'演示任务'});
      await call('turn/start',{threadId,input:[{type:'text',text:'mock desktop failure'}]});
      for(let i=0;i<80;i++){
        if(desk.failures(home,roots,since,Date.now(),new Map()).length)break;
        await delay(100);
      }
      return threadId;
    });
    if(hidden)return hiddenHandoff({base,home,requests,hold,startFailure,adjust,queueOnly,opts,
      objective:withGoal?objective:null});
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
    let opened=0,finished=false,interrupt,turnId,owner;
    const updates=[];
    const ctl=new AbortController();
    const run=desk.deliver({home,cwd,bin,roots,storage,since,active:()=>true,signal:ctl.signal,
      onStart(child,cancel){owner=child;interrupt=cancel;},
      onTurn(id){turnId=id;},
      onAssistant(message){updates.push(message);},
      open:()=>{opened++;throw Error('unexpected navigation');}},job).finally(()=>{finished=true;});
    run.catch(()=>{}); // The assertions below await the original rejection.
    try{
      for(let i=0;i<250 && requests.length<expected && !finished;i++)await delay(100);
      assert.equal(opened,0);
      if(finished)await run;
      assert.equal(requests.length,expected);
      await delay(2600);
      assert.equal(finished,false,'the background owner must stay alive while the server is busy');
      const entry=handoff.history(storage)[0];
      assert.equal(entry.delivered,true,'receipt was recorded before the response finished');
      assert.equal(entry.child,owner);
      assert.ok(detect.idOK(turnId),'the user can stop the current background turn');
      await assert.rejects(interrupt(randomUUID()),/轮次已变化/);
      if(stop)await interrupt(turnId);
      assert.ok(requests[1].includes('codex resume '+src));
      assert.ok(!requests[1].includes('mock desktop failure'),'no old turns in the new request');
      if(withGoal){
        assert.equal(goals.read(home,entry.child).token_budget,5555);
        assert.equal(goals.read(home,entry.child).status,'active');
        assert.ok(requests[2].includes(objective));
        assert.ok(requests[2].includes('partial desktop progress'));
      }else assert.equal(goals.read(home,entry.child),null);
    }catch(error){
      ctl.abort();
      await run.catch(()=>{});
      throw error;
    }finally{hold.resolve();}
    const result=await run;
    assert.equal(opened,0);
    assert.ok(result.delivered);
    assert.equal(result.goalOK,true);
    assert.equal(!!result.failed,withGoal,'a failed follow-up must not be confused with a missed delivery');
    assert.equal(!!handoff.history(storage)[0].interrupted,stop);
    assert.equal(requests.length,expected);
    if(stop)return;
    assert.deepEqual(updates,['partial desktop progress']);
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
