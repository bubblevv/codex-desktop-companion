'use strict';
const vscode=require('vscode'),fs=require('node:fs'),net=require('node:net'),path=require('node:path'),os=require('node:os');
const {wire,address,valid,tag}=require('./wire');
const section='pirtenFullAccess';
const key=s=>path.resolve(s).toLowerCase();
const config=()=>vscode.workspace.getConfiguration(section);
const enabled=()=>config().get('enabled',false)===true;
const trusted=()=>vscode.workspace.isTrusted && !vscode.env.remoteName && process.platform==='win32';
function roots(){
  return (vscode.workspace.workspaceFolders||[]).filter(f=>f.uri.scheme==='file' && /^[a-z]:[\\/]/i.test(f.uri.fsPath)).map(f=>key(f.uri.fsPath));
}
function active(){
  const tab=vscode.window.tabGroups?.activeTabGroup?.activeTab;
  const uri=tab?.input?.uri;
  if(uri?.scheme!=='openai-codex'||uri.authority!=='route')return null;
  const id=/^\/local\/([^/]+)$/.exec(uri.path)?.[1];
  return valid(id)?id:null;
}
function activate(context){
  const dir=path.join(process.env.LOCALAPPDATA||os.homedir(),'Pirten','CodexCompanion');
  const status=vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right,40);
  const codex=()=>vscode.extensions.getExtension('openai.chatgpt');
  let socket,send,linkId,disposed=false,last={},opening;
  const linkedRoots=()=>roots().map(r=>tag(linkId,r));
  function show(){
    const text=!enabled()?'联动已暂停':!trusted()||!roots().length?'等待可信项目':
      last.sameHome===false?'Codex 目录不一致':!codex()?'缺少 Codex 扩展':
      last.available===false?'未找到本机 Codex 组件':!last.linked?'等待 Pirten 专业版':
      last.problem?'请检查 Pirten 专业版':!last.enabled?'续接已暂停':last.paused?'项目已暂停':
      last.partial?'部分项目已暂停':'已联动';
    status.text='$(link) '+text;
    status.tooltip='Pirten 专业版 · '+text+'。在托盘菜单管理全局和项目续接。';
    status.command=section+'.status';
    status.show();
  }
  function view(){
    const ext=codex();
    const ok=trusted() && enabled() && !!ext;
    send?.({op:'view',version:1,home:tag(linkId,key(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'))),
      extension:ext?path.basename(ext.extensionPath):'',trusted:trusted(),enabled:enabled(),
      roots:ok?linkedRoots():[],focused:vscode.window.state.focused,active:ok?active():null});
  }
  async function open(id,root,manual,s){
    // A tab can be visible before openWith has settled. Serialize quick
    // follow-up clicks with the first open, but do not replay after reconnect.
    const expires=Date.now()+11000;
    const canOpen=()=>!disposed && socket===s && !!s && !s.destroyed && enabled() &&
      trusted() && Date.now()<expires && linkedRoots().includes(root);
    const ext=codex();
    if(!ext||!valid(id)||!canOpen())return false;
    const task=(opening||Promise.resolve()).then(async()=>{
      if(!canOpen())return false;
      await ext.activate();
      if(!canOpen())return false;
      const uri=vscode.Uri.from({scheme:'openai-codex',authority:'route',path:'/local/'+id});
      await vscode.commands.executeCommand('vscode.openWith',uri,'chatgpt.conversationEditor',{
        viewColumn:vscode.ViewColumn.Active,preview:false,preserveFocus:!manual
      });
      return true;
    }).catch(()=>false);
    opening=task;
    try{return await task;}
    finally{if(opening===task)opening=null;}
  }
  function connect(){
    if(disposed)return;
    if(!trusted()||!enabled()||!roots().length){socket?.destroy();last={};show();return;}
    if(socket && !socket.destroyed){view();return;}
    last={};show();
    try{
      const info=JSON.parse(fs.readFileSync(path.join(dir,'vscode-link.json'),'utf8'));
      if(info.version!==1||!valid(info.id))return;
      linkId=info.id;
      const s=socket=net.createConnection(address(info.id));
      const write=send=wire(s,async m=>{
        if(m.op==='status'){if(s===socket&&!disposed){last=m;show();}return;}
        if(m.op!=='open'||!valid(m.request)||!valid(m.id))return;
        const ok=await open(m.id,m.root,m.manual===true,s);
        write({op:'ack',request:m.request,ok});
      });
      s.on('connect',view);
      s.setTimeout(15000,()=>s.destroy());
      s.once('close',()=>{if(s===socket){socket=null;send=null;opening=null;last={};if(!disposed)show();}});
    }catch{/* The tray app may be offline. Retry without starting a second monitor. */}
  }
  const add=x=>context.subscriptions.push(x);
  const command=(id,fn)=>add(vscode.commands.registerCommand(section+'.'+id,fn));
  const toggle=async()=>{
    await config().update('enabled',!enabled(),vscode.ConfigurationTarget.Global);
    connect();
  };
  const openLast=async()=>{
    if(roots().length>1 && (!active() || active()!==last.active))
      return vscode.window.showInformationMessage('请先选中目标项目的 Codex 标签页，也可以使用伴侣任务树。');
    if(!last.linked||!await open(last.latest,last.root,true,socket))
      return vscode.window.showInformationMessage('当前可信项目没有可打开的续接，请在桌面伴侣任务树中查看。');
  };
  command('status',async()=>{
    const action=await vscode.window.showInformationMessage(status.tooltip,enabled()?'暂停联动':'启用联动','打开最近续接');
    if(action==='打开最近续接')return openLast();
    if(action) return toggle();
  });
  command('toggle',toggle);command('openLast',openLast);
  add(status);
  add(vscode.workspace.onDidChangeWorkspaceFolders(connect));
  add(vscode.workspace.onDidGrantWorkspaceTrust(connect));
  add(vscode.workspace.onDidChangeConfiguration(e=>{if(e.affectsConfiguration(section))connect();}));
  add(vscode.window.onDidChangeWindowState(view));
  add(vscode.window.tabGroups.onDidChangeTabs(view));
  add(vscode.window.tabGroups.onDidChangeTabGroups(view));
  add(vscode.extensions.onDidChange(view));
  const timer=setInterval(connect,4000);
  add({dispose(){disposed=true;clearInterval(timer);socket?.destroy();}});
  show();connect();
}
module.exports={activate};
