import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../server/db.mjs';
import { chromeArguments } from '../server/browser/chrome.mjs';
import { ensureBrowserProfiles, resolveBrowserProfiles } from '../server/browser/profiles.mjs';
import { chromeShim, createFakeChromeClient, withChromeClient } from '../server/browser/shim.mjs';
import { assertBoundIdentity, confirmIdentityBinding, stageIdentity } from '../server/browser/identity.mjs';
import { fillApprovedJob, focusFilledJob, healthCheckAccount, recoverInterruptedFills, resetBrowserLocksForTests, syncPublishedJob, validateManualPermalink } from '../server/browser/fill.mjs';
import { scanFinalPublishClicks, verifyVendorManifest, VENDOR_ROOT } from '../server/browser/vendor-guard.mjs';
import { runRegisteredCollectors } from '../server/collectors/index.mjs';
import { approvalHashForJob } from '../server/publishing.mjs';
import { loadBjTime } from '../server/browser/adapters.mjs';
import { PLATFORMS, validate } from '../vendor/maitian-publisher/lib/bundle.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function database(t) {
  const dir = mkdtempSync(resolve(tmpdir(), 'publish-hub-p2-'));
  const db = openDatabase(resolve(dir, 'test.sqlite3'));
  t.after(() => db.close());
  return { db, dir };
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function browserFixture(t, platform = 'douyin', options = {}) {
  const { db, dir } = database(t);
  const accountId = options.accountId || `ai-${platform}-test`;
  const remoteId = options.remoteId === undefined ? `${platform}-uid` : options.remoteId;
  db.prepare(`INSERT INTO accounts
    (id,business_id,platform,handle,remote_id,driver,chrome_profile,cdp_port,status,login_required,demo)
    VALUES (?,'ai_media',?,?,?,'browser',?,9341,?,0,0)`)
    .run(accountId, platform, `${platform}测试号`, remoteId, resolve(dir, 'profile'), options.accountStatus || 'configured');
  const video = resolve(dir, `${platform}.mp4`);
  writeFileSync(video, 'offline-video-fixture');
  const sha256 = digest('offline-video-fixture');
  const assetId = Number(db.prepare(`INSERT INTO assets
    (business_id,sha256,path,title,duration,width,height,fps,vcodec,acodec,size,faststart,demo)
    VALUES ('ai_media',?,?,?,10,1080,1920,30,'h264','aac',21,1,0)`)
    .run(sha256, video, `${platform}素材`).lastInsertRowid);
  const coverSet = { '3x4': resolve(dir, '3x4.jpg'), '4x3': resolve(dir, '4x3.jpg'), '16x9': resolve(dir, '16x9.jpg') };
  const versionId = Number(db.prepare(`INSERT INTO asset_versions (asset_id,version,path,cover_set,demo) VALUES (?,'v1',?,?,0)`)
    .run(assetId, video, JSON.stringify(coverSet)).lastInsertRowid);
  const projectId = `${platform}-p2-${Math.random().toString(16).slice(2, 8)}`;
  db.prepare(`INSERT INTO projects (id,business_id,asset_id,title,planned_at,demo) VALUES (?,'ai_media',?,?,?,0)`)
    .run(projectId, assetId, `${platform}标题`, options.plannedAt || '2026-12-01T10:00:00+08:00');
  const copies = {
    douyin: { title: '离线测试标题', body: '离线测试正文', topics: ['测试'], human_reviewed: true },
    bilibili: { title: '离线测试标题', desc: '离线测试简介', tags: ['测试'], human_reviewed: true },
    xhs: { title: '离线测试', body: '离线测试正文', topics: ['测试'], human_reviewed: true },
    channels: { shortTitle: '离线测试短标题', body: '离线测试正文', topics: ['测试'], human_reviewed: true },
  };
  const jobId = Number(db.prepare(`INSERT INTO jobs
    (project_id,account_id,asset_id,asset_version_id,copy_json,scheduled_at,state,approval_hash,demo)
    VALUES (?,?,?,?,?,?,?,? ,0)`)
    .run(projectId, accountId, assetId, versionId, JSON.stringify(copies[platform]), options.plannedAt || null,
      options.state || 'approved', null).lastInsertRowid);
  if ((options.state || 'approved') === 'approved') db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(approvalHashForJob(db, jobId), jobId);
  return { db, dir, accountId, remoteId, assetId, versionId, projectId, jobId, video, sha256, copy: copies[platform] };
}

test('填写前批准哈希失效会退回草稿且不打开标签', async (t) => {
  const fixture = browserFixture(t, 'douyin');
  fixture.db.prepare("UPDATE projects SET planned_at='2026-12-02T10:00:00+08:00' WHERE id=?").run(fixture.projectId);
  let sessions = 0;
  await assert.rejects(fillApprovedJob(fixture.db, fixture.jobId, { sessionFactory: async () => { sessions += 1; return fakeSession(); } }), /批准已失效/);
  assert.equal(sessions, 0);
  assert.equal(fixture.db.prepare('SELECT state FROM jobs WHERE id=?').get(fixture.jobId).state, 'draft');
});

test('规范化计划时间交给 vendor 后保持原北京时间', async () => {
  const bjTime = await loadBjTime();
  const value = bjTime('2026-11-30T20:00+08:00');
  assert.deepEqual({ y: value.y, m: value.m, d: value.d, hh: value.hh, mm: value.mm }, { y: 2026, m: 11, d: 30, hh: 20, mm: 0 });
});

function fakeSession(rendered = true) {
  let tab = 0;
  return {
    opened: [],
    async open(url) { this.opened.push(url); return ++tab; },
    async evaluate(_tabId, expression) { return typeof rendered === 'function' ? rendered(expression) : rendered; },
    async run(action) { return action(); },
    async focus() {},
  };
}

function cleanupSession(rendered = true) {
  let tab = 0;
  return {
    opened: [], closed: [], closeCount: 0,
    async open(url) { this.opened.push(url); return ++tab; },
    async evaluate(_tabId, expression) { return typeof rendered === 'function' ? rendered(expression) : rendered; },
    async run(action) { return action(); }, async focus() {},
    async closeTab(id) { this.closed.push(id); }, close() { this.closeCount += 1; },
  };
}

test('体检与填写清理临时标签并关闭 CDP 连接', async (t) => {
  const health = browserFixture(t, 'douyin');
  const healthSession = cleanupSession(true);
  await healthCheckAccount(health.db, health.accountId, {
    sessionFactory: async () => healthSession, loadAdapter: async () => ({ healthUrl: 'https://local.invalid/health', healthReady: 'true' }),
    readIdentity: async () => ({ id: health.remoteId }),
  });
  assert.deepEqual(healthSession.closed, [2, 1]);
  assert.equal(healthSession.closeCount, 1);

  const success = browserFixture(t, 'douyin');
  const successSession = cleanupSession(true);
  await fillApprovedJob(success.db, success.jobId, {
    sessionFactory: async () => successSession, readIdentity: async () => ({ id: success.remoteId }), sha256File: async () => success.sha256,
    loadAdapter: async () => ({ url: 'https://local.invalid/upload', ready: 'true', links: null, fill: async () => {} }), loadBjTime: async () => () => null,
  });
  assert.deepEqual(successSession.closed, [1]);
  assert.equal(successSession.opened.length, 2);
  assert.equal(successSession.closeCount, 1);
  const focusSession = cleanupSession(true);
  focusSession.tabs = async () => [{ id: 23, url: 'https://local.invalid/upload' }];
  focusSession.focus = async (id) => { focusSession.focused = id; };
  const focused = await focusFilledJob(success.jobId, { sessionFactory: async () => focusSession });
  assert.equal(focused.tabId, 23);
  assert.equal(focusSession.focused, 23);
  assert.equal(focusSession.closeCount, 1);

  const failed = browserFixture(t, 'douyin');
  const failedSession = cleanupSession(false);
  await assert.rejects(fillApprovedJob(failed.db, failed.jobId, {
    sessionFactory: async () => failedSession, readIdentity: async () => ({ id: failed.remoteId }), sha256File: async () => failed.sha256,
    loadAdapter: async () => ({ url: 'https://local.invalid/upload', ready: 'false', links: null, fill: async () => {} }), timeoutMs: 0,
  }), /上传页未就绪/);
  // 失败时只关身份页；上传页（2）保留给人检查半截上传或已填内容
  assert.deepEqual(failedSession.closed, [1]);
  assert.equal(failedSession.closeCount, 1);
});

test('vendor 清单哈希匹配，最终发布点击扫描对白名单放行并能检出违规', () => {
  const verification = verifyVendorManifest();
  assert.equal(verification.ok, true);
  assert.equal(verification.results.length, 11);
  assert.deepEqual(scanFinalPublishClicks(), []);
  const copy = mkdtempSync(resolve(tmpdir(), 'maitian-vendor-'));
  cpSync(VENDOR_ROOT, copy, { recursive: true });
  const target = resolve(copy, 'lib/platforms/douyin.js');
  writeFileSync(target, `${readFileSync(target, 'utf8')}\nclick(tabId, byText('发布'));\n`);
  assert.equal(scanFinalPublishClicks(copy).length, 1);
});

test('浏览器账号默认分配端口和 700 目录，显式配置优先且冲突报错', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'profiles-'));
  const accounts = [
    { id: 'a', driver: 'browser', chrome_profile: null, cdp_port: null },
    { id: 'b', driver: 'browser', chrome_profile: 'profiles/b', cdp_port: 9450 },
  ];
  const result = ensureBrowserProfiles(accounts, { root });
  assert.equal(result[0].cdp_port, 9341);
  assert.equal(result[1].cdp_port, 9450);
  assert.equal(statSync(result[0].chrome_profile).mode & 0o777, 0o700);
  assert.throws(() => resolveBrowserProfiles([
    { id: 'a', driver: 'browser', chrome_profile: 'one', cdp_port: 9341 },
    { id: 'b', driver: 'browser', chrome_profile: 'two', cdp_port: 9341 },
  ], { root }), /端口冲突/);
  assert.throws(() => resolveBrowserProfiles([
    { id: 'a', driver: 'browser', chrome_profile: 'same', cdp_port: 9341 },
    { id: 'b', driver: 'browser', chrome_profile: 'same', cdp_port: 9342 },
  ], { root }), /目录冲突/);
});

test('Chrome 参数只绑定 127.0.0.1 且不加载扩展', () => {
  const args = chromeArguments({ chrome_profile: '/tmp/p2-profile', cdp_port: 9341 });
  assert.ok(args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(args.includes('--remote-debugging-port=9341'));
  assert.ok(args.includes('--user-data-dir=/tmp/p2-profile'));
  assert.equal(args.some((arg) => /extension/i.test(arg)), false);
});

test('假 CDP 的 tabs 和 debugger 按账号上下文隔离', async () => {
  const calls = [];
  const first = createFakeChromeClient({
    'tabs.create': async ({ url }) => { calls.push(`a:${url}`); return { id: 11, url }; },
    'debugger.sendCommand': async (_target, method) => ({ result: { value: `a:${method}` } }),
  });
  const second = createFakeChromeClient({
    'tabs.create': async ({ url }) => { calls.push(`b:${url}`); return { id: 22, url }; },
    'debugger.sendCommand': async (_target, method) => ({ result: { value: `b:${method}` } }),
  });
  const [a, b] = await Promise.all([
    withChromeClient(first, async () => ({ tab: await chromeShim.tabs.create({ url: 'https://offline-a.invalid' }), value: await chromeShim.debugger.sendCommand({ tabId: 11 }, 'Runtime.evaluate') })),
    withChromeClient(second, async () => ({ tab: await chromeShim.tabs.create({ url: 'https://offline-b.invalid' }), value: await chromeShim.debugger.sendCommand({ tabId: 22 }, 'Runtime.evaluate') })),
  ]);
  assert.equal(a.tab.id, 11);
  assert.equal(b.tab.id, 22);
  assert.equal(a.value.result.value, 'a:Runtime.evaluate');
  assert.equal(b.value.result.value, 'b:Runtime.evaluate');
  assert.deepEqual(calls.sort(), ['a:https://offline-a.invalid', 'b:https://offline-b.invalid']);
});

test('首次身份只暂存候选并需人工确认，绑定后不符或读不到会失败', async (t) => {
  const fixture = browserFixture(t, 'douyin', { remoteId: null });
  const staged = stageIdentity(fixture.db, fixture.accountId, { id: 'uid-confirm', name: '检测昵称' });
  assert.equal(staged.needsConfirmation, true);
  assert.equal(fixture.db.prepare('SELECT remote_id FROM accounts WHERE id=?').get(fixture.accountId).remote_id, null);
  assert.throws(() => confirmIdentityBinding(fixture.db, fixture.accountId, 'wrong'), /已变化/);
  const bound = confirmIdentityBinding(fixture.db, fixture.accountId, 'uid-confirm');
  assert.equal(bound.remote_id, 'uid-confirm');
  assert.throws(() => assertBoundIdentity(bound, { id: 'other' }), /账号身份不符/);
  assert.throws(() => assertBoundIdentity(bound, null), /无法确认/);

  await assert.rejects(fillApprovedJob(fixture.db, fixture.jobId, {
    sessionFactory: async () => fakeSession(true), readIdentity: async () => null,
    sha256File: async () => fixture.sha256, loadAdapter: async () => ({ links: null }),
  }), /无法确认/);
  assert.equal(fixture.db.prepare('SELECT state FROM jobs WHERE id=?').get(fixture.jobId).state, 'failed');
});

test('身份页跳到登录页时明确提示重新扫码，并把账号标为需登录', async (t) => {
  const fixture = browserFixture(t, 'channels');
  await assert.rejects(fillApprovedJob(fixture.db, fixture.jobId, {
    sessionFactory: async () => fakeSession((expression) => expression === 'location.href' ? 'https://channels.weixin.qq.com/login.html' : null),
    readIdentity: async () => null, sha256File: async () => fixture.sha256, loadAdapter: async () => ({ links: null }),
  }), /登录已失效.*重新扫码/);
  assert.equal(fixture.db.prepare('SELECT status FROM accounts WHERE id=?').get(fixture.accountId).status, 'needs_login');
});

test('发布同步：平台页时间按浏览器时区换算（美西 11-26 17:00 = UTC 11-27 01:00）', async (t) => {
  const fixture = browserFixture(t, 'channels', { state: 'filled' });
  const result = await syncPublishedJob(fixture.db, fixture.jobId, {}, {
    loadAdapter: async () => ({ links: { url: 'https://example.test/list', ready: 'true', collect: async () => ({ status: '已发布', url: '', time: '2026年11月26日 17:00' }) } }),
    sessionFactory: async () => fakeSession((expression) => expression.startsWith('new Date(') ? (expression.includes('2026-11-26T17:00:00') ? '2026-11-27T01:00:00.000Z' : null) : true),
  });
  assert.equal(result.platformTime, '2026-11-27T01:00:00.000Z');
  assert.equal(fixture.db.prepare('SELECT published_at FROM posts WHERE job_id=?').get(fixture.jobId).published_at, '2026-11-27T01:00:00.000Z');
});

test('平台 Chrome 用北京时区启动；定时任务遇到非北京时区的浏览器会停下', async (t) => {
  const { launchOrReuseChrome, PLATFORM_TIMEZONE } = await import('../server/browser/chrome.mjs');
  let spawned = null;
  await assert.rejects(launchOrReuseChrome({ chrome_profile: '/tmp/pubhub-tz-test', cdp_port: 9398 }, {
    fetchImpl: async () => { throw new Error('down'); }, mkdir: () => {}, chmod: () => {},
    spawn: (_bin, _args, opts) => { spawned = opts; return { pid: 1, once() {}, unref() {} }; },
    sleep: async () => {}, attempts: 1,
  }));
  assert.equal(spawned.env.TZ, PLATFORM_TIMEZONE);
  assert.equal(PLATFORM_TIMEZONE, 'Asia/Shanghai');

  const fixture = browserFixture(t, 'channels', { plannedAt: '2026-11-28T12:00:00+08:00' });
  await assert.rejects(fillApprovedJob(fixture.db, fixture.jobId, {
    sessionFactory: async () => fakeSession((expression) => expression.includes('resolvedOptions().timeZone') ? 'America/Los_Angeles' : true),
    readIdentity: async () => ({ id: fixture.remoteId }), sha256File: async () => fixture.sha256,
    loadAdapter: async () => ({ ready: 'true', links: null, fill: async () => {} }), loadBjTime: async () => () => ({}),
  }), /北京时间/);
});

test('填写前远端同名、素材变更和 filled 防重均会阻断', async (t) => {
  const duplicate = browserFixture(t, 'douyin');
  await assert.rejects(fillApprovedJob(duplicate.db, duplicate.jobId, {
    sessionFactory: async () => fakeSession(true), readIdentity: async () => ({ id: duplicate.remoteId }),
    sha256File: async () => duplicate.sha256,
    loadAdapter: async () => ({ links: { url: 'https://local.invalid/manage', ready: 'ready', collect: async () => ({ url: 'https://www.douyin.com/video/1' }) } }),
  }), /平台已有同名作品/);
  assert.equal(duplicate.db.prepare('SELECT state FROM jobs WHERE id=?').get(duplicate.jobId).state, 'failed');

  const changed = browserFixture(t, 'xhs');
  await assert.rejects(fillApprovedJob(changed.db, changed.jobId, {
    sha256File: async () => 'changed', loadAdapter: async () => ({}),
  }), /素材哈希变了/);
  assert.equal(changed.db.prepare('SELECT state FROM jobs WHERE id=?').get(changed.jobId).state, 'failed');

  const filled = browserFixture(t, 'bilibili', { state: 'filled' });
  await assert.rejects(fillApprovedJob(filled.db, filled.jobId), /不允许再次填写/);
  assert.equal(filled.db.prepare('SELECT state FROM jobs WHERE id=?').get(filled.jobId).state, 'filled');
});

test('同账号并发第二个填写任务被进程锁拒绝', async (t) => {
  resetBrowserLocksForTests();
  const fixture = browserFixture(t, 'douyin');
  let release;
  const waiting = new Promise((resolvePromise) => { release = resolvePromise; });
  let entered;
  const enteredPromise = new Promise((resolvePromise) => { entered = resolvePromise; });
  const options = {
    sha256File: async () => { entered(); await waiting; return fixture.sha256; },
    sessionFactory: async () => fakeSession(true), readIdentity: async () => ({ id: fixture.remoteId }),
    loadAdapter: async () => ({ url: 'https://local.invalid/upload', ready: 'ready', fill: async () => {}, uploadDone: 'done' }),
    loadBjTime: async () => () => null, sleep: async () => {}, uploadPollMs: 0,
  };
  const first = fillApprovedJob(fixture.db, fixture.jobId, options);
  await enteredPromise;
  await assert.rejects(fillApprovedJob(fixture.db, fixture.jobId, options), /已有填写任务/);
  release();
  await first;
});

test('填写成功按 fill、uploadDone、afterUpload 顺序进入 filled，异常只记录一次且不重试', async (t) => {
  const fixture = browserFixture(t, 'xhs');
  const calls = [];
  const session = fakeSession((expression) => { calls.push(`evaluate:${expression}`); return expression.includes('return input?') ? { checked: true } : true; });
  const result = await fillApprovedJob(fixture.db, fixture.jobId, {
    sessionFactory: async () => session, readIdentity: async () => ({ id: fixture.remoteId }),
    sha256File: async () => fixture.sha256, sleep: async () => {}, uploadPollMs: 0,
    loadBjTime: async () => () => null,
    loadAdapter: async () => ({
      url: 'https://local.invalid/upload', ready: 'ready',
      fill: async () => calls.push('fill'), uploadDone: 'upload-done', afterUpload: async () => calls.push('afterUpload'),
    }),
  });
  assert.equal(result.state, 'filled');
  assert.ok(calls.indexOf('fill') < calls.findIndex((item) => item === 'evaluate:upload-done'));
  assert.ok(calls.findIndex((item) => item === 'evaluate:upload-done') < calls.indexOf('afterUpload'));

  const failed = browserFixture(t, 'channels');
  let attempts = 0;
  await assert.rejects(fillApprovedJob(failed.db, failed.jobId, {
    sessionFactory: async () => fakeSession(true), readIdentity: async () => ({ id: failed.remoteId }),
    sha256File: async () => failed.sha256, loadBjTime: async () => () => null,
    loadAdapter: async () => ({ url: 'https://local.invalid/upload', ready: 'ready', fill: async () => { attempts += 1; throw new Error('离线填写失败'); } }),
  }), /离线填写失败/);
  assert.equal(attempts, 1);
  assert.equal(failed.db.prepare('SELECT state FROM jobs WHERE id=?').get(failed.jobId).state, 'failed');
  assert.equal(failed.db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action='browser.fill.failed'").get().count, 1);
});

test('失败的浏览器任务仅在人工确认后补录，且不访问平台', async (t) => {
  const fixture = browserFixture(t, 'xhs', { state: 'failed' });
  await assert.rejects(syncPublishedJob(fixture.db, fixture.jobId, { permalink: '' }), /人工确认/);
  await assert.rejects(syncPublishedJob(fixture.db, fixture.jobId, { manualConfirmed: true, permalink: 'https://example.com/a' }), /域名/);
  const result = await syncPublishedJob(fixture.db, fixture.jobId, { manualConfirmed: true, permalink: '' }, { sessionFactory: () => { throw new Error('不可访问平台'); } });
  assert.equal(result.state, 'published');
  assert.equal(fixture.db.prepare('SELECT permalink FROM posts WHERE job_id=?').get(fixture.jobId).permalink, null);
  assert.equal(fixture.db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action='browser.publish.manual_confirmed'").get().count, 1);
  await assert.rejects(syncPublishedJob(fixture.db, fixture.jobId, { manualConfirmed: true, permalink: '' }), /人工确认/);
});

test('发布后匹配成功或保持 filled，手动链接校验域名，视频号定时偏移写警告', async (t) => {
  const success = browserFixture(t, 'douyin', { state: 'filled' });
  const found = await syncPublishedJob(success.db, success.jobId, {}, {
    sessionFactory: async () => fakeSession(true),
    loadAdapter: async () => ({ links: { url: 'https://local.invalid/manage', ready: 'ready', collect: async () => ({ status: '已发布', url: 'https://www.douyin.com/video/123', time: 1796090400000 }) } }),
  });
  assert.equal(found.state, 'published');
  const syncedPost = success.db.prepare('SELECT permalink,title_snapshot FROM posts WHERE job_id=?').get(success.jobId);
  assert.match(syncedPost.permalink, /douyin\.com/);
  assert.equal(syncedPost.title_snapshot, success.copy.title);

  const missing = browserFixture(t, 'xhs', { state: 'filled' });
  const notFound = await syncPublishedJob(missing.db, missing.jobId, {}, {
    sessionFactory: async () => fakeSession(true), loadAdapter: async () => ({ links: { url: 'https://local.invalid/manage', ready: 'ready', collect: async () => null } }),
  });
  assert.equal(notFound.found, false);
  assert.equal(missing.db.prepare('SELECT state FROM jobs WHERE id=?').get(missing.jobId).state, 'filled');
  assert.throws(() => validateManualPermalink('xhs', 'https://example.com/note/1'), /域名/);
  assert.match(validateManualPermalink('bilibili', 'https://www.bilibili.com/video/BV1234567890'), /bilibili/);

  const channels = browserFixture(t, 'channels', { state: 'filled', plannedAt: '2026-12-01T10:00:00+08:00' });
  const scheduled = await syncPublishedJob(channels.db, channels.jobId, { permalink: '', scheduled: true, platformTime: '2026-12-01 12:00' });
  assert.equal(scheduled.state, 'scheduled');
  assert.equal(channels.db.prepare('SELECT title_snapshot FROM posts WHERE job_id=?').get(channels.jobId).title_snapshot, channels.copy.shortTitle);
  assert.equal(channels.db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action='browser.schedule.warning'").get().count, 1);
});

test('浏览器采集写入 metric_samples，缺字段为 NULL，未登录跳过且不中断', async (t) => {
  const fixture = browserFixture(t, 'xhs');
  fixture.db.prepare("UPDATE jobs SET state='published' WHERE id=?").run(fixture.jobId);
  const postId = Number(fixture.db.prepare(`INSERT INTO posts
    (job_id,project_id,account_id,platform,remote_id,state,title_snapshot,demo)
    VALUES (?,?,?,'xhs','note-1','published',?,0)`).run(fixture.jobId, fixture.projectId, fixture.accountId, fixture.copy.title).lastInsertRowid);
  let reads = 0;
  const session = fakeSession((expression) => {
    if (/scrollBy|scrollTop/.test(expression)) return true;
    reads += 1;
    return { loggedIn: true, followers: '1.2万', rows: [{ id: 'note-1', title: fixture.copy.title, views: '345', likes: '12', comments: null, shares: '2', saves: null, raw: { rendered: true } }] };
  });
  const result = await runRegisteredCollectors(fixture.db, { type: 'account', value: fixture.accountId }, {
    browserSessionFactory: async () => session, sleep: async () => {}, trigger: 'manual', now: new Date('2026-11-24T00:00:00Z'),
  });
  assert.equal(result[0].status, 'completed');
  assert.equal(reads, 2, '作品页和独立粉丝页各只读一次');
  const sample = fixture.db.prepare('SELECT * FROM metric_samples WHERE post_id=?').get(postId);
  assert.equal(sample.views, 345);
  assert.equal(sample.comments, null);
  assert.equal(sample.saves, null);
  assert.equal(fixture.db.prepare('SELECT followers FROM account_snapshots WHERE account_id=?').get(fixture.accountId).followers, 12000);

  const loggedOut = browserFixture(t, 'douyin');
  const skipped = await runRegisteredCollectors(loggedOut.db, { type: 'account', value: loggedOut.accountId }, {
    browserSessionFactory: async () => fakeSession({ loggedIn: false }), sleep: async () => {}, trigger: 'manual',
  });
  assert.equal(skipped[0].message, '需登录');
  assert.equal(loggedOut.db.prepare('SELECT login_required FROM accounts WHERE id=?').get(loggedOut.accountId).login_required, 1);
});

test('国内平台字段边界直接读取 vendor bundle 规则', () => {
  for (const platform of ['douyin', 'bilibili', 'xhs', 'channels']) {
    const spec = PLATFORMS[platform];
    const valid = {};
    for (const [field, [min]] of Object.entries(spec.fields)) valid[field] = '测'.repeat(Math.max(1, min));
    if (spec.tags) valid.tags = ['测试'];
    if (spec.topics) valid.topics = ['测试'];
    const base = { version: 1, video: 'video.mp4', platforms: { [platform]: valid } };
    assert.equal(validate(base).errors.length, 0, platform);
    const [field, [, max]] = Object.entries(spec.fields)[0];
    const invalid = structuredClone(base);
    invalid.platforms[platform][field] = '测'.repeat(max + 1);
    assert.ok(validate(invalid).errors.some((message) => message.includes(`超过上限 ${max}`)), platform);
  }
  const publishingSource = readFileSync(resolve(ROOT, 'server/publishing.mjs'), 'utf8');
  assert.match(publishingSource, /validateVendorBundle/);
  assert.doesNotMatch(readFileSync(resolve(VENDOR_ROOT, 'lib/platforms/xhs.js'), 'utf8'), /fetch\s*\(/);
  assert.doesNotMatch(readFileSync(resolve(ROOT, 'server/collectors/xhs.mjs'), 'utf8'), /fetch\s*\(/);
});

test('重启时中断的上传中任务转为待核实，不回到已批准也不重试', (t) => {
  const fixture = browserFixture(t, 'douyin');
  fixture.db.prepare("UPDATE jobs SET state = 'uploading' WHERE id = ?").run(fixture.jobId);
  assert.equal(recoverInterruptedFills(fixture.db), 1);
  const job = fixture.db.prepare('SELECT state, failure_reason FROM jobs WHERE id = ?').get(fixture.jobId);
  assert.equal(job.state, 'unknown');
  assert.match(job.failure_reason, /Chrome 检查/);
  assert.equal(recoverInterruptedFills(fixture.db), 0);
});
