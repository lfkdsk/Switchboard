import test from 'node:test';
import assert from 'node:assert/strict';
import { nodeRequest } from '../src/node-request.js';

function fixture(features = ['account-sessions-v1','fs-v1','exec-timeout-v1'], respond) {
  const sent = []; let incoming;
  const socket = new EventTarget();
  socket.accept = () => {};
  socket.close = () => { socket.closed = true; };
  socket.emit = message => socket.dispatchEvent(new MessageEvent('message',{data:JSON.stringify(message)}));
  socket.send = data => {
    const message = JSON.parse(data); sent.push(message);
    queueMicrotask(() => {
      if (message.type === 'capabilities') socket.emit({type:'capabilities',id:message.id,features});
      else respond?.(message,socket);
    });
  };
  const env = { CIRCUIT:{idFromName:n=>n,get:()=>({fetch:async request=>{incoming=request;return {webSocket:socket};}})} };
  return {env,sent,socket,get request(){return incoming;}};
}
test('capability gating returns node_outdated before sending any filesystem operation', async () => {
  const f = fixture(['account-sessions-v1']);
  assert.deepEqual(await nodeRequest(f.env,'n','u',{via:'owner'},'fs/read',{path:'x'}),{error:'node_outdated'});
  assert.equal(f.sent.length,1); assert.equal(f.socket.closed,true);
});
test('scoped bridge stamps identity, forwards native fs result, and cannot smuggle a wire exec', async () => {
  const f = fixture(undefined,(m,s)=>s.emit({type:'fs-result',id:m.id,result:{entries:[{name:'a'}]}}));
  assert.deepEqual(await nodeRequest(f.env,'n','user',{via:'grant',expiresAt:123},'fs/list',{type:'exec',cmd:'bad',path:'.'}),{entries:[{name:'a'}]});
  assert.equal(f.request.headers.get('x-switchboard-account'),'user');
  assert.equal(f.request.headers.get('x-switchboard-access'),'grant');
  assert.equal(f.request.headers.get('x-switchboard-expires'),'123');
  assert.equal(f.sent[1].type,'fs'); assert.equal(f.sent[1].operation,'list');
});
test('exec bridge decodes output, caps aggregate bytes, returns timeout/exit status and ignores injected options', async () => {
  const f = fixture(undefined,(m,s)=>{
    for (let n=0;n<20;n++) s.emit({type:'exec-out',id:m.id,data:Buffer.alloc(65536,97).toString('base64')});
    s.emit({type:'exec-exit',id:m.id,code:null,signal:'SIGKILL',timed_out:true});
  });
  const result = await nodeRequest(f.env,'n','u',{via:'owner'},'exec',{cmd:'yes',timeout:5,detach:true,upload:{path:'/bad'},shell:'/bad',stdin:true});
  assert.equal(result.stdout.length,1024*1024); assert.equal(result.stderr,'');
  assert.equal(result.truncated,true); assert.equal(result.timed_out,true); assert.equal(result.exit_code,null);
  assert.equal(f.sent[1].detach,undefined); assert.equal(f.sent[1].upload,undefined); assert.equal(f.sent[1].shell,undefined); assert.equal(f.sent[1].stdin,undefined);
  assert.equal(f.socket.closed,true);
});
