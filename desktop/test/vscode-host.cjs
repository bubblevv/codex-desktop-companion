'use strict';
// Runs only inside VS Code's temporary extension test host.
const vscode=require('vscode'),fs=require('node:fs'),path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const assert=require('node:assert/strict');
async function run(){
  const home=process.env.CODEX_HOME,file=n=>path.join(home,n);
  assert.ok(fs.existsSync(file('isolated-test')));
  const signal=n=>fs.writeFileSync(file(n),'');
  async function until(fn){
    for(let i=0;i<500;i++){
      if(fn())return;
      if(fs.existsSync(file('finish-test')))break;
      await delay(100);
    }
    assert.fail('editor event timed out');
  }
  try{
    signal('step-loaded');
    const link=vscode.extensions.getExtension('paul-local.codex-pirten-full');
    const codex=vscode.extensions.getExtension('openai.chatgpt');
    if(!link)signal('step-no-link');
    if(!codex)signal('step-no-app');
    if(!vscode.workspace.isTrusted)signal('step-untrusted');
    assert.ok(link && codex && vscode.workspace.isTrusted);
    assert.equal(link.packageJSON.version,require('../../package.json').version);
    assert.equal(link.packageJSON.displayName,'Pirten 专业版 · VS Code 联动');
    assert.ok(fs.existsSync(path.join(link.extensionPath,link.packageJSON.icon)));
    signal('step-found');
    await codex.activate();
    signal('step-app');
    await link.activate();
    signal('step-link');
    const commands=await vscode.commands.getCommands(true);
    for(const op of ['status','toggle','openLast'])assert.ok(commands.includes('pirtenFullAccess.'+op));
    const enabled=()=>vscode.workspace.getConfiguration('pirtenFullAccess').get('enabled')===true;
    assert.ok(enabled());
    signal('step-enabled');
    const draft=await vscode.workspace.openTextDocument({content:'Unsent work',language:'plaintext'});
    await vscode.window.showTextDocument(draft,{preview:false});
    const tabs=()=>vscode.window.tabGroups.all.flatMap(g=>g.tabs)
      .map(t=>t.input?.uri?.toString()).filter(u=>u?.startsWith('openai-codex://route/local/'));
    signal('step-ready');
    await until(()=>fs.existsSync(file('expected-child')));
    const child=fs.readFileSync(file('expected-child'),'utf8');
    await until(()=>tabs().includes('openai-codex://route/local/'+child));
    assert.equal(draft.getText(),'Unsent work');
    assert.ok(!draft.isClosed);
    signal('step-tab');
    await until(()=>new Set(tabs()).size===2);
    const current=()=>vscode.window.tabGroups.activeTabGroup.activeTab?.input?.uri?.toString();
    const next='openai-codex://route/local/'+child;
    await until(()=>current()!==next && tabs().includes(current()));
    signal('step-source');
    await vscode.commands.executeCommand('pirtenFullAccess.openLast');
    await until(()=>current()===next);
    assert.equal(tabs().length,2);
    assert.equal(draft.getText(),'Unsent work');
    signal('step-latest');
    await vscode.commands.executeCommand('pirtenFullAccess.toggle');
    await until(()=>!enabled());
    signal('step-manual');
    await until(()=>fs.existsSync(file('resume-link')));
    await vscode.commands.executeCommand('pirtenFullAccess.toggle');
    await until(enabled);
    signal('step-resumed');
    await until(()=>fs.existsSync(file('finish-test')));
    signal('step-passed');
  }catch(e){
    signal('test-failed');
    throw e;
  }
}
module.exports={run};
