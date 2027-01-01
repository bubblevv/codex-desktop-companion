'use strict';
// A transient, per-user Windows pipe. The editor can only advertise its local
// workspaces and acknowledge navigation. It never starts a turn or sends text.
const fs=require('node:fs'), net=require('node:net'), path=require('node:path'), os=require('node:os');
const {randomUUID}=require('node:crypto');
const detect=require('../src/detect');
const {wire,address,tag,isTag}=require('../vscode/wire');
const local=p=>typeof p==='string' && /^[a-z]:[\\/]/i.test(p) && !p.includes('\0');
function installed(version){
  // Never launch a binary path supplied by a client.
  if(typeof version!=='string'||!/^openai\.chatgpt-\d+\.\d+\.\d+(?:-win32-(?:x64|arm64))?$/i.test(version))return '';
  const root=path.join(os.homedir(),'.vscode','extensions');
  const exe=path.join(root,version,'bin','windows-'+(process.arch==='arm64'?'aarch64':'x86_64'),'codex.exe');
  try{
    if(fs.realpathSync(exe).toLowerCase()!==exe.toLowerCase()||!fs.statSync(exe).isFile())return '';
    return exe;
  }catch{return '';}
}
class Editors {
  constructor(home,dir,onChange=()=>{},lookup=installed){
    this.home=detect.key(home);this.dir=dir;this.onChange=onChange;this.lookup=lookup;
    this.clients=new Set();this.file=path.join(dir,'vscode-link.json');
  }
  start(onError){
    fs.mkdirSync(this.dir,{recursive:true});
    const id=this.id=randomUUID();
    this.server=net.createServer(s=>this.join(s));
    this.server.on('error',onError);
    this.server.listen(address(id),()=>{
      try{
        const tmp=this.file+'.'+id;
        fs.writeFileSync(tmp,JSON.stringify({version:1,id}),{flag:'wx'});
        fs.renameSync(tmp,this.file);
      }catch{onError();}
    });
    this.server.unref();
  }
  stop(){
    try{if(JSON.parse(fs.readFileSync(this.file,'utf8')).id===this.id)fs.unlinkSync(this.file);}catch{}
    for(const c of this.clients)c.socket.destroy();
    this.server?.close();
  }
  root(key){return local(key)?tag(this.id,key):null;}
  opened(c,key){return c.roots.get(this.root(key));}
  publish(){
    for(const c of this.clients)if(c.roots.size)c.notify();
  }
  join(socket){
    if(this.clients.size>=48)return socket.destroy();
    const c={socket,roots:new Map(),pending:new Map(),focused:false};
    this.clients.add(c);
    socket.setTimeout(16000,()=>socket.destroy());
    const send=c.send=wire(socket,m=>{
      if(m.op==='ack'){
        c.pending.get(m.request)?.(m.ok===true);return;
      }
      if(m.op!=='view'||m.version!==1||!isTag(m.home)||
         !Array.isArray(m.roots)||m.roots.length>128||!m.roots.every(isTag))return socket.destroy();
      const sameHome=m.home===this.root(this.home);
      const before=c.roots, bin=sameHome?this.lookup(m.extension):'',now=Date.now();
      const enabled=m.trusted===true && m.enabled===true && sameHome && !!bin;
      const next=new Map();
      if(enabled)for(const key of m.roots){
        next.set(key,(c.bin===bin && before.get(key))||now);
      }
      const id=detect.idOK(m.active)?m.active:null;
      const focused=m.focused===true;
      const changed=c.bin!==bin || c.focused!==focused || c.active!==id ||
        before.size!==next.size || [...before.keys()].some(k=>!next.has(k));
      c.roots=next;c.bin=bin;c.focused=focused;c.active=id;c.sameHome=sameHome;
      if(changed)this.onChange();
      c.notify();
    });
    c.notify=()=>send({op:'status',linked:!!c.roots.size,available:!!c.bin,active:c.active,
      sameHome:c.sameHome,...this.status?.(c)});
    socket.once('close',()=>{
      this.clients.delete(c);for(const ack of c.pending.values())ack(false);
      this.onChange();
    });
  }
  get count(){return [...this.clients].filter(c=>c.roots.size).length;}
  get binary(){return [...this.clients].find(c=>c.roots.size)?.bin||'';}
  get foreground(){
    const a=[...this.clients].filter(c=>c.roots.size && c.focused);
    return a.length===1?a[0]:null;
  }
  resolve(key,source){
    const root=this.root(key);
    const a=[...this.clients].filter(c=>!c.socket.destroyed && c.roots.has(root));
    const matching=a.filter(c=>source && c.active===source);
    const candidates=matching.length?matching:a;
    if(candidates.length===1)return candidates[0];
    const focused=candidates.filter(c=>c.focused);
    return focused.length===1?focused[0]:null;
  }
  async open(c,key,id,manual=false){
    const root=this.root(key);
    if(!c || !this.clients.has(c)||c.socket.destroyed||!c.roots.has(root)||!detect.idOK(id))
      throw Error('请先在 VS Code 中打开对应的可信项目并启用联动。');
    const request=randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>finish(false),12000);
      const finish=ok=>{
        clearTimeout(timer);c.pending.delete(request);
        if(ok)resolve(true);else reject(Error('VS Code 未确认打开，请在原项目核对。'));
      };
      c.pending.set(request,finish);
      c.send({op:'open',request,root,id,manual});
    });
  }
}
module.exports={Editors,installed};
