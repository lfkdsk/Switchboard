import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir, symlink, readFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { handleFs, READ_MAX, WRITE_MAX } from '../cli/lib/fs-api.js';
import { execDeadline } from '../cli/lib/exec-deadline.js';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(),'switchboard-fs-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  return { root, call:(op,args,options={}) => handleFs(op,args,{roots:[root],...options}) };
}
test('native filesystem list/stat/read segments/write UTF-8 and base64 without shell interpretation', async t => {
  const {root,call} = await fixture(t);
  const name = 'file; $(echo injected).txt';
  assert.equal((await call('write',{path:name,data:'héllo world'})).bytes,12);
  const list = await call('list',{path:'.'});
  assert.equal(list.entries[0].name,name);
  assert.equal((await call('stat',{path:name})).size,12);
  const read = await call('read',{path:name,offset:4,length:3});
  assert.equal(Buffer.from(read.data,'base64').toString(),'lo '); assert.equal(read.eof,false);
  assert.equal((await call('write',{path:name,data:'AP+A',encoding:'base64'})).bytes,3);
  assert.deepEqual(await readFile(path.join(root,name)),Buffer.from([0,255,128]));
  assert.equal((await call('read',{path:'.'})).error,'not_regular_file');
});
test('path traversal, root escape, symlink escape, and invalid ranges fail closed', async t => {
  const {root,call} = await fixture(t);
  for (const name of ['../secret','a/../../secret','a\\..\\secret','/etc/passwd','\0bad']) {
    assert.equal((await call('read',{path:name})).error,'path_forbidden',name);
  }
  await symlink(os.tmpdir(),path.join(root,'escape'));
  assert.equal((await call('write',{path:'escape/outside',data:'bad'})).error,'path_forbidden');
  await writeFile(path.join(root,'a'),'a');
  for (const args of [{length:READ_MAX+1},{offset:-1},{length:1.5}]) {
    assert.equal((await call('read',{path:'a',...args})).error,'invalid_range');
  }
});
test('read defaults to 1MiB; write accepts 5MiB and rejects larger byte counts', async t => {
  const {root,call} = await fixture(t);
  const data = Buffer.alloc(WRITE_MAX,120);
  assert.equal((await call('write',{path:'large',data:data.toString('base64'),encoding:'base64'})).bytes,WRITE_MAX);
  const read = await call('read',{path:'large'});
  assert.equal(read.bytes,READ_MAX); assert.equal(read.eof,false);
  assert.equal((await call('write',{path:'large',data:'x'.repeat(WRITE_MAX+1)})).error,'write_too_large');
  assert.equal((await readFile(path.join(root,'large'))).length,WRITE_MAX);
  assert.equal((await call('write',{path:'bad',data:'bad!',encoding:'base64'})).error,'invalid_encoding');
});
test('bounded filename glob plus substring/regex search, list limits and regex timeout', async t => {
  const {root,call} = await fixture(t);
  await mkdir(path.join(root,'nested'));
  await writeFile(path.join(root,'nested','a.txt'),'needle 123');
  await writeFile(path.join(root,'nested','b.js'),'needle 456');
  await writeFile(path.join(root,'c.txt'),'unrelated');
  assert.equal((await call('search',{glob:'*.txt',content:'needle'})).results.length,1);
  assert.equal((await call('search',{glob:'?.js',content:'needle \\d+',regex:true})).results.length,1);
  assert.equal((await call('search',{glob:'*',limit:1})).truncated,true);
  assert.equal((await call('list',{limit:1})).truncated,true);
  assert.equal((await call('search',{regex:true,content:'['})).error,'invalid_regex');
  await writeFile(path.join(root,'evil'),'a'.repeat(200000)+'!');
  assert.equal((await call('search',{glob:'evil',content:'(a+)+$',regex:true},{timeout:150})).error,'fs_timeout');
});
test('search skips what it may not read instead of failing altogether', {skip:process.platform==='win32'||process.getuid?.()===0}, async t => {
  const {root,call} = await fixture(t);
  for (const dir of ['a','locked','z']) await mkdir(path.join(root,dir));
  await writeFile(path.join(root,'a','one.txt'),'needle');
  await writeFile(path.join(root,'z','two.txt'),'needle');
  await writeFile(path.join(root,'z','private.txt'),'needle');
  await chmod(path.join(root,'z','private.txt'),0o000);
  await chmod(path.join(root,'locked'),0o000);
  try {
    const names = await call('search',{glob:'*.txt'});
    assert.deepEqual(names.results?.map(r => path.basename(r.path)).sort(),['one.txt','private.txt','two.txt'],JSON.stringify(names));
    assert.equal(names.truncated,true);
    const content = await call('search',{glob:'*.txt',content:'needle'});
    assert.deepEqual(content.results?.map(r => path.basename(r.path)).sort(),['one.txt','two.txt'],JSON.stringify(content));
    assert.equal(content.truncated,true);
    // Asking for the unreadable directory itself is still an error, not an empty answer.
    assert.equal((await call('search',{path:'locked'})).error,'EACCES');
  } finally { await chmod(path.join(root,'locked'),0o700); } // so the fixture can remove it
});
test('exec deadline kills the whole process group, including a SIGTERM-ignoring descendant', {skip:process.platform==='win32'}, async () => {
  const child = spawn('/bin/sh',['-c', "trap '' TERM; sleep 30 & wait"],{detached:true,stdio:['ignore','pipe','pipe']});
  let timedOut = false; const started = Date.now();
  execDeadline(child,100,() => {timedOut=true;});
  const [code,signal] = await once(child,'close');
  assert.equal(code,null); assert.equal(signal,'SIGKILL'); assert.equal(timedOut,true);
  assert.ok(Date.now()-started<3000);
  // A SIGKILLed descendant can linger as a zombie until it is reaped; wait for the group to vanish.
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) {
    try { process.kill(-child.pid,0); await new Promise(r => setTimeout(r,50)); }
    catch (err) { assert.equal(err.code,'ESRCH'); gone = true; }
  }
  assert.ok(gone,'process group still alive 2s after the deadline');
});
