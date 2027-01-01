'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),net=require('node:net'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {Editors,installed}=require('../editor');
const {wire,address,tag,isTag}=require('../../vscode/wire');
const {key}=require('../../src/detect');
const desk=require('../core');

async function until(fn){
  for(let i=0;i<150;i++){
    const v=fn();
    if(v)return v;
    await delay(20);
  }
  assert.fail('missing editor link event');
}
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'link-'));
  const root=path.join(dir,'工程'),home=path.join(dir,'home');
  const hub=new Editors(home,dir,()=>{},v=>v==='known'?'codex.exe':'');
  hub.start(e=>assert.fail(e.message));
  const peers=[];
  t.after(()=>{for(const s of peers)s.destroy();hub.stop();fs.rmSync(dir,{recursive:true,force:true});});
  async function peer(fields={},ack=true){
    await until(()=>fs.existsSync(hub.file));
    const {id}=JSON.parse(fs.readFileSync(hub.file,'utf8'));
    const socket=net.createConnection(address(id));peers.push(socket);
    const packets=[];
    const send=wire(socket,m=>{
      packets.push(m);
      if(m.op==='open' && ack)send({op:'ack',request:m.request,ok:true});
    });
    const view=extra=>{
      const data={op:'view',version:1,extension:'known',trusted:true,enabled:true,home,
        roots:[root],focused:false,...fields,...extra};
      send({...data,home:tag(id,key(data.home)),roots:data.roots.map(p=>hub.root(key(p)))});
    };
    view();
    await until(()=>packets.length||socket.destroyed);
    return {view,packets,socket};
  }
  return {hub,root,home,peer};
}

test('link selects only the current trusted project, or one unambiguous window',async t=>{
  const {hub,root,peer}=fixture(t);
  const a=await peer(),id=randomUUID(),child=randomUUID(),k=key(root);
  assert.equal(hub.count,1);
  const first=hub.resolve(k,id);
  assert.ok(first);
  assert.equal(hub.resolve(key(root+'-copy'),id),null);
  const b=await peer();
  assert.equal(hub.resolve(k,id),null);
  b.view({focused:true});
  await until(()=>hub.foreground);
  assert.notEqual(hub.resolve(k,id),first);
  a.view({active:id});
  await until(()=>hub.resolve(k,id)===first);
  await hub.open(first,k,child);
  assert.ok(isTag(a.packets.find(m=>m.op==='open').root));
  assert.ok(!JSON.stringify(a.packets).includes(JSON.stringify(k)));
  assert.deepEqual(a.packets.filter(m=>m.op==='open').map(m=>m.id),[child]);
  assert.equal(b.packets.some(m=>m.op==='open'),false);
  await assert.rejects(hub.open(first,k,'invalid'));
  a.view({trusted:false});
  await until(()=>hub.count===1);
  await assert.rejects(hub.open(first,k,child));
  b.socket.destroy();
  await until(()=>hub.count===0);
  assert.equal(hub.resolve(k,id),null);
});

test('ambiguous active tabs cannot be redirected to an unrelated focused window',async t=>{
  const {hub,root,peer}=fixture(t);
  const id=randomUUID(),k=key(root);
  const a=await peer({active:id}),b=await peer({active:id});
  await peer({focused:true,active:randomUUID()});
  assert.equal(hub.resolve(k,id),null);
  b.socket.destroy();
  await until(()=>hub.count===2);
  await hub.open(hub.resolve(k,id),k,id,true);
  assert.equal(a.packets.at(-1).manual,true);
});

test('disconnect rejects an outstanding open without replaying on the next connection',async t=>{
  const {hub,root,peer}=fixture(t),k=key(root),id=randomUUID();
  const a=await peer({},false);
  const first=hub.resolve(k,id);
  const result=assert.rejects(hub.open(first,k,id),/未确认/);
  await until(()=>a.packets.some(m=>m.op==='open'));
  a.socket.destroy();await result;
  const b=await peer();
  assert.notEqual(hub.resolve(k,id),first);
  assert.equal(b.packets.some(m=>m.op==='open'),false);
});

test('link ignores disabled, missing, untrusted, remote and different-home editors',async t=>{
  const {hub,home,peer}=fixture(t);
  for(const opts of [{enabled:false},{trusted:false},{extension:'missing'},{roots:[]},
    {roots:['\\\\server\\share']},{home:home+'2'}]){
    const p=await peer(opts);
    assert.equal(hub.count,0);
    p.socket.destroy();
  }
  for(const value of [null,'',{},'..','other.chatgpt-1.2.3','openai.chatgpt-1.2.3/../x'])
    assert.equal(installed(value),'');
});
test('same-name tasks in separate applications cannot share a task chain',()=>{
  const a={cwd:process.cwd(),id:randomUUID(),label:'部署',originator:'codex_work_desktop'};
  const b={...a,id:randomUUID(),previous:a.id,originator:'pirten_handoff'};
  const c={...b,id:randomUUID(),previous:b.id};
  const tree=desk.taskTree([c,b,a]);
  assert.equal(tree.length,2);
  assert.deepEqual(tree.find(t=>t.id===a.id).rounds,[]);
  assert.equal(desk.latestRounds([a,b,c]).get(b.id).id,c.id);
});
