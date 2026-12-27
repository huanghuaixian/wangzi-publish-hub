import test from 'node:test';
import assert from 'node:assert/strict';
import { runArticleBatch } from '../server/article-batch.mjs';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db.mjs';
import { createPublishHubServer } from '../server/app.mjs';
import { listArticles, publicArticle, clearUnknownArticleTask, allowArticleRefill, confirmArticlePost } from '../server/articles.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import { resolve } from 'node:path';

const articleId = 'a'.repeat(64);
const target = platform => ({platform, fields:{reviewed:true}});

test('文章批次顺序执行，失败后继续，未验收平台不运行', async () => {
  const calls = [];
  const result = await runArticleBatch({articleId, targets:['wechat_mp','zhihu','csdn','bilibili','toutiao'].map(target), getStatus:()=>null, run:async platform => {
    calls.push(platform); if (platform === 'wechat_mp') throw new Error('图片失败'); return {task_id:1};
  }});
  assert.deepEqual(calls, ['wechat_mp','zhihu','csdn']);
  assert.deepEqual(result.results.map(x=>x.state), ['failed','filled','filled','unavailable','unavailable']);
});

test('批量接口需要本地口令，未验收平台无法执行', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pubhub-article-batch-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'文章_终审稿.md'),'---\ntitle: 文章\nstatus: 发布候选\n---\n正文');
  const article = listArticles({sourceDir:root})[0];
  const db = openDatabase(join(root,'test.sqlite')); t.after(()=>db.close());
  const server = createPublishHubServer({db,key:'test-key',dist:root,articleOptions:{sourceDir:root},profileRoot:root});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve)); t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url=`http://127.0.0.1:${server.address().port}/api/articles/${article.id}/batch-fill`;
  const body=JSON.stringify({targets:[target('toutiao')]});
  const unauthorized=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body}); assert.equal(unauthorized.status,401);
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer test-key'},body});
  assert.equal(response.status,200); assert.equal((await response.json()).results[0].state,'unavailable');
  assert.equal(db.prepare('SELECT count(*) n FROM article_fill_tasks').get().n,0);
});

test('文章批次禁止重复、不明状态重试及未经审核', async () => {
  let calls=0;
  const args={articleId, targets:[target('wechat_mp'),target('zhihu')], getStatus:platform=>platform==='wechat_mp'?'filled':'unknown', run:async()=>{calls++}};
  const result=await runArticleBatch(args);
  assert.deepEqual(result.results.map(x=>x.state),['skipped','skipped']); assert.equal(calls,0);
  await assert.rejects(runArticleBatch({...args,targets:[target('wechat_mp'),target('wechat_mp')]}),/重复/);
  await assert.rejects(runArticleBatch({...args,targets:[{platform:'zhihu',fields:{}}]}),/审核/);
});

test('用户核实后解除待核实状态，保留原失败原因并拒绝重复解除', t => {
  const root = mkdtempSync(join(tmpdir(), 'pubhub-clear-')); t.after(()=>rmSync(root,{recursive:true,force:true}));
  const db = openDatabase(join(root,'test.sqlite')); t.after(()=>db.close()); syncAccounts(db,resolve('config/accounts.example.json'));
  db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform,failure_reason) VALUES(?,'ai-csdn-main','标题','unknown','image_13','{}','csdn','回读不一致')").run(articleId);
  assert.deepEqual(clearUnknownArticleTask(db,articleId,'csdn'),{cleared:true});
  const row = db.prepare('SELECT state,failure_reason FROM article_fill_tasks').get();
  assert.equal(row.state,'failed'); assert.match(row.failure_reason,/回读不一致/);
  assert.throws(()=>clearUnknownArticleTask(db,articleId,'csdn'),/不是待核实/);
});

test('文章填写后检测是否更新，并支持按平台单独允许重新填写', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pubhub-refill-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const mdPath = join(root, '测试文章_终审稿.md');
  const htmlPath = join(root, '测试文章_排版_Notion极简.html');
  writeFileSync(mdPath, '---\ntitle: 测试文章\nstatus: 发布候选\n---\n正文内容');
  writeFileSync(htmlPath, '<p>第一版正文</p>');
  const db = openDatabase(join(root, 'test.sqlite')); t.after(() => db.close());
  syncAccounts(db, resolve('config/accounts.example.json'));
  const server = createPublishHubServer({ db, key: 'test-key', dist: root, articleOptions: { sourceDir: root }, profileRoot: root });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' };

  const initial = listArticles({ sourceDir: root })[0];
  db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform,completed_at) VALUES(?,'ai-wechat-main','测试文章','filled','complete',?,'wechat_mp','2026-12-23 10:00:00')")
    .run(initial.id, JSON.stringify({ title: '测试文章', html_sha256: initial.htmlSha256, markdown_sha256: initial.markdownSha256 }));
  db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform,completed_at) VALUES(?,'ai-zhihu-main','测试文章','filled','complete','{}','zhihu','2026-12-23 10:00:00')")
    .run(initial.id);
  db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform,completed_at) VALUES(?,'ai-csdn-main','测试文章','filled','complete',?,'csdn','2026-12-23 10:00:00')")
    .run(initial.id, JSON.stringify({ html_sha256: initial.htmlSha256, markdown_sha256: initial.markdownSha256 }));

  // 1. 未改 HTML：公众号 stale=false，CSDN stale=false
  utimesSync(htmlPath, new Date('2026-12-23T09:00:00Z'), new Date('2026-12-23T09:00:00Z'));
  const listBefore = await (await fetch(`${base}/api/articles`, { headers })).json();
  assert.equal(listBefore[0].platforms.wechat_mp.stale, false);
  assert.equal(listBefore[0].platforms.zhihu.stale, false);
  assert.equal(listBefore[0].platforms.csdn.stale, false);

  // 未确认不允许解除
  const unconfirmed = await fetch(`${base}/api/articles/${initial.id}/allow-refill`, { method: 'POST', headers, body: JSON.stringify({ platform: 'csdn', confirmed: false }) });
  assert.equal(unconfirmed.status, 400);

  // 未更新时 CSDN 允许仍要重新填写
  const csdnRes = await fetch(`${base}/api/articles/${initial.id}/allow-refill`, { method: 'POST', headers, body: JSON.stringify({ platform: 'csdn', confirmed: true }) });
  assert.equal(csdnRes.status, 200);
  assert.deepEqual((await csdnRes.json()).stale, false);
  const csdnTask = db.prepare("SELECT state,failure_reason FROM article_fill_tasks WHERE platform='csdn' ORDER BY id DESC LIMIT 1").get();
  assert.equal(csdnTask.state, 'failed');
  assert.match(csdnTask.failure_reason, /用户要求重新填写（文章未更新）；原状态 filled/);

  // 2. 修改 HTML 后刷新：公众号（hash 不一致）和知乎（旧任务无 hash，mtime 晚于 completed_at）都为 stale=true
  writeFileSync(htmlPath, '<p>第二版正文，已美化排版</p>');
  utimesSync(htmlPath, new Date('2026-12-23T11:00:00Z'), new Date('2026-12-23T11:00:00Z'));
  const listAfter = await (await fetch(`${base}/api/articles`, { headers })).json();
  assert.equal(listAfter[0].platforms.wechat_mp.stale, true);
  assert.equal(listAfter[0].platforms.zhihu.stale, true);

  const wechatRes = await fetch(`${base}/api/articles/${initial.id}/allow-refill`, { method: 'POST', headers, body: JSON.stringify({ platform: 'wechat_mp', confirmed: true }) });
  assert.equal(wechatRes.status, 200);
  const wechatBody = await wechatRes.json();
  assert.equal(wechatBody.allowed, true);
  assert.equal(wechatBody.stale, true);
  const wechatTask = db.prepare("SELECT state,failure_reason FROM article_fill_tasks WHERE platform='wechat_mp' ORDER BY id DESC LIMIT 1").get();
  assert.equal(wechatTask.state, 'failed');
  assert.match(wechatTask.failure_reason, /用户要求重新填写（文章已更新）；原状态 filled/);
  const logRow = db.prepare("SELECT detail FROM logs WHERE action='article.fill.allow_refill' ORDER BY id DESC LIMIT 1").get();
  assert.ok(logRow);
  assert.match(logRow.detail, /wechat_mp/);

  // 3. 已有发布记录的平台：接口拒绝重新填写，页面摘要 stale=false
  confirmArticlePost(db, initial.id, { platform: 'zhihu', url: 'https://zhuanlan.zhihu.com/p/123456' });
  const listPublished = await (await fetch(`${base}/api/articles`, { headers })).json();
  assert.equal(listPublished[0].platforms.zhihu.state, 'published');
  assert.equal(listPublished[0].platforms.zhihu.stale, false);
  const publishedRes = await fetch(`${base}/api/articles/${initial.id}/allow-refill`, { method: 'POST', headers, body: JSON.stringify({ platform: 'zhihu', confirmed: true }) });
  assert.equal(publishedRes.status, 400);
  assert.match((await publishedRes.json()).error, /已有发布记录，不能重新填写/);

  // 前端页面检查：包含两个重填入口、删旧草稿提醒，且无 window.confirm
  const page = readFileSync(resolve('src/pages/ArticlesPage.tsx'), 'utf8');
  assert.match(page, /文章已更新，重新填写/);
  assert.match(page, /仍要重新填写/);
  assert.match(page, /删掉旧的那份/);
  assert.doesNotMatch(page, /window\.confirm\(/);
});
