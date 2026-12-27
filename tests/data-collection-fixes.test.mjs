import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db.mjs';
import {
  collectPreview,
  latestWeeklyDue,
  nextWeeklyRun,
  runWeeklyTick,
  updateWeeklySettings,
} from '../server/metrics.mjs';
import { createPublishHubServer, metricRows, summary } from '../server/app.mjs';
import { runRegisteredCollectors } from '../server/collectors/index.mjs';
import { collectRendered, mapRenderedRows } from '../server/collectors/browser-shared.mjs';

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'publish-hub-collect-fixes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(join(directory, 'fixture.sqlite3'));
  t.after(() => db.close());
  return { db, directory };
}

function addAccount(db, { id, platform = 'channels', remoteId = 'bound-id', status = 'configured', driver = 'browser', loginRequired = 0 } = {}) {
  db.prepare(`INSERT INTO accounts
    (id,business_id,platform,handle,remote_id,driver,status,login_required,demo)
    VALUES (?,'ai_media',?,?,?,?,?,?,0)`)
    .run(id, platform, id, remoteId, driver, status, loginRequired);
}

let fixtureSequence = 0;
function addPost(db, { accountId, platform = 'channels', copy = {}, remoteId = null, titleSnapshot = '工程名', publishedAt = null } = {}) {
  fixtureSequence += 1;
  const projectId = `COLLECT-${fixtureSequence}`;
  const assetId = Number(db.prepare(`INSERT INTO assets (business_id,sha256,path,title,demo)
    VALUES ('ai_media',?,?,?,0)`).run(`collect-sha-${fixtureSequence}`, `/fixture/${fixtureSequence}.mp4`, projectId).lastInsertRowid);
  db.prepare(`INSERT INTO projects (id,business_id,asset_id,title,demo) VALUES (?,'ai_media',?,?,0)`)
    .run(projectId, assetId, titleSnapshot);
  const jobId = Number(db.prepare(`INSERT INTO jobs (project_id,account_id,asset_id,copy_json,state,demo)
    VALUES (?,?,?,?, 'published',0)`).run(projectId, accountId, assetId, JSON.stringify(copy)).lastInsertRowid);
  const postId = Number(db.prepare(`INSERT INTO posts
    (job_id,project_id,account_id,platform,remote_id,published_at,state,title_snapshot,demo)
    VALUES (?,?,?,?,?,?,'published',?,0)`)
    .run(jobId, projectId, accountId, platform, remoteId, publishedAt, titleSnapshot).lastInsertRowid);
  return { projectId, jobId, postId };
}

test('演示 weekly 不阻挡真实调度，真实 weekly 防止同一到期点重复', (t) => {
  const { db } = database(t);
  updateWeeklySettings(db, { enabled: true, weekday: 1, time: '10:00' }, new Date('2026-11-23T00:00:00Z'));
  db.prepare(`INSERT INTO collect_runs
    (scope_type,trigger,started_at,finished_at,status,results_json,demo)
    VALUES ('all','weekly','2026-11-23T04:00:00Z','2026-11-23T04:00:00Z','completed','[]',1)`).run();
  const first = runWeeklyTick(db, new Date('2026-11-23T05:00:00Z'));
  assert.ok(first && !first.duplicate);
  assert.equal(first.dueAt, '2026-11-23T02:00:00.000Z');
  assert.equal(runWeeklyTick(db, new Date('2026-11-23T05:01:00Z')), null);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM collect_runs WHERE trigger='weekly' AND demo=0").get().count, 1);
});

test('真实单条采集预览不会被同工程的演示 post 命中', (t) => {
  const { db } = database(t);
  addAccount(db, { id: 'preview-main' });
  const demoPost = addPost(db, { accountId: 'preview-main', copy: { shortTitle: '演示标题' } });
  db.prepare('UPDATE posts SET demo=1 WHERE id=?').run(demoPost.postId);
  assert.deepEqual(collectPreview(db, { type: 'post', value: demoPost.projectId }, false), []);
  assert.equal(collectPreview(db, { type: 'post', value: demoPost.projectId }, true).length, 1);
});

test('weekly 补跑只补最近到期点，未到首次到期点时不触发', (t) => {
  const { db } = database(t);
  updateWeeklySettings(db, { enabled: true, weekday: 1, time: '10:00' }, new Date('2026-11-23T01:00:00Z'));
  assert.equal(runWeeklyTick(db, new Date('2026-11-23T01:59:59Z')), null);
  const late = runWeeklyTick(db, new Date('2026-11-23T05:00:00Z'));
  assert.equal(late.catchUp, true);
  assert.equal(runWeeklyTick(db, new Date('2026-11-23T05:01:00Z')), null);

  const { db: crossed } = database(t);
  updateWeeklySettings(crossed, { enabled: true, weekday: 1, time: '10:00' }, new Date('2026-11-16T00:00:00Z'));
  const recentOnly = runWeeklyTick(crossed, new Date('2026-12-07T05:00:00Z'));
  assert.equal(recentOnly.dueAt, '2026-12-07T02:00:00.000Z');
  assert.equal(crossed.prepare("SELECT COUNT(*) AS count FROM collect_runs WHERE trigger='weekly' AND demo=0").get().count, 1);
  const detail = JSON.parse(crossed.prepare("SELECT detail FROM logs WHERE action='weekly.collect.due'").get().detail);
  assert.deepEqual(detail, { runId: recentOnly.runId, catch_up: true, due_at: '2026-12-07T02:00:00.000Z' });

  const { db: onTime } = database(t);
  updateWeeklySettings(onTime, { enabled: true, weekday: 1, time: '10:00' }, new Date('2026-11-23T01:00:00Z'));
  assert.equal(runWeeklyTick(onTime, new Date('2026-11-23T02:00:40Z')).catchUp, false);
});

test('每周时间按北京时间换算且不依赖进程本地时区', () => {
  const settings = { enabled: true, weekday: 1, time: '10:00' };
  assert.equal(nextWeeklyRun(settings, new Date('2026-11-22T23:00:00Z')).toISOString(), '2026-11-23T02:00:00.000Z');
  assert.equal(latestWeeklyDue(settings, new Date('2026-11-23T05:00:00Z')).toISOString(), '2026-11-23T02:00:00.000Z');
});

test('调度器启动时立即检查，并使用可注入时钟和定时器', (t) => {
  const { db, directory } = database(t);
  let ticks = 0;
  let intervalMs = null;
  let cleared = 0;
  const timer = { unref() {} };
  const server = createPublishHubServer({
    db,
    key: 'fixture-key',
    profileRoot: directory,
    schedulerOptions: {
      now: () => new Date('2026-11-23T05:00:00Z'),
      runWeeklyTick: () => { ticks += 1; return null; },
      setInterval: (_callback, milliseconds) => { intervalMs = milliseconds; return timer; },
      clearInterval: (value) => { assert.equal(value, timer); cleared += 1; },
    },
  });
  server.startWeeklyScheduler();
  assert.equal(ticks, 1);
  assert.equal(intervalMs, 60_000);
  server.emit('close');
  assert.equal(cleared, 1);
});

test('全部采集跳过未绑定浏览器账号，已绑定 needs_login 仍尝试', async (t) => {
  const { db } = database(t);
  addAccount(db, { id: 'unbound', platform: 'threads', remoteId: null, status: 'needs_login', loginRequired: 1 });
  addAccount(db, { id: 'bound', platform: 'pinterest', remoteId: 'bound-user', status: 'needs_login', loginRequired: 1 });
  let sessions = 0;
  const registry = new Map([
    ['threads', async () => ({ followers: null, samples: [] })],
    ['pinterest', async () => ({ followers: null, samples: [] })],
  ]);
  const results = await runRegisteredCollectors(db, { type: 'all', value: null }, {
    registry,
    browserSessionFactory: async () => { sessions += 1; return { close() {} }; },
    now: new Date('2026-11-28T00:00:00Z'),
  });
  assert.equal(sessions, 1);
  assert.match(results.find((item) => item.accountId === 'unbound').message, /身份未绑定.*未启动浏览器/);
  assert.equal(results.find((item) => item.accountId === 'bound').status, 'completed');
  assert.equal(db.prepare("SELECT status FROM accounts WHERE id='unbound'").get().status, 'needs_login');
});

test('API 采集器只收到有平台 ID 的作品，网页采集器可收到无 ID 作品', async (t) => {
  const { db } = database(t);
  addAccount(db, { id: 'api-main', platform: 'facebook', driver: 'api', remoteId: 'page-1' });
  addPost(db, { accountId: 'api-main', platform: 'facebook', copy: { body: '有 ID' }, remoteId: 'video-1' });
  addPost(db, { accountId: 'api-main', platform: 'facebook', copy: { body: '无 ID' } });
  addAccount(db, { id: 'web-main', platform: 'channels' });
  addPost(db, { accountId: 'web-main', copy: { shortTitle: '网页无 ID' } });
  const seen = {};
  const registry = new Map([
    ['facebook', async ({ posts }) => { seen.api = posts.map((post) => post.remote_id); return { followers: null, samples: [] }; }],
    ['channels', async ({ posts }) => { seen.web = posts.length; return { followers: null, samples: [] }; }],
  ]);
  await runRegisteredCollectors(db, { type: 'all', value: null }, {
    registry, readCredential: async () => 'fixture-token', browserSessionFactory: async () => ({ close() {} }),
    now: new Date('2026-11-28T00:00:00Z'),
  });
  assert.deepEqual(seen.api, ['video-1']);
  assert.equal(seen.web, 1);
});

test('视频号列表显示合并成一行的描述时，按正文首行加空格边界匹配，不做任意子串匹配', () => {
  const posts = [{
    id: 94, remote_id: null, title_snapshot: '工程名',
    title_candidates: ['DemoTool入门教程', 'DemoTool入门教程，从安装到自动化示例', '工程名'],
  }];
  const rendered = { rows: [
    { id: '别的作品', title: '无关示例标题#示例', views: '9' },
    { id: '描述', title: 'DemoTool入门教程，从安装到自动化示例 示例正文说明 #DemoTool', views: '58', likes: '2' },
  ] };
  const mapped = mapRenderedRows(posts, rendered, 'channels');
  assert.equal(mapped.samples.length, 1);
  assert.equal(mapped.samples[0].views, 58);
  // 只有短标题、后面不是空格（是逗号）时不能算命中
  const shortOnly = mapRenderedRows([{ ...posts[0], title_candidates: ['DemoTool入门教程'] }], rendered, 'channels');
  assert.equal(shortOnly.samples.length, 0);
});

test('无 remote_id 的视频号按 shortTitle 采集，标题歧义时不写样本', async (t) => {
  const { db } = database(t);
  addAccount(db, { id: 'channels-main' });
  const matched = addPost(db, {
    accountId: 'channels-main',
    copy: { shortTitle: 'DemoTool 入门教程' },
    titleSnapshot: 'DemoTool入门教程-自动化示例',
  });
  const registry = new Map([['channels', async ({ posts }) => mapRenderedRows(posts, {
    followers: '10', rows: [{ id: null, title: 'DemoTool　入门教程', views: '123', likes: '4' }],
  }, 'channels')]]);
  const completed = await runRegisteredCollectors(db, { type: 'account', value: 'channels-main' }, {
    registry, browserSessionFactory: async () => ({ close() {} }), now: new Date('2026-11-28T01:00:00Z'),
  });
  assert.equal(completed[0].success, 1);
  assert.equal(db.prepare('SELECT views FROM metric_samples WHERE post_id=?').get(matched.postId).views, 123);

  const ambiguous = addPost(db, { accountId: 'channels-main', copy: { shortTitle: '同名标题' }, titleSnapshot: '另一工程名' });
  const ambiguousRegistry = new Map([['channels', async ({ posts }) => mapRenderedRows(posts.filter((post) => post.id === ambiguous.postId), {
    rows: [{ title: '同名标题', views: 1 }, { title: '同名标题', views: 2 }],
  }, 'channels')]]);
  const skipped = await runRegisteredCollectors(db, { type: 'post', value: ambiguous.projectId }, {
    registry: ambiguousRegistry, browserSessionFactory: async () => ({ close() {} }), now: new Date('2026-11-28T02:00:00Z'),
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM metric_samples WHERE post_id=?').get(ambiguous.postId).count, 0);
  assert.equal(skipped[0].skipped, 1);
  assert.match(skipped[0].message, /匹配到 2 行/);
});

test('published_at 缺失时 created_at 仅用于近 7 天统计和筛选', (t) => {
  const { db } = database(t);
  addAccount(db, { id: 'youtube-main', platform: 'youtube', driver: 'api' });
  const { postId } = addPost(db, { accountId: 'youtube-main', platform: 'youtube', copy: { title: '平台标题' }, publishedAt: null });
  db.prepare(`INSERT INTO metric_samples (post_id,ts,views,trigger,demo)
    VALUES (?,CURRENT_TIMESTAMP,321,'manual',0)`).run(postId);
  const overview = summary(db, new URL('http://local/api/summary'));
  assert.equal(overview.businesses.find((item) => item.id === 'ai_media').posts_7d, 1);
  assert.equal(overview.totals.views7d, 321);
  const metrics = metricRows(db, new URL('http://local/api/metrics?days=7'));
  assert.equal(metrics.rows.length, 1);
  assert.equal(metrics.rows[0].published_at, null);
});

test('采集器成功、未登录和抛错时都关闭自己新开的标签', async () => {
  const definition = { url: 'https://offline.invalid', expression: 'fixture' };
  async function run(evaluate) {
    const closed = [];
    const session = {
      async open() { return 7; },
      evaluate,
      async closeTab(tabId) { closed.push(tabId); },
    };
    return { closed, promise: collectRendered({ account: { platform: 'xhs' }, posts: [], session, definition, sleep: async () => {} }) };
  }
  const success = await run(async () => ({ loggedIn: true, rows: [] }));
  await success.promise;
  assert.deepEqual(success.closed, [7]);
  const loggedOut = await run(async () => ({ loggedIn: false }));
  assert.equal((await loggedOut.promise).loginRequired, true);
  assert.deepEqual(loggedOut.closed, [7]);
  const failed = await run(async () => { throw new Error('离线读取失败'); });
  await assert.rejects(failed.promise, /离线读取失败/);
  assert.deepEqual(failed.closed, [7]);
});

test('总览忽略未绑定掉线噪音，保留已绑定掉线账号', (t) => {
  const { db } = database(t);
  addAccount(db, { id: 'never-bound', platform: 'threads', remoteId: null, status: 'needs_login', loginRequired: 1 });
  addAccount(db, { id: 'dropped', platform: 'xhs', remoteId: 'bound-xhs', status: 'needs_login', loginRequired: 1 });
  const overview = summary(db, new URL('http://local/api/summary'));
  const accountActions = overview.actions.filter((item) => item.kind === 'account');
  assert.deepEqual(accountActions.map((item) => item.id), ['dropped']);
  assert.equal(overview.totals.needsLogin, 1);
});
