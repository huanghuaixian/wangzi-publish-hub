import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, SCHEMA_VERSION } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import {
  confirmArticlePost, ensureArticleDefaults, getArticlePublishDefaults, listArticles,
  recoverInterruptedArticleFills, removeDuplicateOpeningTitle, startZhihuArticleFill, updateZhihuPublishDefaults, zhihuArticlePreflight, zhihuPreviewHtml, htmlVisibleText,
} from '../server/articles.mjs';
import { fillZhihuArticle, firstTextDifference, scanZhihuArticleSource } from '../server/browser/zhihu-article.mjs';
import { fillApprovedJob } from '../server/browser/fill.mjs';
import { approvalHashForJob } from '../server/publishing.mjs';

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'pubhub-p9-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const title = options.title || '知乎离线转发测试';
  const html = options.html || `<h1>${title}</h1><div style="background:#fff;border:1px solid;color:red"><p>正文原样<img src="data:image/png;base64,AA=="></p><svg><path/></svg><table><tr><td>表格</td></tr></table></div>`;
  writeFileSync(join(directory, `${title}_排版_简洁.html`), html);
  writeFileSync(join(directory, `${title}_预览.html`), html);
  writeFileSync(join(directory, `${title}_终审稿.md`), `---\ntitle: ${title}\nstatus: ${options.status || '发布候选'}\nhtml: ${title}_排版_简洁.html\n---\n> 摘要：离线摘要\n`);
  return { directory, article: listArticles({ sourceDir: directory })[0], title, html };
}

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pubhub-p9-db-')); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(join(directory, 'test.sqlite3')); t.after(() => db.close()); syncAccounts(db); ensureArticleDefaults(db); return db;
}

test('P9 schema 11 保留旧任务并初始化知乎赞赏付费默认值', (t) => {
  const db = database(t); assert.ok(SCHEMA_VERSION >= 11);
  const columns = db.prepare('PRAGMA table_info(article_fill_tasks)').all().map((x) => x.name); assert.ok(columns.includes('platform'));
  const defaults = getArticlePublishDefaults(db, 'ai-zhihu-main'); assert.equal(defaults.reward.enabled, true); assert.equal(defaults.paid.enabled, true); assert.equal(defaults.paid.price, '');
  updateZhihuPublishDefaults(db, { paid: { enabled: true, price: '9.9', trial_ratio: '20' } });
  assert.equal(getArticlePublishDefaults(db, 'ai-zhihu-main').paid.price, '9.9');
  assert.equal(db.prepare("SELECT COUNT(*) count FROM logs WHERE action='zhihu.article.defaults.updated'").get().count, 1);
});

test('知乎视频与文章填写按同账号双向互斥', async (t) => {
  const db = database(t);
  const item = fixture(t);
  db.prepare("UPDATE accounts SET remote_id='zhihu-user',status='configured' WHERE id='ai-zhihu-main'").run();
  const video = join(item.directory, 'video.mp4'); writeFileSync(video, 'offline-video');
  const assetId = Number(db.prepare("INSERT INTO assets(business_id,sha256,path,title,faststart) VALUES('ai_media',?,?,?,1)")
    .run('a'.repeat(64), video, '知乎视频').lastInsertRowid);
  db.prepare("INSERT INTO projects(id,business_id,asset_id,title) VALUES('P9-LOCK','ai_media',?,'锁测试')").run(assetId);
  const jobId = Number(db.prepare("INSERT INTO jobs(project_id,account_id,asset_id,copy_json,state) VALUES('P9-LOCK','ai-zhihu-main',?,?,'approved')")
    .run(assetId, JSON.stringify({ title: '标题', body: '正文', topics: [], human_reviewed: true })).lastInsertRowid);
  db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(approvalHashForJob(db, jobId), jobId);

  db.prepare("UPDATE jobs SET state='uploading' WHERE id=?").run(jobId);
  let articleCalls = 0;
  await assert.rejects(startZhihuArticleFill(db, item.article.id, { title: item.title, topics: [], reviewed: true }, {
    sourceDir: item.directory, fillZhihu: async () => { articleCalls += 1; },
  }), /已有填写任务/);
  assert.equal(articleCalls, 0);

  db.prepare("UPDATE jobs SET state='approved' WHERE id=?").run(jobId);
  db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform) VALUES('fixture','ai-zhihu-main','文章','uploading','opening','{}','zhihu')").run();
  let sessions = 0;
  await assert.rejects(fillApprovedJob(db, jobId, { sessionFactory: async () => { sessions += 1; return {}; } }), /已有填写任务/);
  assert.equal(sessions, 0);
});

test('文章中断恢复提示使用各自平台名称', (t) => {
  const db = database(t);
  db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform) VALUES('wechat','ai-wechat-main','公众号','uploading','body','{}','wechat_mp')").run();
  db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform) VALUES('zhihu','ai-zhihu-main','知乎','uploading','body','{}','zhihu')").run();
  assert.equal(recoverInterruptedArticleFills(db), 2);
  assert.match(db.prepare("SELECT failure_reason FROM article_fill_tasks WHERE platform='wechat_mp'").get().failure_reason, /公众号编辑页/);
  assert.match(db.prepare("SELECT failure_reason FROM article_fill_tasks WHERE platform='zhihu'").get().failure_reason, /知乎编辑页/);
});

test('知乎预检与效果估计覆盖标题话题边界、降级和公众号未发表', (t) => {
  const db = database(t); const { article } = fixture(t); const account = db.prepare("SELECT * FROM accounts WHERE id='ai-zhihu-main'").get();
  db.prepare("UPDATE accounts SET remote_id='zhihu-user' WHERE id='ai-zhihu-main'").run(); account.remote_id = 'zhihu-user';
  const defaults = getArticlePublishDefaults(db, 'ai-zhihu-main');
  assert.equal(zhihuArticlePreflight(article, { title: '题'.repeat(100), topics: ['一', '二', '三'], reviewed: true }, account, defaults).can_fill, true);
  assert.equal(zhihuArticlePreflight(article, { title: '题'.repeat(101), topics: [], reviewed: true }, account, defaults).can_fill, false);
  assert.equal(zhihuArticlePreflight(article, { title: '标题', topics: ['一', '二', '三', '四'], reviewed: true }, account, defaults).can_fill, false);
  const processed = removeDuplicateOpeningTitle(readFileSync(article.htmlPath, 'utf8'), article.title); const preview = zhihuPreviewHtml(processed.html);
  assert.ok(preview.stats.cards >= 1); assert.ok(preview.stats.colors >= 1); assert.equal(preview.stats.svg, 1); assert.equal(preview.stats.table, 1);
  assert.doesNotMatch(preview.html, /style=|class=|<div|<span/); assert.match(preview.html, /知乎不支持/); assert.equal((preview.html.match(/<img/g) || []).length, 1);
  assert.doesNotMatch(processed.html, /知乎不支持/);
});

test('文章发布确认校验平台链接、唯一约束并写日志', (t) => {
  const db = database(t); const id = 'a'.repeat(64);
  assert.throws(() => confirmArticlePost(db, id, { platform: 'zhihu', url: 'https://example.com/x' }), /无效/);
  confirmArticlePost(db, id, { platform: 'zhihu', url: 'https://zhuanlan.zhihu.com/p/123' });
  confirmArticlePost(db, id, { platform: 'zhihu' });
  assert.equal(db.prepare("SELECT COUNT(*) count FROM article_posts WHERE article_id=? AND platform='zhihu'").get(id).count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) count FROM logs WHERE action='article.post.confirmed'").get().count, 2);
});

test('知乎正文逐字差异与静态扫描生效', () => {
  assert.equal(firstTextDifference('一 二\n三', '一二三'), null);
  assert.equal(firstTextDifference('一二三', '一三').index, 1);
  assert.deepEqual(scanZhihuArticleSource(), []);
  assert.ok(scanZhihuArticleSource('button.click(); // 发布').length);
  assert.ok(scanZhihuArticleSource("import x from '../ai/copy.mjs'").length);
  assert.ok(scanZhihuArticleSource("await cdpClick(s,t,'#publish',o)").length);
});

function fakeZhihuSession(overrides = {}) {
  const calls = [];
  const session = {
    calls,
    async open(url) { calls.push(['open', url]); return 7; },
    async command(tabId, method, params) { calls.push([method, params]); return {}; },
    async evaluate(tabId, expression) {
      calls.push(['evaluate', expression]);
      if (expression.includes('/signin|login/.test(location.href)')) return overrides.login ?? false;
      if (expression.includes('AppHeader-profileAvatar')) return { name: '知乎主号', ...(overrides.identity || { id: 'bound-user' }) };
      if (expression.includes('!!document.querySelector') && expression.includes('请输入标题') && expression.includes('&&')) return true;
      if (expression.includes('e?.value??e?.innerText')) return '离线标题';
      if (expression.includes('b.contains(document.activeElement)')) return overrides.focus ?? true;
      if (expression.includes("querySelectorAll('img')")) return overrides.images || { count: 0, pending: 0 };
      if (expression.includes('figcaption.is-placeholder')) return overrides.bodyText ?? '正文原样';
      if (expression.includes('return{missing:true}')) return { missing: true };
      if (expression.includes('getBoundingClientRect')) return { x: 10, y: 10, width: 20, height: 20 };
      return false;
    },
  };
  return session;
}

function zhihuInput() {
  return { account: { remote_id: 'bound-user' }, title: '离线标题', html: '<p>正文原样</p>', visibleText: '正文原样', imageCount: 0, coverPath: null, topics: [], defaults: { reward: { enabled: true }, paid: { enabled: true, price: '', trial_ratio: '' } } };
}

test('假 CDP 知乎完整流程只走原生鼠标并覆盖关键停止点', async () => {
  const session = fakeZhihuSession();
  const result = await fillZhihuArticle(zhihuInput(), { sessionFactory: async () => session, sleep: async () => {}, random: () => 0, writeClipboard: async () => {} });
  assert.equal(result.state, 'filled');
  assert.ok(session.calls.some(([method]) => method === 'Input.dispatchMouseEvent'));
  assert.equal(session.calls.some(([method]) => method === 'click'), false);
  await assert.rejects(fillZhihuArticle(zhihuInput(), { sessionFactory: async () => fakeZhihuSession({ identity: { id: 'wrong' } }), sleep: async () => {}, writeClipboard: async () => {} }), /身份不符/);
  await assert.rejects(fillZhihuArticle(zhihuInput(), { sessionFactory: async () => fakeZhihuSession({ login: true }), sleep: async () => {}, writeClipboard: async () => {} }), /登录已失效/);
  assert.deepEqual(session.calls.filter(([method]) => method === 'open').map(([, url]) => url), ['https://www.zhihu.com/creator', 'https://zhuanlan.zhihu.com/write']);
  assert.ok(session.calls.some(([method, expression]) => method === 'evaluate' && String(expression).includes('figcaption.is-placeholder')), '正文核对须排除知乎图片注释占位');
  await assert.rejects(fillZhihuArticle(zhihuInput(), { sessionFactory: async () => fakeZhihuSession({ focus: false }), sleep: async () => {}, writeClipboard: async () => {} }), /焦点核验失败/);
  await assert.rejects(fillZhihuArticle(zhihuInput(), { sessionFactory: async () => fakeZhihuSession({ bodyText: '正文原' }), sleep: async () => {}, writeClipboard: async () => {} }), /定稿不一致/);
});

test('正文核对的可见文字不含样式表、脚本与文档头', () => {
  const html = '<head><title>标题</title><style>p{color:red}</style></head><section><p>第一段&nbsp;文字</p><script>alert(1)</script><p>第二段</p></section>';
  assert.equal(htmlVisibleText(html).replace(/\s+/g, ''), '第一段文字第二段');
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
function imageHtml(count) { return `<p>正文原样</p>${Array.from({ length: count }, () => `<p><img src="data:image/png;base64,${PNG}"></p>`).join('')}`; }

// 模拟知乎：粘贴后图片都是「导入失败」占位；选中后经图片入口上传即原位替换；errors[i] 次「上传失败」后才成功。
function fakeImageSession({ count = 2, figures = count, errors = {}, focused = [] } = {}) {
  const base = fakeZhihuSession();
  const model = Array.from({ length: figures }, (_, i) => ({ ok: false, failed: true, pending: false, error: false, focused: focused.includes(i), uploads: 0 }));
  let current = 0; const errorsLeft = { ...errors }; const log = [];
  const view = (item) => ({ exists: true, ok: item.ok, failed: item.failed, pending: false, error: item.error, focused: item.focused, inView: true, x: 10, y: 10 });
  return {
    ...base, log,
    async command(tabId, method, params) {
      base.calls.push([method, params]);
      if (method === 'Runtime.evaluate' && String(params.expression).includes('accept^=\\"image/\\"')) return { result: { objectId: 'image-input' } };
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
        const item = model[current];
        if (item.error) { item.error = false; item.retry = true; } else item.focused = !item.focused;
      }
      if (method === 'DOM.setFileInputFiles') { log.push(params.files[0]); model[current].uploading = true; }
      return {};
    },
    async evaluate(tabId, expression) {
      base.calls.push(['evaluate', expression]);
      if (expression.includes('.keys()')) return model.map(view);
      const match = /figure"\)\[(\d+)\]/.exec(expression);
      if (match && expression.includes('FocusPlugin--focused')) {
        current = Number(match[1]); const item = model[current];
        if (item.uploading || item.retry) {
          item.uploading = false; item.retry = false;
          if (errorsLeft[current] > 0) { errorsLeft[current] -= 1; item.error = true; } else { item.ok = true; item.failed = false; }
        }
        return view(item);
      }
      if (match && expression.includes("'上传失败'")) { current = Number(match[1]); return { x: 5, y: 5 }; }
      if (match && expression.includes('scrollIntoView')) { current = Number(match[1]); return undefined; }
      return base.evaluate(tabId, expression);
    },
  };
}
const imageOptions = (session, extra = {}) => ({ sessionFactory: async () => session, sleep: async () => {}, random: () => 0, writeClipboard: async () => {}, ...extra });

test('知乎图片：粘贴后逐张选中失败占位并经图片入口原位上传', async () => {
  const session = fakeImageSession({ count: 2 });
  const logs = [];
  const result = await fillZhihuArticle({ ...zhihuInput(), html: imageHtml(2), imageCount: 2 }, imageOptions(session, { log: (m) => logs.push(m) }));
  assert.equal(result.state, 'filled');
  assert.deepEqual(session.log.map((file) => file.split('/').at(-1)), ['img01.png', 'img02.png']);
  assert.ok(logs.some((m) => m.includes('2 张图片已全部上传')));
  assert.ok(session.calls.filter(([m]) => m === 'DOM.setFileInputFiles').every(([, p]) => p.objectId === 'image-input'));
});

test('知乎图片：已选中不再点；上传失败点重新上传，最多两次', async () => {
  const already = fakeImageSession({ count: 1, focused: [0] });
  await fillZhihuArticle({ ...zhihuInput(), html: imageHtml(1), imageCount: 1 }, imageOptions(already));
  const firstUpload = already.calls.findIndex(([m]) => m === 'DOM.setFileInputFiles');
  const pasted = already.calls.findLastIndex(([m, p], i) => i < firstUpload && m === 'Input.dispatchKeyEvent' && p?.commands?.includes('paste'));
  assert.ok(pasted > 0);
  assert.equal(already.calls.slice(pasted, firstUpload).some(([m, p]) => m === 'Input.dispatchMouseEvent' && p.type === 'mousePressed'), false, '已选中的图片不应再点');
  const logs = [];
  const flaky = fakeImageSession({ count: 1, errors: { 0: 1 } });
  await fillZhihuArticle({ ...zhihuInput(), html: imageHtml(1), imageCount: 1 }, imageOptions(flaky, { log: (m) => logs.push(m) }));
  assert.ok(logs.some((m) => m.includes('已点击重新上传（第 1 次）')));
  const failedLogs = [];
  const partial = await fillZhihuArticle({ ...zhihuInput(), html: imageHtml(2), imageCount: 2 }, imageOptions(fakeImageSession({ count: 2, errors: { 0: 3 } }), { log: (m) => failedLogs.push(m) }));
  assert.equal(partial.state, 'filled');
  assert.equal(partial.failedImages.length, 1);
  assert.equal(partial.failedImages[0].imageNo, 1);
  assert.match(partial.message, /第 1 张/);
  assert.ok(failedLogs.some((m) => m.includes('已重试 2 次')));
});

test('知乎图片：粘贴后图片数量与定稿不一致即停止；失败占位不算成功', async () => {
  await assert.rejects(fillZhihuArticle({ ...zhihuInput(), html: imageHtml(2), imageCount: 2 }, imageOptions(fakeImageSession({ count: 2, figures: 1 }), { pasteSettleMs: -1 })), /与定稿 2 不一致/);
  const source = readFileSync(new URL('../server/browser/zhihu-article.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes('4f89913ab376925632be5823a038f938'), '失败占位指纹须参与判定');
});
