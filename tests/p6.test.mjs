import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import {
  articlePreflight,
  ensureArticleDefaults,
  findArticle,
  getArticlePublishDefaults,
  imageDimensions,
  listArticles,
  parseFinalMarkdown,
  removeDuplicateOpeningTitle,
  startArticleFill,
  updateArticlePublishDefaults,
} from '../server/articles.mjs';
import { wechatSummaryCount, fillWechatArticle } from '../server/browser/wechat-article.mjs';
import { scanWechatArticleFinalActions } from '../server/browser/vendor-guard.mjs';
import { createPublishHubServer } from '../server/app.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function temporary(t, prefix = 'pubhub-p6-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function png(width, height) {
  const buffer = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buffer, 0);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function articleFixture(t, options = {}) {
  const directory = temporary(t);
  const title = options.title || '离线文章标题';
  const htmlName = `${title}_排版_简洁.html`;
  const previewName = `${title}_预览.html`;
  const coverName = options.coverName || `${title}_公众号封面.png`;
  const html = options.html || `<h1>${title}</h1><section><p>摘要卡保留</p><img src="data:image/png;base64,AA=="></section>`;
  writeFileSync(join(directory, htmlName), html);
  writeFileSync(join(directory, previewName), `<main>预览 ${title}</main>`);
  writeFileSync(join(directory, coverName), png(options.width || 940, options.height || 400));
  const frontmatter = options.frontmatter || `---\ntitle: ${title}\nauthor: 更改作者\nstatus: 发布候选\nhtml: ${htmlName}\ncover: ${coverName}\n---\n> 摘要：这是一条离线摘要\n\n正文说明\n`;
  writeFileSync(join(directory, `${title}_终审稿.md`), frontmatter);
  return { directory, title, html, htmlName, previewName, coverName };
}

function database(t) {
  const directory = temporary(t, 'pubhub-p6-db-');
  const db = openDatabase(join(directory, 'p6.sqlite3'));
  t.after(() => db.close());
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  db.prepare("UPDATE accounts SET remote_id='demo-wechat-001',handle='示例作者',status='configured',login_required=0 WHERE id='ai-wechat-main'").run();
  ensureArticleDefaults(db);
  return db;
}

test('定稿三件套、封面优先级、摘要与状态均从临时来源识别', (t) => {
  const first = articleFixture(t);
  const articles = listArticles({ sourceDir: first.directory });
  assert.equal(articles.length, 1);
  assert.equal(articles[0].title, first.title);
  assert.equal(articles[0].summary, '这是一条离线摘要');
  assert.equal(articles[0].fillable, true);
  assert.equal(articles[0].htmlBytes, Buffer.byteLength(first.html));
  assert.equal(articles[0].inlineImageCount, 1);
  assert.equal(articles[0].cover.name, first.coverName);
  assert.deepEqual(imageDimensions(articles[0].coverPath), { width: 940, height: 400 });
  assert.equal(findArticle(articles[0].id, { sourceDir: first.directory }).previewPath.endsWith(first.previewName), true);
  assert.throws(() => findArticle('../outside', { sourceDir: first.directory }), /文章 ID 无效/);
  assert.equal(parseFinalMarkdown('---\nrelease_ready: true\n---\n> 摘要: 半角摘要').summary, '半角摘要');
});

test('同账号两次文章填写并发时第二次被共享锁拒绝', async (t) => {
  const article = articleFixture(t);
  const db = database(t);
  const id = listArticles({ sourceDir: article.directory })[0].id;
  let release;
  const waiting = new Promise((resolveWaiting) => { release = resolveWaiting; });
  let entered;
  const enteredPromise = new Promise((resolveEntered) => { entered = resolveEntered; });
  const fields = { title: article.title, author: '示例作者', summary: '摘要', reviewed: true };
  const first = startArticleFill(db, id, fields, { sourceDir: article.directory, fill: async () => { entered(); await waiting; return { message: '完成' }; } });
  await enteredPromise;
  await assert.rejects(startArticleFill(db, id, fields, { sourceDir: article.directory, fill: async () => ({}) }), /已有填写任务/);
  release();
  await first;
});

test('HTML 和封面同名回退取正确文件，越过来源目录的 frontmatter 被拒绝', (t) => {
  const directory = temporary(t);
  const title = '回退文章';
  writeFileSync(join(directory, `${title}_排版_旧.html`), '<p>旧</p>');
  writeFileSync(join(directory, `${title}_排版_新.html`), `<p>${title}</p>`);
  const old = new Date('2026-01-01T00:00:00Z');
  const fresh = new Date('2026-02-01T00:00:00Z');
  utimesSync(join(directory, `${title}_排版_旧.html`), old, old);
  utimesSync(join(directory, `${title}_排版_新.html`), fresh, fresh);
  // 封面按约定命名匹配：{终审稿前缀}_公众号封面.png，_vN 取最大，_待确认 不自动选，缩写名只列为疑似
  writeFileSync(join(directory, `${title}_公众号封面.png`), png(940, 400));
  writeFileSync(join(directory, `${title}_公众号封面_v2.jpg`), png(940, 400));
  writeFileSync(join(directory, `${title}_公众号封面_v3_待确认.png`), png(940, 400));
  writeFileSync(join(directory, `回退_公众号封面.png`), png(940, 400));
  writeFileSync(join(directory, `${title}_终审稿.md`), `---\ntitle: ${title}\nrelease_ready: true\n---\n> 摘要: 回退摘要`);
  const article = listArticles({ sourceDir: directory })[0];
  assert.equal(article.htmlPath.endsWith('_新.html'), true);
  assert.equal(article.coverPath.endsWith(`${title}_公众号封面_v2.jpg`), true);

  const outside = temporary(t, 'pubhub-p6-outside-');
  writeFileSync(join(outside, 'outside.html'), '<p>outside</p>');
  writeFileSync(join(directory, `${title}_终审稿.md`), `---\ntitle: ${title}\nstatus: 发布候选\nhtml: ../${outside.split('/').at(-1)}/outside.html\n---\n> 摘要: x`);
  assert.throws(() => listArticles({ sourceDir: directory }), /越过来源目录/);
});

test('去重复标题只删除第一个同名文字块，其余 HTML 字节保持不变', () => {
  const html = '<!--头注释--><section class="shell"><h1><span>离线　文章 标题</span></h1><blockquote>摘要卡</blockquote><p>正文 <b>不动</b></p></section>';
  const expected = '<!--头注释--><section class="shell"><blockquote>摘要卡</blockquote><p>正文 <b>不动</b></p></section>';
  const removed = removeDuplicateOpeningTitle(html, '离线文章标题');
  assert.equal(removed.removed, true);
  assert.equal(removed.html, expected);
  const different = removeDuplicateOpeningTitle(html, '另一个标题');
  assert.equal(different.removed, false);
  assert.equal(different.html, html);
  assert.equal(different.firstText, '离线 文章 标题');
});

test('预检覆盖摘要 120/121、封面比例 ±3% 与人工审核', () => {
  const base = {
    fillable: true, status: '发布候选', htmlPath: '/tmp/article.html', htmlBytes: 100,
    coverPath: '/tmp/cover.png', cover: { width: 2350, height: 1000, ratio: 2.35 },
    inlineImageCount: 2, titleMatched: true, firstText: '标题',
  };
  // articlePreflight 会读取 HTML，使用当前测试文件替换该字段。
  const directory = mkdtempSync(join(tmpdir(), 'pubhub-p6-preflight-'));
  const htmlPath = join(directory, 'article.html');
  writeFileSync(htmlPath, '<h1>标题</h1><p>正文</p>');
  const article = { ...base, htmlPath };
  const account = { remote_id: 'demo-wechat-001', handle: '示例作者' };
  const good = articlePreflight(article, { title: '标题', author: '示例作者', summary: '摘'.repeat(120), reviewed: true }, account);
  assert.equal(good.can_fill, true);
  const long = articlePreflight(article, { title: '标题', author: '示例作者', summary: '摘'.repeat(121), reviewed: true }, account);
  assert.equal(long.checks.find((item) => item.id === 'summary').status, 'fail');
  const edge = articlePreflight({ ...article, cover: { width: 2418, height: 1000, ratio: 2.418 } }, { title: '标题', author: '示例作者', summary: '摘要', reviewed: true }, account);
  assert.equal(edge.can_fill, true);
  const outside = articlePreflight({ ...article, cover: { width: 2423, height: 1000, ratio: 2.423 } }, { title: '标题', author: '示例作者', summary: '摘要', reviewed: true }, account);
  assert.equal(outside.checks.find((item) => item.id === 'cover').status, 'fail');
  rmSync(directory, { recursive: true, force: true });
});

test('公众号默认设置读写使用账号级记录并写日志', (t) => {
  const db = database(t);
  const initial = getArticlePublishDefaults(db);
  assert.equal(initial.author, '示例作者');
  assert.equal(initial.original.enabled, true);
  assert.equal(initial.original.quick_reprint, true);
  assert.equal(initial.reward.account, '示例作者');
  const updated = updateArticlePublishDefaults(db, {
    author: '更改作者', original: { enabled: true, author: '更改作者', quick_reprint: false, acknowledge: true },
    reward: { enabled: false, account: '更改作者' }, source_dir: '/tmp/articles-fixture',
  });
  assert.equal(updated.author, '更改作者');
  assert.equal(updated.original.quick_reprint, false);
  assert.equal(updated.reward.enabled, false);
  assert.equal(db.prepare("SELECT COUNT(*) count FROM logs WHERE action='wechat.article.defaults.updated'").get().count, 1);
});

function fakeWechatSession({ identity = 'demo-wechat-001', focus = true, pendingImages = false, trailing = [], originalAuthor = null, extraTabs = [], summaryShown = null } = {}) {
  const calls = [];
  const openTabs = [...extraTabs, { id: 1, url: 'https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=fake-token' }];
  let releases = 0;
  const session = {
    calls,
    async open(url) { const id = openTabs.length + 1; openTabs.push({ id, url }); return id; },
    async listTabs() { return openTabs.map((item) => ({ ...item })); },
    async getTab(id) { return openTabs.find((item) => item.id === id); },
    async command(tabId, method, params = {}) {
      calls.push({ tabId, method, params });
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') {
        releases += 1;
        if (releases === 1) openTabs.push({ id: 2, url: 'https://mp.weixin.qq.com/cgi-bin/appmsg_edit_v2?token=fake-token&type=77' });
      }
      if (method === 'Runtime.evaluate' && params.returnByValue === false) return { result: { objectId: 'fake-cover-input' } };
      return {};
    },
    async evaluate(_tabId, expression) {
      if (expression.includes('/120/')) return summaryShown;
      if (expression.includes('新的创作')) return { x: 300, y: 600, width: 40, height: 20 };
      if (expression.includes("innerText||''")) return 200;
      if (expression.includes('window.wx&&window.wx.data')) return { id: identity, name: '示例作者' };
      if (expression.includes('getBoundingClientRect')) return { x: 100, y: 120, width: 50, height: 30 };
      if (expression.includes('getSelection()')) return trailing.shift() || { empty: false };
      if (expression.includes('js_reward_author_uneditable')) return originalAuthor;
      if (expression.includes('document.activeElement')) return focus;
      if (expression.includes('const imgs=')) return { missing: false, count: 2, text: 100, pending: pendingImages ? 1 : 0 };
      if (expression.includes('coverCropConfirm')) return true;
      if (expression.includes('originalAcknowledge')) return true;
      if (expression.includes('document.querySelector')) return true;
      return true;
    },
  };
  return session;
}

function fillInput() {
  return {
    account: { id: 'ai-wechat-main', remote_id: 'demo-wechat-001' }, title: '离线标题', author: '示例作者', summary: '离线摘要',
    html: '<p>离线正文<img src="data:image/png;base64,AA=="></p>', coverPath: '/tmp/fake-cover.png',
    defaults: { original: { enabled: true, author: '示例作者', quick_reprint: true, acknowledge: true }, reward: { enabled: true, account: '示例作者' } },
  };
}

test('假 CDP 完整填写到 filled，所有鼠标动作均为 Input.dispatchMouseEvent', async () => {
  const session = fakeWechatSession();
  let clipboardWrites = 0;
  const steps = [];
  const result = await fillWechatArticle(fillInput(), {
    sessionFactory: async () => session, sleep: async () => {}, random: () => 0,
    writeClipboard: async (html) => { clipboardWrites += 1; assert.match(html, /离线正文/); },
    onStep: async (step) => steps.push(step), imagePollMs: 0,
  });
  assert.equal(result.state, 'filled');
  assert.equal(clipboardWrites, 1);
  assert.deepEqual(steps, ['opening', 'title', 'author', 'body', 'summary', 'cover', 'original', 'reward', 'complete']);
  assert.ok(session.calls.some((item) => item.method === 'Page.bringToFront'));
  assert.ok(session.calls.some((item) => item.method === 'DOM.setFileInputFiles'));
  assert.ok(session.calls.filter((item) => item.method === 'Input.dispatchMouseEvent').every((item) => ['mouseMoved', 'mousePressed', 'mouseReleased'].includes(item.params.type)));
  assert.ok(session.calls.filter((item) => item.method === 'Input.insertText').every((item) => item.params.text.length >= 1 && item.params.text.length <= 6));
  assert.ok(session.calls.some((item) => item.method === 'Input.dispatchKeyEvent' && item.params.commands?.includes('paste')));
});

test('末尾空行：光标在末尾空段落 → ← 回到上一段 → Delete 并掉空段落；不满足条件不删，碰到正文立即撤销', async () => {
  const keys = (session, command) => session.calls.filter((item) => item.method === 'Input.dispatchKeyEvent' && item.params.type === 'keyDown' && item.params.commands?.includes(command)).length;
  const run = async (trailing) => {
    const session = fakeWechatSession({ trailing });
    const logs = [];
    const result = await fillWechatArticle(fillInput(), { sessionFactory: async () => session, sleep: async () => {}, random: () => 0, writeClipboard: async () => {}, imagePollMs: 0, log: (line) => logs.push(line) });
    assert.equal(result.state, 'filled');
    return { session, logs };
  };
  const atEnd = { empty: true, caret: true, before: false, content: 10, imgs: 1, blocks: 2 };
  const moved = { ...atEnd, caret: false, before: true };
  const ok = await run([atEnd, moved, { empty: false, content: 10, imgs: 1, blocks: 1 }]);
  assert.equal(keys(ok.session, 'deleteForward'), 1);
  assert.equal(keys(ok.session, 'moveLeft'), 1);
  assert.equal(keys(ok.session, 'deleteBackward'), 0);
  assert.equal(keys(ok.session, 'undo'), 0);
  assert.ok(ok.logs.some((line) => line.includes('已删除正文末尾空行 1 处')));

  const noCaret = await run([{ ...atEnd, caret: false }]);
  assert.equal(keys(noCaret.session, 'deleteForward'), 0);
  assert.ok(noCaret.logs.some((line) => line.includes('光标不在该处')));

  const stuck = await run([atEnd, atEnd]);
  assert.equal(keys(stuck.session, 'deleteForward'), 0);
  assert.ok(stuck.logs.some((line) => line.includes('没能回到上一段末尾')));

  const ateText = await run([atEnd, moved, { empty: false, content: 9, imgs: 1, blocks: 1 }]);
  assert.equal(keys(ateText.session, 'undo'), 1);
  assert.ok(ateText.logs.some((line) => line.includes('已撤销')));

  const notMerged = await run([atEnd, moved, { ...atEnd, caret: false }]);
  assert.equal(keys(notMerged.session, 'undo'), 1);

  assert.equal(keys((await run([])).session, 'deleteForward'), 0);
});

test('原创作者不可编辑时只提示不输入，绝不往白名单框里打字', async () => {
  const session = fakeWechatSession({ originalAuthor: { value: '别人', editable: false } });
  const logs = [];
  await fillWechatArticle(fillInput(), { sessionFactory: async () => session, sleep: async () => {}, random: () => 0, writeClipboard: async () => {}, imagePollMs: 0, log: (line) => logs.push(line) });
  assert.ok(logs.some((line) => line.includes('请人工确认')));
  const typed = session.calls.filter((item) => item.method === 'Input.insertText').map((item) => item.params.text).join('');
  assert.equal(typed, '离线标题示例作者离线摘要');
});

test('自动保存后地址变成 appmsg_edit 的旧编辑页不会被当成后台首页', async () => {
  const session = fakeWechatSession({ extraTabs: [{ id: 9, url: 'https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit&action=edit&reprint_confirm=0&token=fake-token' }] });
  const result = await fillWechatArticle(fillInput(), { sessionFactory: async () => session, sleep: async () => {}, random: () => 0, writeClipboard: async () => {}, imagePollMs: 0 });
  assert.equal(result.state, 'filled');
  assert.equal(session.calls.find((item) => item.method === 'Page.bringToFront').tabId, 1);
  assert.ok(!session.calls.some((item) => item.tabId === 9 && item.method === 'Input.dispatchMouseEvent'));
});

test('摘要输完按 End 让页面重新计数；内容丢字则停止', async () => {
  assert.equal(wechatSummaryCount('有人 DemoTool。'), 3 + 0.5 * 9);
  const base = { sessionFactory: null, sleep: async () => {}, random: () => 0, writeClipboard: async () => {}, imagePollMs: 0 };
  const okSession = fakeWechatSession({ summaryShown: { count: 4, value: '离线摘要' } });
  const logs = [];
  await fillWechatArticle(fillInput(), { ...base, sessionFactory: async () => okSession, log: (line) => logs.push(line) });
  assert.ok(logs.some((line) => line.includes('摘要已填写：计数 4/120')));
  assert.ok(okSession.calls.some((item) => item.params.key === 'End' && item.params.type === 'keyUp'));
  await assert.rejects(fillWechatArticle(fillInput(), { ...base, sessionFactory: async () => fakeWechatSession({ summaryShown: { count: 2, value: '离线' } }) }), /丢字/);
});

test('图片数没达到定稿数量时不算转存完成', async () => {
  const many = { ...fillInput(), html: '<p>a<img src="data:,1"><img src="data:,2"><img src="data:,3"></p>' };
  await assert.rejects(fillWechatArticle(many, {
    sessionFactory: async () => fakeWechatSession(), sleep: async () => {}, random: () => 0, writeClipboard: async () => {}, imageTimeoutMs: 0, imagePollMs: 0,
  }), /图片未全部转存/);
});

test('焦点失败、图片超时与账号身份不符都会立即停止', async () => {
  await assert.rejects(fillWechatArticle(fillInput(), {
    sessionFactory: async () => fakeWechatSession({ focus: false }), sleep: async () => {}, random: () => 0, writeClipboard: async () => {},
  }), /焦点核验失败/);
  await assert.rejects(fillWechatArticle(fillInput(), {
    sessionFactory: async () => fakeWechatSession({ pendingImages: true }), sleep: async () => {}, random: () => 0,
    writeClipboard: async () => {}, imageTimeoutMs: 0, imagePollMs: 0,
  }), /图片未全部转存/);
  await assert.rejects(fillWechatArticle(fillInput(), {
    sessionFactory: async () => fakeWechatSession({ identity: 'other' }), sleep: async () => {}, random: () => 0, writeClipboard: async () => {},
  }), /账号身份不符/);
});

test('文章填写任务保存进度、去重后的 HTML 与失败步骤，不会自动重试', async (t) => {
  const fixture = articleFixture(t);
  const db = database(t);
  let received;
  const article = listArticles({ sourceDir: fixture.directory })[0];
  const success = await startArticleFill(db, article.id, { title: fixture.title, author: '示例作者', summary: '摘要', reviewed: true }, {
    sourceDir: fixture.directory,
    fill: async (input, options) => { received = input; await options.onStep('body', '正文与图片转存'); return { state: 'filled', message: '已填好', clipboardNotice: '剪贴板已覆盖' }; },
  });
  assert.equal(success.state, 'filled');
  assert.equal(received.html.startsWith(`<h1>${fixture.title}</h1>`), false);
  assert.match(received.html, /摘要卡保留/);
  assert.equal(db.prepare('SELECT state FROM article_fill_tasks WHERE id=?').get(success.task_id).state, 'filled');

  await assert.rejects(startArticleFill(db, article.id, { title: fixture.title, author: '示例作者', summary: '摘要', reviewed: true }, {
    sourceDir: fixture.directory,
    fill: async (_input, options) => { await options.onStep('cover', '封面'); const error = new Error('封面入口失效'); error.step = 'cover'; throw error; },
  }), /封面入口失效/);
  const failed = db.prepare("SELECT * FROM article_fill_tasks WHERE state='failed' ORDER BY id DESC LIMIT 1").get();
  assert.equal(failed.step, 'cover');
  assert.equal(db.prepare("SELECT COUNT(*) count FROM article_fill_tasks WHERE state='uploading'").get().count, 0);
});

test('公众号文章静态扫描拒绝最终动作、页面点击与非白名单弹窗确认', () => {
  assert.deepEqual(scanWechatArticleFinalActions(), []);
  assert.ok(scanWechatArticleFinalActions("button.click(); // 发表").length > 0);
  assert.ok(scanWechatArticleFinalActions("await page.mouse.click(1, 2)").length > 0);
  assert.ok(scanWechatArticleFinalActions("await cdpClick(session, tabId, '#js_submit', options); // 发表").length > 0);
  assert.ok(scanWechatArticleFinalActions('await cdpClick(session, tabId, SELECTORS.originalConfirm, options);').length > 0);
  assert.deepEqual(scanWechatArticleFinalActions('await cdpClick(session, tabId, SELECTORS.originalConfirm, options); // ARTICLE_CLICK_WHITELIST original-confirm'), []);
});

test('文章列表和预览接口需要口令，预览带 sandbox CSP', async (t) => {
  const fixture = articleFixture(t);
  const db = database(t);
  const server = createPublishHubServer({ db, key: 'p6-local-key', dist: temporary(t, 'pubhub-p6-dist-'), articleOptions: { sourceDir: fixture.directory } });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const port = server.address().port;
  const unauthorized = await fetch(`http://127.0.0.1:${port}/api/articles?account=ai-wechat-main`);
  assert.equal(unauthorized.status, 401);
  const listResponse = await fetch(`http://127.0.0.1:${port}/api/articles?account=ai-wechat-main&key=p6-local-key`);
  assert.equal(listResponse.status, 200);
  const articles = await listResponse.json();
  assert.equal(articles.length, 1);
  const preview = await fetch(`http://127.0.0.1:${port}/api/articles/${articles[0].id}/preview?key=p6-local-key`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-security-policy'), 'sandbox');
  assert.match(await preview.text(), /预览/);
});

test('终审稿「# 标题」后的摘要行可提取；排版页与预览页同时修改时不会选中预览页', (t) => {
  const directory = temporary(t);
  const title = '同时修改文章';
  writeFileSync(join(directory, `${title}_排版_Notion极简.html`), `<p>${title}</p><p>正文</p>`);
  writeFileSync(join(directory, `${title}_排版_Notion极简_预览.html`), '<main>点右侧按钮复制正文</main>');
  const same = new Date('2026-03-01T00:00:00Z');
  utimesSync(join(directory, `${title}_排版_Notion极简.html`), same, same);
  utimesSync(join(directory, `${title}_排版_Notion极简_预览.html`), same, same);
  writeFileSync(join(directory, `${title}_终审稿.md`), `---\ntitle: ${title}\nstatus: 发布候选\n---\n\n# ${title}\n\n> 摘要：标题之后的摘要\n\n正文`);
  const article = listArticles({ sourceDir: directory })[0];
  assert.equal(article.htmlPath.endsWith('_排版_Notion极简.html'), true);
  assert.equal(article.previewPath.endsWith('_预览.html'), true);
  assert.equal(article.summary, '标题之后的摘要');
});
