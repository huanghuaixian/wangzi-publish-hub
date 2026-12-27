import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import { createPublishHubServer } from '../server/app.mjs';
import {
  applyBrowserProfiles,
  getBrowserMode,
  isSharedProfilePath,
  resolveBrowserProfiles,
  setBrowserMode,
  summarizeBrowserGroups,
} from '../server/browser/profiles.mjs';
import {
  acquireAccountLock,
  hasActiveBrowserLock,
  releaseAccountLock,
  resetAccountLocksForTests,
} from '../server/browser/account-lock.mjs';
import { chromeProfileDisplayName, LocalCdpClient } from '../server/browser/chrome.mjs';
import {
  batchCheckGroupAccounts,
  fillApprovedJob,
  focusFilledJob,
  openGroupLoginTabs,
  resetBrowserLocksForTests,
} from '../server/browser/fill.mjs';
import { approvalHashForJob, approveJob } from '../server/publishing.mjs';
import { runRegisteredCollectors } from '../server/collectors/index.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function tempEnv(t, prefix = 'pubhub-shared-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const db = openDatabase(join(dir, 'test.sqlite3'));
  t.after(() => {
    resetBrowserLocksForTests();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db };
}

const makeAccount = (id, business_id, platform, extra = {}) => ({
  id,
  business_id,
  platform,
  handle: `${platform}-${id}`,
  driver: 'browser',
  chrome_profile: null,
  cdp_port: null,
  ...extra,
});

test('共享模式按业务线默认合并（含 ai-facebook-main），支持单账号 isolated 与自定义子组', () => {
  const root = '/tmp/pubhub-shared-root';
  const rows = resolveBrowserProfiles([
    makeAccount('ai-douyin-main', 'ai_media', 'douyin', { cdp_port: 9341 }),
    makeAccount('ai-bilibili-main', 'ai_media', 'bilibili', { cdp_port: 9342 }),
    makeAccount('ai-facebook-main', 'ai_media', 'facebook', { driver: 'api', cdp_port: null }),
    makeAccount('trade-tiktok-main', 'trade', 'tiktok', { cdp_port: 9351 }),
    makeAccount('trade-linkedin-main', 'trade', 'linkedin', { cdp_port: 9352 }),
    makeAccount('ai-x-main', 'ai_media', 'x', { browser_group: 'overseas', cdp_port: 9362 }),
    makeAccount('ai-zhihu-main', 'ai_media', 'zhihu', { browser_group: 'isolated', cdp_port: 9346 }),
  ], { root, mode: 'shared' });

  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId['ai-douyin-main'].cdp_port, 9401);
  assert.equal(byId['ai-bilibili-main'].cdp_port, 9401);
  assert.equal(byId['ai-facebook-main'].cdp_port, 9401);
  assert.equal(byId['ai-douyin-main'].chrome_profile, byId['ai-bilibili-main'].chrome_profile);
  assert.equal(byId['ai-facebook-main'].chrome_profile, byId['ai-douyin-main'].chrome_profile);
  assert.match(byId['ai-douyin-main'].chrome_profile, /shared-ai_media$/);
  assert.equal(byId['ai-douyin-main'].browser_shared, true);

  assert.equal(byId['trade-tiktok-main'].cdp_port, 9402);
  assert.equal(byId['trade-linkedin-main'].cdp_port, 9402);
  assert.equal(byId['trade-tiktok-main'].chrome_profile, byId['trade-linkedin-main'].chrome_profile);
  assert.match(byId['trade-tiktok-main'].chrome_profile, /shared-trade$/);

  assert.match(byId['ai-x-main'].chrome_profile, /shared-ai_media-overseas$/);
  assert.notEqual(byId['ai-x-main'].cdp_port, 9401);
  assert.notEqual(byId['ai-x-main'].cdp_port, 9402);
  assert.equal(byId['ai-x-main'].browser_shared, true);

  assert.equal(byId['ai-zhihu-main'].browser_shared, false);
  assert.equal(byId['ai-zhihu-main'].cdp_port, 9346);
  assert.match(byId['ai-zhihu-main'].chrome_profile, /ai-zhihu-main$/);
});

test('双硬约束拦截：禁止跨业务线共享、禁止同共享浏览器同平台双号、拒绝非法分组名', () => {
  assert.throws(
    () => resolveBrowserProfiles([
      makeAccount('ai-douyin-1', 'ai_media', 'douyin'),
      makeAccount('ai-douyin-2', 'ai_media', 'douyin'),
    ], { root: '/tmp/pubhub-shared-conflict', mode: 'shared' }),
    /同平台多个账号/,
  );

  assert.throws(
    () => resolveBrowserProfiles([
      makeAccount('ai-douyin-1', 'ai_media', 'douyin', { browser_group: 'bad/name' }),
    ], { root: '/tmp/pubhub-shared-conflict', mode: 'shared' }),
    /浏览器分组名无效/,
  );

  // 验证独立账号占 9401 时，共享组自动顺延避让，绝不跨业务线冲突
  const avoided = resolveBrowserProfiles([
    makeAccount('ai-douyin-1', 'ai_media', 'douyin'),
    makeAccount('trade-tiktok-1', 'trade', 'tiktok', { browser_group: 'isolated', isolated_cdp_port: 9401, cdp_port: 9401 }),
  ], { root: '/tmp/pubhub-shared-conflict', mode: 'shared' });
  assert.notEqual(avoided[0].cdp_port, avoided[1].cdp_port);

  // 显式企图让另一业务线独立账号指向 shared-ai_media 目录时拦截跨业务线共享
  assert.throws(
    () => resolveBrowserProfiles([
      makeAccount('ai-douyin-1', 'ai_media', 'douyin'),
      makeAccount('trade-tiktok-1', 'trade', 'tiktok', {
        browser_group: 'isolated',
        isolated_chrome_profile: 'data/chrome-profiles/shared-ai_media',
        isolated_cdp_port: 9351,
      }),
    ], { root: '/tmp/pubhub-shared-conflict', mode: 'shared' }),
    /业务线隔离/,
  );
});

test('Chrome Profile 窗口名称：共享模式显示业务线统一浏览器，独立模式保持平台与账号名（含 CSDN）', () => {
  assert.equal(chromeProfileDisplayName({
    business_id: 'ai_media',
    platform: 'douyin',
    handle: '主号',
    chrome_profile: '/tmp/data/chrome-profiles/shared-ai_media',
    browser_shared: true,
  }), 'AI自媒体 · 统一浏览器');

  assert.equal(chromeProfileDisplayName({
    business_id: 'trade',
    platform: 'tiktok',
    handle: '海外号',
    chrome_profile: '/tmp/data/chrome-profiles/shared-trade',
  }), '外贸 · 统一浏览器');

  assert.equal(chromeProfileDisplayName({
    business_id: 'ai_media',
    platform: 'x',
    handle: '海外 X',
    chrome_profile: '/tmp/data/chrome-profiles/shared-ai_media-overseas',
  }), 'AI自媒体 · overseas 浏览器');

  assert.equal(chromeProfileDisplayName({
    business_id: 'ai_media',
    platform: 'csdn',
    handle: '技术博客',
    chrome_profile: '/tmp/data/chrome-profiles/ai-csdn-main',
    browser_shared: false,
  }), 'CSDN · 技术博客');
});

test('shared 与 isolated 无损来回切换，保留旧目录不删，且 syncAccounts 不冲掉旧独立端口', (t) => {
  const { dir, db } = tempEnv(t, 'pubhub-switch-');
  const oldDir = join(dir, 'legacy-douyin');
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, 'marker.txt'), 'keep-me');

  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  db.prepare('UPDATE accounts SET isolated_chrome_profile = ?, isolated_cdp_port = 9399 WHERE id = ?').run(oldDir, 'ai-facebook-main');
  // 再次同步 accounts.example.json（其中 ai-facebook-main 的 cdp_port 为 null），不应冲掉已保存的 isolated_cdp_port
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  assert.equal(db.prepare('SELECT isolated_cdp_port FROM accounts WHERE id = ?').get('ai-facebook-main').isolated_cdp_port, 9399);
  assert.equal(db.prepare('SELECT isolated_chrome_profile FROM accounts WHERE id = ?').get('ai-facebook-main').isolated_chrome_profile, oldDir);

  assert.equal(getBrowserMode(db), 'shared');
  applyBrowserProfiles(db, { root: dir });
  const sharedDouyin = db.prepare('SELECT chrome_profile, cdp_port FROM accounts WHERE id = ?').get('ai-douyin-main');
  const sharedFb = db.prepare('SELECT chrome_profile, cdp_port FROM accounts WHERE id = ?').get('ai-facebook-main');
  assert.equal(sharedDouyin.cdp_port, 9401);
  assert.equal(sharedFb.cdp_port, 9401);
  assert.equal(isSharedProfilePath(sharedDouyin.chrome_profile), true);

  const isoResult = setBrowserMode(db, 'isolated', { root: dir });
  assert.equal(isoResult.mode, 'isolated');
  assert.equal(db.prepare('SELECT cdp_port FROM accounts WHERE id = ?').get('ai-douyin-main').cdp_port, 9341);
  assert.equal(db.prepare('SELECT cdp_port, chrome_profile FROM accounts WHERE id = ?').get('ai-facebook-main').cdp_port, 9399);
  assert.equal(db.prepare('SELECT chrome_profile FROM accounts WHERE id = ?').get('ai-facebook-main').chrome_profile, oldDir);
  assert.equal(existsSync(join(oldDir, 'marker.txt')), true);

  const backShared = setBrowserMode(db, 'shared', { root: dir });
  assert.equal(backShared.mode, 'shared');
  assert.equal(db.prepare('SELECT cdp_port FROM accounts WHERE id = ?').get('ai-douyin-main').cdp_port, 9401);
  assert.ok(summarizeBrowserGroups(db).some((g) => g.business_id === 'ai_media' && g.browser_shared && g.cdp_port === 9401));
});

test('浏览器实例互斥锁：内存锁、DB uploading 锁、跨业务线互不阻塞、纯 API 不阻断切模式、采集遇忙跳过', async (t) => {
  const { dir, db } = tempEnv(t, 'pubhub-lock-');
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  applyBrowserProfiles(db, { root: dir });

  // 1. 内存锁：同一共享浏览器的两账号互斥，跨业务线不互斥
  acquireAccountLock(db, 'ai-douyin-main');
  assert.throws(() => acquireAccountLock(db, 'ai-bilibili-main'), /当前共享浏览器正忙.*抖音/);
  assert.throws(() => setBrowserMode(db, 'isolated', { root: dir }), /当前有浏览器任务正在进行/);
  // 不同业务线的共享浏览器互不阻塞
  acquireAccountLock(db, 'trade-tiktok-main');
  releaseAccountLock('trade-tiktok-main');

  // 2. 采集器遇同浏览器忙锁时干净跳过，不改登录状态
  db.prepare("UPDATE accounts SET remote_id = 'uid-bili', status = 'configured', login_required = 0 WHERE id = 'ai-bilibili-main'").run();
  const collectSkipped = await runRegisteredCollectors(db, { type: 'account', value: 'ai-bilibili-main' }, {
    browserSessionFactory: async () => { throw new Error('不应打开浏览器'); },
  });
  assert.equal(collectSkipped.length, 1);
  assert.equal(collectSkipped[0].status, 'skipped');
  assert.match(collectSkipped[0].message, /当前共享浏览器正忙/);
  assert.equal(db.prepare('SELECT status FROM accounts WHERE id = ?').get('ai-bilibili-main').status, 'configured');
  releaseAccountLock('ai-douyin-main');

  // 3. 数据库 jobs.state='uploading' 阻塞同共享浏览器其他账号
  const aiAsset = Number(db.prepare("INSERT INTO assets (business_id,sha256,path,title) VALUES ('ai_media','sha-lock-ai','/tmp/a.mp4','A')").run().lastInsertRowid);
  db.prepare("INSERT INTO projects (id,business_id,asset_id,title) VALUES ('P-LOCK-AI','ai_media',?,'A')").run(aiAsset);
  const aiJob = Number(db.prepare("INSERT INTO jobs (project_id,account_id,asset_id,state) VALUES ('P-LOCK-AI','ai-douyin-main',?,'uploading')").run(aiAsset).lastInsertRowid);
  assert.equal(hasActiveBrowserLock(db), true);
  assert.throws(() => acquireAccountLock(db, 'ai-xhs-main'), /当前共享浏览器正忙.*抖音/);
  db.prepare("UPDATE jobs SET state = 'filled' WHERE id = ?").run(aiJob);

  // 4. 数据库 article_fill_tasks.state='uploading' 阻塞同共享浏览器其他账号
  const taskId = Number(db.prepare("INSERT INTO article_fill_tasks (article_id,account_id,title,state,step,fields_json,platform) VALUES ('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','ai-wechat-main','测试文章','uploading','body','{}','wechat_mp')").run().lastInsertRowid);
  assert.equal(hasActiveBrowserLock(db), true);
  assert.throws(() => acquireAccountLock(db, 'ai-zhihu-main'), /当前共享浏览器正忙.*公众号/);
  db.prepare("UPDATE article_fill_tasks SET state = 'filled' WHERE id = ?").run(taskId);

  // 5. 纯 API 账号 uploading 不应阻塞浏览器模式切换
  const tradeAsset = Number(db.prepare("INSERT INTO assets (business_id,sha256,path,title) VALUES ('trade','sha-lock-trade','/tmp/t.mp4','T')").run().lastInsertRowid);
  db.prepare("INSERT INTO projects (id,business_id,asset_id,title) VALUES ('P-LOCK-TR','trade',?,'T')").run(tradeAsset);
  db.prepare("INSERT INTO jobs (project_id,account_id,asset_id,state) VALUES ('P-LOCK-TR','trade-youtube-main',?,'uploading')").run(tradeAsset);
  assert.equal(hasActiveBrowserLock(db), false);
});

test('LocalCdpClient 与 focusFilledJob 记录并使用真实 targetId 精准激活标签页（并保留无 targetId 回退）', async (t) => {
  const { dir, db } = tempEnv(t, 'pubhub-focus-');
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  applyBrowserProfiles(db, { root: dir });
  db.prepare("UPDATE accounts SET remote_id = 'uid-dy', status = 'configured', login_required = 0 WHERE id = 'ai-douyin-main'").run();

  const videoPath = join(dir, 'demo.mp4');
  writeFileSync(videoPath, 'video-bytes');
  const sha = 'b'.repeat(64);
  const assetId = Number(db.prepare("INSERT INTO assets (business_id,sha256,path,title,duration,width,height,faststart) VALUES ('ai_media',?,?, '演示', 30, 1080, 1920, 1)").run(sha, videoPath).lastInsertRowid);
  db.prepare("INSERT INTO projects (id,business_id,asset_id,title) VALUES ('P-FOCUS','ai_media',?,'演示')").run(assetId);
  const jobId = Number(db.prepare("INSERT INTO jobs (project_id,account_id,asset_id,copy_json,state) VALUES ('P-FOCUS','ai-douyin-main',?,'{\"title\":\"标题\"}','draft')").run(assetId).lastInsertRowid);
  db.prepare("UPDATE jobs SET state = 'ready', checks_json = ?, preflight_hash = ? WHERE id = ?")
    .run(JSON.stringify([{ id: 'ok', status: 'pass' }]), approvalHashForJob(db, jobId), jobId);
  approveJob(db, jobId, { code: '2468', expectedCode: '2468' });

  let nextId = 100;
  const targetMap = new Map();
  const focused = [];
  const sessionFactory = async () => ({
    open: async (url) => {
      const id = ++nextId;
      targetMap.set(id, `TARGET-${id}`);
      return id;
    },
    getTargetId: (id) => targetMap.get(id) || null,
    evaluate: async () => true,
    run: async (fn) => fn(),
    focus: async (id) => { focused.push(id); },
    tabs: async () => [
      { id: 1, targetId: 'TARGET-OTHER-DOUYIN', url: 'https://creator.douyin.com/creator-micro/content/upload' },
      { id: 2, targetId: targetMap.get(nextId), url: 'https://creator.douyin.com/creator-micro/content/upload' },
      { id: 3, targetId: 'TARGET-BILI', url: 'https://member.bilibili.com/platform/upload/video/frame' },
    ],
    closeTab: async () => {},
    close: () => {},
  });

  await fillApprovedJob(db, jobId, {
    sha256File: async () => sha,
    sessionFactory,
    readIdentity: async () => ({ id: 'uid-dy', name: '抖音主号' }),
    loadAdapter: async () => ({ upload: 'https://creator.douyin.com/creator-micro/content/upload', ready: 'true', fill: async () => {} }),
    loadBjTime: async () => (v) => v,
  });

  const focusedResult = await focusFilledJob(jobId, { sessionFactory });
  assert.equal(focusedResult.tabId, 2);
  assert.deepEqual(focused, [2]);

  // 目标标签已手动关闭时，不误跳到同域名的其他草稿标签
  await assert.rejects(
    focusFilledJob(jobId, {
      sessionFactory: async () => ({
        tabs: async () => [{ id: 1, targetId: 'TARGET-OTHER-DOUYIN', url: 'https://creator.douyin.com/creator-micro/content/upload' }],
        focus: async () => {},
        close: () => {},
      }),
    }),
    /没有找到保留的填写页/,
  );

  // LocalCdpClient 单元测试：createTab 与 getTargetId 返回真实 targetId
  const client = new LocalCdpClient('ws://127.0.0.1:9401/devtools/browser/test');
  client.command = async (method, params) => {
    if (method === 'Target.createTarget') return { targetId: 'CDP-TID-99' };
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: 'https://example.invalid', title: 'demo' } };
    return {};
  };
  const created = await client.createTab({ url: 'https://example.invalid' });
  assert.equal(created.targetId, 'CDP-TID-99');
  assert.equal(client.getTargetId(created.id), 'CDP-TID-99');
  assert.equal((await client.getTab(created.id)).targetId, 'CDP-TID-99');
});

test('HTTP API 集成：401 口令拦截、浏览器模式切换（含 409 忙锁）、一键打开登录页与批量体检', async (t) => {
  const { dir, db } = tempEnv(t, 'pubhub-http-');
  const dist = join(dir, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>ok</title>');

  const openedUrls = [];
  const server = createPublishHubServer({
    db,
    key: 'secret-key',
    dist,
    profileRoot: dir,
    browserOptions: {
      sessionFactory: async (account) => ({
        open: async (url) => {
          openedUrls.push({ accountId: account.id, port: account.cdp_port, url });
          return openedUrls.length;
        },
        evaluate: async () => false,
        closeTab: async () => {},
        close: () => {},
      }),
      loadAdapter: async () => ({ url: 'https://example.invalid/upload', ready: 'false' }),
      readIdentity: async () => null,
      sleep: async () => {},
      timeoutMs: 0,
      identityTimeoutMs: 0,
    },
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { Authorization: 'Bearer secret-key', 'Content-Type': 'application/json' };

  // 1. 401 无口令拦截
  for (const [method, path] of [
    ['GET', '/api/settings/browser-mode'],
    ['PUT', '/api/settings/browser-mode'],
    ['POST', '/api/accounts/group-login'],
    ['POST', '/api/accounts/group-check'],
  ]) {
    const res = await fetch(`${base}${path}`, { method });
    assert.equal(res.status, 401, `${method} ${path} 必须 401`);
  }

  // 2. GET /api/settings/browser-mode & GET /api/accounts
  const modeRes = await (await fetch(`${base}/api/settings/browser-mode`, { headers: auth })).json();
  assert.equal(modeRes.mode, 'shared');
  const accountsRes = await (await fetch(`${base}/api/accounts?business=ai_media`, { headers: auth })).json();
  const douyin = accountsRes.find((a) => a.id === 'ai-douyin-main');
  assert.equal(douyin.cdp_port, 9401);
  assert.equal(douyin.browser_shared, true);
  assert.equal(douyin.browser_mode, 'shared');

  // 3. 忙锁下 PUT /api/settings/browser-mode 返回 409
  acquireAccountLock(db, 'ai-douyin-main');
  const busyRes = await fetch(`${base}/api/settings/browser-mode`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'isolated' }),
  });
  assert.equal(busyRes.status, 409);
  releaseAccountLock('ai-douyin-main');

  // 4. 空闲时切换 isolated 再切回 shared
  const isoRes = await fetch(`${base}/api/settings/browser-mode`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'isolated' }),
  });
  assert.equal(isoRes.status, 200);
  assert.equal((await isoRes.json()).mode, 'isolated');
  const backRes = await fetch(`${base}/api/settings/browser-mode`, {
    method: 'PUT', headers: auth, body: JSON.stringify({ mode: 'shared' }),
  });
  assert.equal(backRes.status, 200);
  assert.equal((await backRes.json()).mode, 'shared');

  // 5. POST /api/accounts/group-login：在同一共享端口 9401 打开多个平台登录页
  const loginRes = await fetch(`${base}/api/accounts/group-login`, {
    method: 'POST', headers: auth, body: JSON.stringify({ businessId: 'ai_media', accountIds: ['ai-douyin-main', 'ai-bilibili-main', 'ai-csdn-main'] }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.equal(loginBody.opened.length, 3);
  assert.equal(loginBody.failed.length, 0);
  assert.ok(openedUrls.every((item) => item.port === 9401));

  // 6. POST /api/accounts/group-check：按顺序批量体检（含 ai-facebook-main）
  const checkRes = await fetch(`${base}/api/accounts/group-check`, {
    method: 'POST', headers: auth, body: JSON.stringify({ businessId: 'ai_media', accountIds: ['ai-douyin-main', 'ai-facebook-main'] }),
  });
  assert.equal(checkRes.status, 200);
  const checkBody = await checkRes.json();
  assert.equal(checkBody.results.length, 2);
  assert.equal(checkBody.checked, 2);
  assert.equal(checkBody.failed, 0);
});
