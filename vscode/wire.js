'use strict';
const {createHash}=require('node:crypto');
// Compare canonical local paths without including them in the wire messages.
// The random pipe ID changes on every companion start.
const tag=(id,key)=>createHash('sha256').update(id+'\0'+key,'utf8').digest('hex');
const isTag=s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
const valid=id=>typeof id==='string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
function address(id){
  if(!valid(id))throw Error('invalid link');
  return process.platform==='win32'?'\\\\.\\pipe\\pirten-companion-'+id:
    require('node:path').join(require('node:os').tmpdir(),'pirten-'+id+'.sock');
}
function wire(socket,receive){
  let buffer='';
  socket.setEncoding('utf8');
  socket.on('error',()=>socket.destroy());
  socket.on('data',chunk=>{
    buffer+=chunk;
    let p;
    while((p=buffer.indexOf('\n'))>=0){
      if(p>65536)return socket.destroy();
      const line=buffer.slice(0,p);buffer=buffer.slice(p+1);
      try{
        const m=JSON.parse(line);
        if(!m||typeof m.op!=='string')return socket.destroy();
        Promise.resolve(receive(m)).catch(()=>socket.destroy());
      }catch{return socket.destroy();}
    }
    if(buffer.length>65536)socket.destroy();
  });
  return msg=>{if(!socket.destroyed && socket.writable)socket.write(JSON.stringify(msg)+'\n');};
}
module.exports={wire,address,valid,tag,isTag};
