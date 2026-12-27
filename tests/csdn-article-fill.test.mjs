import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {syncAccounts} from '../server/businesses.mjs';
import {resolve} from 'node:path';
import {openDatabase} from '../server/db.mjs';
import {listArticles} from '../server/articles.mjs';
import {startCsdnArticleFill} from '../server/csdn-article.mjs';

function setup(t) {
  const root=mkdtempSync(join(tmpdir(),'csdn-fill-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=','base64');
  for(const n of ['a','b']) writeFileSync(join(root,n+'.png'),png);
  writeFileSync(join(root,'文章_终审稿.md'),'---\ntitle: 校准标题\nstatus: 发布候选\n---\n第一行\n第二行\n![一](a.png)\n中间\n![二](b.png)\n结束');
  const db=openDatabase(join(root,'test.sqlite')); t.after(()=>db.close()); syncAccounts(db,resolve('config/accounts.example.json'));
  const article=listArticles({sourceDir:root})[0];
  return {root,db,article};
}
function mock({address='query', failure}={}) {
  const log=[]; let body='',title='【无标题】', focus='', selected=false, count=0, saved=false;
  const urls=['https://i-blog.csdnimg.cn/a.png','https://i-blog.csdnimg.cn/b.png'];
  const session={log, tabs:async()=>[{id:2,url:'https://editor.csdn.net/md/'}], focus:async()=>{}, closeTab:async()=>{}, close:async()=>{},
    async open(url){log.push(['open',url]);return url.includes('articleId')?3:1},
    async evaluate(tab,e){
      log.push(['eval',e]);
      if(e.includes('location.hostname'))return {id:'test_user',name:'test_user'};
      if(e.includes('hasMedia:'))return {url:'https://editor.csdn.net/md/',title,body,hasMedia:false};
      if(e.includes('getBoundingClientRect')) {focus=e.includes('button[data-title')?'upload':e.includes('title--input')?'title':'body';return {x:1,y:1};}
      if(e.includes("querySelector('.modal .uploadPicture')")) return false;
      if(e.includes('selectNodeContents')){focus='body';return true;}
      if(e.includes('getClientRects().length)return')) {log.push(['title-display']);return 'input.article-bar__title--input';}
      if(e.includes("['保存草稿'")){saved=true;return true;}
      if(e==='location.href')return address==='query'?'https://editor.csdn.net/md/?articleId=123':'https://editor.csdn.net/md/123';
      if(e.includes('preview__inner-1')) {
        if(failure) throw new Error('草稿重开校验失败');
        return {url:'https://editor.csdn.net/md/123',title,body,images:urls.map(url=>({url,loaded:true}))};
      }
      if(e.includes(".value") && e.includes('title--input'))return title;
      if(e.includes('?.innerText'))return body;
      throw Error('unexpected expression '+e);
    },
    async command(tab,method,p){log.push([method,p]);
      if(method==='Runtime.evaluate'){assert.match(p.expression,/\.modal \.uploadPicture input\[type=file\]:not\(\.cfw-file-input\)/);return {result:{subtype:'node',objectId:'upload'}};}
      if(method==='DOM.setFileInputFiles'){assert.equal(p.objectId,'upload');assert.equal(p.files.length,1);body+=`![图](${urls[count++]})`;return {};}
      if(method==='Input.dispatchKeyEvent'&&p.type==='keyDown') {
        if(p.commands?.includes('selectAll'))selected=true;
        if(p.key==='Backspace'&&selected){if(focus==='title')title='';else body='';selected=false;}
        if(p.key==='Enter'){if(focus==='title')title+='\n';else body+='\n';}
      }
      if(method==='Input.insertText'){if(focus==='title')title+=p.text;else body+=p.text;}
      return {};
    }};
  return session;
}
for(const address of ['query','path']) test(`离线完整填写、上传及重开：${address}`,async t=>{
  const {root,db,article}=setup(t); db.prepare("UPDATE accounts SET remote_id='test_user' WHERE id='ai-csdn-main'").run();
  const s=mock({address}); const result=await startCsdnArticleFill(db,article.id,{reviewed:true},{sourceDir:root,sessionFactory:async()=>s});
  const task=db.prepare('SELECT * FROM article_fill_tasks WHERE id=?').get(result.task_id); const fields=JSON.parse(task.fields_json);
  assert.equal(task.state,'filled');assert.equal(task.step,'complete');assert.equal(fields.draft_article_id,'123');assert.equal(fields.draft_url,'https://editor.csdn.net/md/?articleId=123');assert.equal(fields.title,'校准标题');assert.equal(fields.image_count,2);assert.equal(fields.images.length,2);
  const upload=s.log.map(x=>x[0]).lastIndexOf('DOM.setFileInputFiles'), title=s.log.findIndex(x=>x[0]==='title-display');assert.ok(upload<title);
  assert.ok(s.log.some(x=>x[0]==='Input.dispatchKeyEvent'&&x[1].key==='Enter'));
  assert.ok(s.log.slice(title).some(x=>x[0]==='Input.dispatchKeyEvent'&&x[1].key==='Backspace'));
  assert.equal(s.log.filter(x=>x[0]==='eval'&&x[1].includes("querySelector('.modal .uploadPicture')")).length,2);
  assert.ok(!s.log.some(x=>JSON.stringify(x).includes('发布文章')));
});
test('重开校验异常落为 unknown，不自动重试',async t=>{const {root,db,article}=setup(t);db.prepare("UPDATE accounts SET remote_id='test_user' WHERE id='ai-csdn-main'").run();const s=mock({failure:true});await assert.rejects(startCsdnArticleFill(db,article.id,{reviewed:true},{sourceDir:root,sessionFactory:async()=>s}),/校验失败/);assert.equal(db.prepare('SELECT state FROM article_fill_tasks').get().state,'unknown');assert.equal(s.log.filter(x=>x[0]==='open'&&x[1].includes('articleId')).length,1)});
test('未绑定或未审核均在打开会话前拦截',async t=>{const {root,db,article}=setup(t);let calls=0;const options={sourceDir:root,sessionFactory:async()=>{calls++}};await assert.rejects(startCsdnArticleFill(db,article.id,{reviewed:true},options),/绑定/);db.prepare("UPDATE accounts SET remote_id='test_user' WHERE id='ai-csdn-main'").run();await assert.rejects(startCsdnArticleFill(db,article.id,{},options),/审核/);assert.equal(calls,0)});
