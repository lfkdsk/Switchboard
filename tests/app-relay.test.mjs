import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { hash } from '../src/app-api.js';
import { handleFs } from '../cli/lib/fs-api.js';

test('HTTP API traverses a real Worker, D1 and Circuit to the native filesystem handler', {timeout:30000}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(),'sb-relay-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const bundle = await build({entryPoints:['src/index.js'],bundle:true,write:false,format:'esm',platform:'browser',external:['cloudflare:workers']});
  const mf = new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2025-01-01',
    durableObjects:{CIRCUIT:{className:'Circuit',useSQLite:true}},d1Databases:['DB'],bindings:{SESSION_SECRET:'test'}}));
  t.after(()=>mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = await readFile(new URL('../schema.sql',import.meta.url),'utf8');
  for (const sql of schema.replace(/--[^\n]*/g,'').split(';').map(s=>s.trim()).filter(Boolean)) await db.prepare(sql).run();
  const agent = 'a'.repeat(64), client = 'c'.repeat(64), now=Date.now();
  await db.prepare('INSERT INTO agent_tokens(token_hash,account_id,account_login,created_at) VALUES (?,?,?,?)').bind(await hash(agent),'owner','alice',now).run();
  const nonce='nonce'.repeat(8);
  const connection = await mf.dispatchFetch(`https://sb.test/ws?role=daemon&machine=node&peer=1&protocol=account-sessions-v1&protocol-nonce=${nonce}`,{
    headers:{Upgrade:'websocket','x-switchboard-agent':agent}});
  assert.equal(connection.status,101);
  const daemon=connection.webSocket; daemon.accept();
  t.after(()=>{try{daemon.close();}catch{}});
  const received=[];
  daemon.addEventListener('message',async event=>{
    const msg=JSON.parse(event.data);
    if(msg.type!=='_sb_browser') return;
    received.push(msg);
    const request=msg.message;
    const send=message=>daemon.send(JSON.stringify({type:'_sb_daemon',version:1,route:{kind:'client',accountId:msg.principal.accountId,clientId:msg.principal.clientId},message}));
    if(request.type==='capabilities') send({type:'capabilities',id:request.id,features:['account-sessions-v1','fs-v1','exec-timeout-v1']});
    if(request.type==='fs') send({type:'fs-result',id:request.id,result:await handleFs(request.operation,request.args,{roots:[root]})});
    if(request.type==='exec') {
      send({type:'exec-out',id:request.id,data:Buffer.from('stdout ✓').toString('base64')});
      send({type:'exec-err',id:request.id,data:Buffer.from('stderr').toString('base64')});
      send({type:'exec-exit',id:request.id,code:7});
    }
  });
  await db.prepare('INSERT INTO client_tokens(id,token_hash,account_id,app,scopes,nodes,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind('token',await hash(client),'owner','integration',JSON.stringify(['nodes:read','fs:read','fs:write','exec']),JSON.stringify(['node']),now,now+60000).run();
  const call=(op,body)=>mf.dispatchFetch('https://sb.test/api/v1/nodes/node/'+op,{method:'POST',headers:{Authorization:'Bearer '+client,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const written=await call('fs/write',{path:'a.txt',data:'hello native fs'});
  assert.equal(written.status,200,await written.clone().text());
  assert.equal((await written.json()).bytes,15);
  const read=await call('fs/read',{path:'a.txt'});
  assert.equal(Buffer.from((await read.json()).data,'base64').toString(),'hello native fs');
  const exec=await call('exec',{cmd:'ignored by test daemon'});
  assert.deepEqual(await exec.json(),{stdout:'stdout ✓',stderr:'stderr',exit_code:7,timed_out:false,truncated:false});
  assert.ok(received.every(m=>m.nonce===nonce && m.principal.accountId==='owner'));
  const {results}=await db.prepare('SELECT result FROM app_audit').all();
  assert.deepEqual(results.map(r=>r.result),['ok','ok','ok']);
  // The same client credential cannot register a daemon or use agent discovery.
  assert.equal((await mf.dispatchFetch('https://sb.test/ws?role=daemon&machine=rogue',{headers:{Upgrade:'websocket','x-switchboard-agent':client}})).status,401);
  assert.equal((await mf.dispatchFetch('https://sb.test/api/nodes',{headers:{'x-switchboard-agent':client}})).status,401);
  assert.equal((await mf.dispatchFetch('https://sb.test/api/share-codes',{method:'POST',headers:{Authorization:'Bearer '+client,Origin:'https://sb.test','Content-Type':'application/json'},body:'{"machine_id":"node"}'})).status,401);
});
