import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db.mjs';
import { createPublishHubServer } from '../server/app.mjs';

test('短文案 HTTP 鉴权、图片、预检、填写与发布确认', async t => {
  const root=mkdtempSync(join(tmpdir(),'short-http-'));
  const db=openDatabase(join(root,'test.sqlite'));
  const calls=[];
  const server=createPublishHubServer({db,key:'fixture-key',accountsPath:resolve('config/accounts.example.json'),profileRoot:root,shortPostOptions:{root:join(root,'images'),fillers:{x:async input=>{calls.push(input);return {message:'已填写'};}}}});
  t.after(async()=>{if(server.listening) await new Promise(done=>server.close(done));db.close();rmSync(root,{recursive:true,force:true});});
  await new Promise((done,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',done);});
  const base=`http://127.0.0.1:${server.address().port}/api/short-posts`;
  const request=(path='',options={})=>fetch(base+path,{...options,headers:{Authorization:'Bearer fixture-key',...options.headers}});
  const json=(method,body)=>({method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await fetch(base)).status,401);
  let response=await request('',json('POST',{text:'正文'}));assert.equal(response.status,201);const post=await response.json();const id=`/${post.id}`;
  for(const name of ['一.png','b.jpg']) {response=await request(`${id}/images`,{method:'POST',headers:{'X-File-Name':encodeURIComponent(name)},body:Buffer.from(name)});assert.equal(response.status,201);}
  response=await request(`${id}/images`,{method:'POST',headers:{'X-File-Name':'%E0%A4%A'},body:'x'});assert.equal(response.status,400);assert.match((await response.json()).error,/文件名编码无效/);
  response=await request(`${id}/images/${encodeURIComponent('一.png')}`);assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'image/png');assert.equal(await response.text(),'一.png');
  response=await request(`${id}/images/order`,json('PUT',{images:['b.jpg','一.png']}));assert.deepEqual((await response.json()).images,['b.jpg','一.png']);
  response=await request(`${id}/preflight`,json('POST',{}));assert.ok((await response.json()).x.every(c=>c.status==='pass'));
  response=await request(`${id}/batch-fill`,json('POST',{targets:[{platform:'x',reviewed:true}]}));assert.equal((await response.json()).results[0].state,'filled');assert.equal(calls.length,1);assert.deepEqual(calls[0].images.map(p=>p.split('/').at(-1)),['b.jpg','一.png']);
  response=await request(`${id}/posts`,json('POST',{platform:'x'}));assert.equal(response.status,201);
  response=await request(id,{method:'DELETE'});assert.equal(response.status,409);
});
