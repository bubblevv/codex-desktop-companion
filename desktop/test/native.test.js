'use strict';
// Only loopback; a completely separate profile, synthetic task and simulated desktop.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os'),http=require('node:http');
const {setTimeout:delay}=require('node:timers/promises');
const codex=require('../../src/codex'),goals=require('../../src/goals'),detect=require('../../src/detect');
const handoff=require('../../src/handoff'),desk=require('../core');
const bin=process.env.PIRTEN_TEST_CODEX;
for(const [kind,notice] of [
  ['80 rounds','当前会话已达 80 轮上限，请新开会话继续。上限按历史助手轮数计算，工具调用也可能增加轮数。本次请求不计分，已有记录仍按会话质量判定。'],
  ['95 calls','本会话累计调用已达 95 次上限，跨日不清零，重发也可能计次。请新开会话继续，已有合格记录不受影响。']
])
test('native desktop binary, terminal HTTP 400 at '+kind+' to one queued thread, verified goal and automatic next request',
  {skip:!bin,timeout:80000},async t=>{
    const root=fs.realpathSync(os.tmpdir()),base=fs.mkdtempSync(path.join(root,'pirten-desk-test-'));
    const home=path.join(base,'home'),cwd=path.join(base,'模拟工程'),storage=path.join(base,'handoffs');
    fs.mkdirSync(home);fs.mkdirSync(cwd);
    process.env.GIT_ALLOW_PROTOCOL='file';
    const requests=[],since=Date.now()-500,roots=new Set([detect.key(cwd)]);
    const objective='Prove the next automatic action in an isolated process';
    const server=http.createServer(async(req,res)=>{
      const body=[];for await(const chunk of req)body.push(chunk);
      if(req.url!=='/v1/responses')return res.writeHead(404).end();
      requests.push(Buffer.concat(body).toString());
      if(requests.length===1) {
        const message='CC Switch local proxy failed while handling Codex endpoint /responses. Provider: Pirten 开发者计划; model: gpt-5.4; upstream_status: HTTP 400; cause: '+notice;
        return res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({error:{message,type:'invalid_request_error',upstream_status:400,endpoint:'/responses',provider:'Pirten 开发者计划'}}));
      }
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      if(requests.length===3)return res.write(': waiting\n\n');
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
    const src=await codex.session(opts,async call=>{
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
    const failures=desk.failures(home,roots,since,Date.now(),new Map());
    if(!failures.length){
      const row=detect.readDb(home,db=>db.prepare("select source,originator,thread_source,sandbox_policy,approval_mode,rollout_path from threads where id=?").get(src));
      const events=fs.readFileSync(row.rollout_path,'utf8').trim().split('\n').map(x=>JSON.parse(x).payload).filter(p=>p.type==='task_complete');
      console.log({row,events:JSON.stringify(events).slice(0,900),calls:requests.length});
    }
    assert.equal(failures.length,1);
    const job=failures[0];
    assert.equal(job.id,src);
    await codex.session(opts,call=>call('thread/goal/set',{threadId:src,objective,origin:'automatic',status:'active',tokenBudget:5555}));
    let opened=0;
    const ctl=new AbortController();
    const result=await desk.deliver({home,cwd,bin,roots,storage,since,active:()=>true,signal:ctl.signal,
      open:async child=>{
        opened++;
        assert.equal(requests.length,1);
        assert.equal(goals.read(home,child).token_budget,5555);
        await codex.session(opts,async call=>{
          const {thread}=await call('thread/read',{threadId:child,includeTurns:false});
          assert.equal(thread.forkedFromId,null);
          assert.equal(thread.attachedToThreadId,null);
          const {data}=await call('thread/queue/list',{threadId:child});
          assert.equal(data.length,1);
          assert.equal(data[0].input[0].text,'codex resume '+src);
          const resumed=await call('thread/resume',{threadId:child});
          assert.equal(resumed.thread.name,'演示任务 · 第 2 轮');
          assert.equal(resumed.sandbox.type,'dangerFullAccess');
          for(let i=0;i<90 && requests.length<3;i++)await delay(100);
          assert.equal(requests.length,3);
          assert.ok(requests[1].includes('codex resume '+src));
          assert.ok(!requests[1].includes('mock desktop failure'),'no old turns in the new request');
          assert.ok(requests[2].includes(objective));
          assert.ok(requests[2].includes('partial desktop progress'));
          assert.equal((await call('thread/goal/get',{threadId:child})).goal.status,'active');
        });
      }},job);
    assert.equal(opened,1);
    assert.ok(result.delivered);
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
    assert.equal(requests.length,3);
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
      for(let i=0;i<80&&requests.length<4;i++)await delay(100);
      assert.ok(requests[3].includes('codex resume '+result.child));
      assert.ok(!requests[3].includes('partial desktop progress'));
    });
    const task=desk.taskTree(desk.list(home)).find(t=>t.id===src);
    assert.deepEqual(task.rounds.map(r=>r.id),[result.child,sibling]);
    const round3=JSON.parse(execFileSync('python',['-I','-X','utf8',script,sibling],
      {cwd,windowsHide:true,encoding:'utf8',env:{...process.env,CODEX_HOME:home,CODEX_THREAD_ID:randomUUID()}}));
    assert.equal(round3.messages[0].text,'mock desktop failure');
    assert.equal(round3.messages.filter(m=>m.text.startsWith('codex resume ')).length,0);
    assert.ok(round3.messages.some(m=>m.text==='partial desktop progress'));
  });
