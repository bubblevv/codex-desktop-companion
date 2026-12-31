'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const goals=require('../../src/goals'), names=require('../../src/names');
const script=path.resolve(__dirname,'../../skills/resume-text-only/scripts/resume_text_only.py');
const samples=[
  '密码：测试凭证A19','登录口令是"my fake secret!"','password="two words!"',
  '{"apiKey": "demo\\\"token"}','DB_PASSWORD=unpublished','client_secret=nevercopy',
  'Authorization: Basic ZGVtbzpwYXNz','Bearer abc.xyz-test_34=', 'Cookie: sid=a1; auth=b2; other=c3',
  'Set-Cookie: sessionid=fakesecret; HttpOnly','{"Cookie":"x=value; y=private"}',
  'sk-proj-0123456789abcdef12345','ghp_0123456789abcdef123456789',
  '-----BEGIN OPENSSH PRIVATE KEY-----\nexample only\n-----END OPENSSH PRIVATE KEY-----',
  '-----BEGIN RSA PRIVATE KEY-----\ntruncated secret',
  'https://dev:pass@server.invalid:8000/repo', 'git@example.invalid:internal/client.git',
  'https://github.com/example/private.git', 'dev+lab@example.invalid','+86 138 0000 1234',
  '10.9.8.7','2001:db8::19', 'C:\\Users\\Demo Test\\project\\private.txt',
  '\\\\fileserver\\team\\private', '/home/user/project/secrets','/Users/Dev/secret',
  'data:image/png;base64,QUJDRA==','--password fake123','?access_token=fake123',
  'eyJhbGciOiJub25lIn0.eyJleHAiOjE3MDB9.abcdef0123456789'
];
const normal=['保留 #123，修复 src/goals.js 和 desktop/core.js','token 预算 12000，密码校验逻辑','v1.2.3','第 26 轮','codex resume '+randomUUID(),'https://example.org/docs','2026-12-31 11:59:00'];
const job={id:randomUUID(),turnId:randomUUID(),at:Date.now(),cwd:process.cwd()};
const row={thread_id:job.id,goal_id:randomUUID(),objective:'继续测试',status:'active',token_budget:8000,tokens_used:1234,updated_at_ms:job.at};

test('sensitive active and cap-blocked goals cannot reach native writes, log or fallback text', async()=>{
  for(const s of samples){
    const source={...row,objective:'检查 '+s};
    for(const status of ['active','blocked']){
      const p=goals.plan({...source,status},job);
      assert.ok(p.redacted && !p.row,s);
      assert.ok(!JSON.stringify(p).includes(s));
    }
    let calls=0;
    await assert.rejects(goals.bind(()=>{calls++;},randomUUID(),{row:source,budget:6766},false,()=>true),/敏感/);
    assert.equal(calls,0);
    assert.ok(!names.label({base:'测试 '+s,round:2}).includes(s));
  }
  for(const s of normal)assert.equal(goals.plan({...row,objective:s},job).budget,6766,s);
});

function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'companion-privacy-'));
  const cwd=path.join(home,'private-directory');
  for(const dir of ['sessions','archived_sessions','private-directory']) fs.mkdirSync(path.join(home,dir));
  const db=new DatabaseSync(path.join(home,'goals_1.sqlite'));
  t.after(()=>{db.close();fs.rmSync(home,{recursive:true,force:true,maxRetries:3});});
  db.exec('CREATE TABLE thread_goals(thread_id TEXT,goal_id TEXT,objective TEXT,status TEXT,token_budget INTEGER,tokens_used INTEGER,time_used_seconds INTEGER,updated_at_ms INTEGER)');
  function thread(id,strings,originator='codex_work_desktop',archived=false,folder=cwd){
    const out=path.join(home,archived?'archived_sessions':'sessions','rollout-test-'+id+'.jsonl');
    const events=[{type:'session_meta',payload:{id,cwd:folder,source:'vscode',originator}},
      ...strings.map(message=>({type:'event_msg',payload:{type:'user_message',message}}))];
    fs.writeFileSync(out,events.map(item=>JSON.stringify(item)).join('\n')+'\n');
    return out;
  }
  function run(...args){
    return spawnSync('python',['-I','-X','utf8',script,...args],{cwd,encoding:'utf8',windowsHide:true,timeout:12000,
      env:{...process.env,CODEX_HOME:home,CODEX_THREAD_ID:randomUUID()}});
  }
  return {home,cwd,db,thread,run};
}
test('redact before paging, goal output, excerpts, manual stdout and file exports',t=>{
  const {home,db,thread,run}=fixture(t),id=randomUUID();
  // Sensitive text can collapse to a single marker. Keep enough ordinary
  // text for two pages even when the entire last message is masked.
  thread(id,[...normal,...samples,'用于分页的普通正文。'.repeat(1200),
    '密码=never-visible '+ 'z'.repeat(10500)]);
  db.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?,?,?,?)').run(id,randomUUID(),'修复 密码=never-visible','active',4000,1500,1,100);
  const result=run(id),page2=run(id,'--page','2'),legacy=run('codex resume '+id,'--stdout');
  const file=path.join(home,'export.md'),saved=run('codex resume '+id,'--out',file);
  for(const r of [result,page2,legacy,saved])assert.equal(r.status,0,r.stderr);
  const data=JSON.parse(result.stdout);
  assert.ok(data.older_text && data.active_goals[0].redacted);
  assert.equal(data.active_goals[0].token_budget,2500);
  const strict=JSON.parse(page2.stdout).messages.map(m=>m.text);
  const both=[...strict, result.stdout,legacy.stdout,fs.readFileSync(file,'utf8')].join('\n');
  for(const s of [...samples,'never-visible','private-directory','words!','other=c3','example only','truncated secret','\\private.txt'])assert.ok(!both.includes(s),s);
  for(const s of normal)assert.ok(strict.includes(s),s);
  assert.equal(db.prepare('select objective from thread_goals').get().objective,'修复 密码=never-visible');
});

test('an archived predecessor ends the readable chain, never imports its goal or hides the latest request',t=>{
  const {home,db,thread,run}=fixture(t),a=randomUUID(),b=randomUUID();
  const original=thread(a,['archived private body'],'codex_work_desktop',true);
  db.prepare('INSERT INTO thread_goals VALUES(?,?,?,?,?,?,?,?)').run(a,randomUUID(),'archived goal','active',4000,1500,1,100);
  thread(b,['codex resume '+a,'继续当前工作'],'pirten_desktop');
  const result=run(b);
  assert.equal(result.status,0,result.stderr);
  const data=JSON.parse(result.stdout);
  assert.equal(data.history_boundary,'archived');
  assert.deepEqual(data.messages,[{role:'user',text:'继续当前工作'}]);
  assert.deepEqual(data.active_goals,[]);
  assert.notEqual(run(a).status,0);
  fs.renameSync(original,path.join(home,'archived_sessions','gone'));
  assert.notEqual(run(b).status,0);
});
