import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, migrate, SCHEMA_VERSION } from '../server/db.mjs';
import { insertJob, syncAccounts, validateJobIsolation } from '../server/businesses.mjs';
import { scanDirectory } from '../server/assets.mjs';
import { historicalTitle, importTradeMeta } from '../server/importers/trade-meta-records.mjs';
import { importYoutube, readYoutubeRows } from '../server/importers/youtube-uploads.mjs';
import { importMaitianDemo } from '../server/importers/maitian-demo.mjs';
import { closestAgeSample, groupMetricRows, interactionRate, mergeCalendarRows, nextWeeklyRun, rankMetricRows } from '../server/metrics.mjs';
import { seedDemo } from '../server/demo.mjs';
import { HOST, listen } from '../server/app.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function temporary(t, name = 'publish-hub-test-') {
  const directory = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function testDatabase(t) {
  const directory = temporary(t);
  const db = openDatabase(join(directory, 'test.sqlite3'));
  t.after(() => db.close());
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  return db;
}

function insertAsset(db, business, sha) {
  return Number(db.prepare('INSERT INTO assets (business_id, sha256, path, title) VALUES (?, ?, ?, ?)')
    .run(business, sha, `/fixture/${sha}.mp4`, sha).lastInsertRowid);
}

test('迁移可在空库和已迁移库重复执行', (t) => {
  const db = testDatabase(t);
  assert.equal(migrate(db), SCHEMA_VERSION);
  assert.equal(migrate(db), SCHEMA_VERSION);
  assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_version').get().version, SCHEMA_VERSION);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM schema_version').get().count, SCHEMA_VERSION);
  const assetId = insertAsset(db, 'ai_media', 'legacy-zsz-fixture');
  db.prepare("INSERT INTO projects (id, business_id, asset_id, title, demo) VALUES ('LEGACY-ZSZ', 'ai_media', ?, '旧知识站记录', 1)").run(assetId);
  const postId = Number(db.prepare("INSERT INTO posts (project_id, platform, external_key, demo) VALUES ('LEGACY-ZSZ', 'zsz', 'legacy-zsz', 1)").run().lastInsertRowid);
  db.prepare("INSERT INTO metric_samples (post_id, ts, views, trigger, demo) VALUES (?, '2026-01-01T00:00:00Z', 10, 'demo', 1)").run(postId);
  db.prepare('DELETE FROM schema_version WHERE version = 2').run();
  migrate(db);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM posts WHERE platform = 'zsz'").get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM metric_samples WHERE post_id = ?').get(postId).count, 0);
});

test('数据库触发器拒绝跨业务线 job', (t) => {
  const db = testDatabase(t);
  const assetId = insertAsset(db, 'ai_media', 'cross-business-fixture');
  db.prepare("INSERT INTO projects (id, business_id, asset_id, title) VALUES ('P-CROSS', 'ai_media', ?, '跨业务测试')").run(assetId);
  assert.throws(() => db.prepare(`
    INSERT INTO jobs (project_id, account_id, asset_id, state)
    VALUES ('P-CROSS', 'trade-youtube-main', ?, 'draft')
  `).run(assetId), /同一业务线/);
});

test('已有任务账号同步配置时保留业务线，直接更新被触发器拒绝', (t) => {
  const directory = temporary(t, 'publish-hub-account-business-');
  const db = openDatabase(join(directory, 'test.sqlite3'));
  t.after(() => db.close());
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  const assetId = Number(db.prepare("INSERT INTO assets(business_id,sha256,path,title) VALUES('ai_media',?,?,?)")
    .run('9'.repeat(64), join(directory, 'video.mp4'), '素材').lastInsertRowid);
  db.prepare("INSERT INTO projects(id,business_id,asset_id,title) VALUES('ACCOUNT-GUARD','ai_media',?,'工程')").run(assetId);
  db.prepare("INSERT INTO jobs(project_id,account_id,asset_id,state) VALUES('ACCOUNT-GUARD','ai-douyin-main',?,'draft')").run(assetId);
  const source = JSON.parse(readFileSync(resolve(ROOT, 'config/accounts.example.json'), 'utf8'));
  const changed = source.map((account) => account.id === 'ai-douyin-main' ? { ...account, business_id: 'trade' } : account);
  const config = join(directory, 'accounts.json');
  writeFileSync(config, JSON.stringify(changed));
  const errors = [];
  const originalError = console.error;
  console.error = (message) => errors.push(String(message));
  try { syncAccounts(db, config); } finally { console.error = originalError; }
  assert.equal(db.prepare("SELECT business_id FROM accounts WHERE id='ai-douyin-main'").get().business_id, 'ai_media');
  assert.match(errors[0], /拒绝/);
  assert.equal(db.prepare("SELECT COUNT(*) count FROM logs WHERE action='account.business-change-rejected'").get().count, 1);
  assert.throws(() => db.prepare("UPDATE accounts SET business_id='trade' WHERE id='ai-douyin-main'").run(), /不能修改业务线/);
});

test('trade 账号与短剧黑名单素材在库级和应用层均被拒绝', (t) => {
  const db = testDatabase(t);
  const dramaAsset = insertAsset(db, 'drama', 'blocked-drama-fixture');
  assert.ok(db.prepare("SELECT 1 FROM blocked_hashes WHERE sha256 = 'blocked-drama-fixture'").get());
  db.prepare("INSERT INTO projects (id, business_id, asset_id, title) VALUES ('P-TRADE-BLOCK', 'trade', NULL, '黑名单测试')").run();
  assert.throws(() => validateJobIsolation(db, { projectId: 'P-TRADE-BLOCK', accountId: 'trade-youtube-main', assetId: dramaAsset }), /同一业务线/);

  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("UPDATE assets SET business_id = 'trade' WHERE id = ?").run(dramaAsset);
  db.exec('PRAGMA foreign_keys = ON');
  assert.throws(() => validateJobIsolation(db, { projectId: 'P-TRADE-BLOCK', accountId: 'trade-youtube-main', assetId: dramaAsset }), /短剧黑名单素材/);
  assert.throws(() => insertJob(db, { projectId: 'P-TRADE-BLOCK', accountId: 'trade-youtube-main', assetId: dramaAsset }), /短剧黑名单素材/);
  assert.throws(() => db.prepare(`INSERT INTO jobs (project_id, account_id, asset_id, state) VALUES ('P-TRADE-BLOCK', 'trade-youtube-main', ?, 'draft')`).run(dramaAsset), /短剧黑名单素材/);
});

test('扫描判断 faststart、重复幂等与跨业务线冲突', async (t) => {
  const ffmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ffmpeg.error?.code === 'ENOENT' || ffmpeg.status !== 0) return t.skip('本机无 ffmpeg');
  const directory = temporary(t, 'publish-hub-video-');
  const fast = join(directory, 'fast.mp4');
  const slow = join(directory, 'slow.mp4');
  const common = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.2', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
  assert.equal(spawnSync('ffmpeg', [...common, '-movflags', '+faststart', fast]).status, 0);
  assert.equal(spawnSync('ffmpeg', [...common, slow]).status, 0);
  const db = testDatabase(t);
  const first = await scanDirectory(db, directory, 'ai_media', { apply: true });
  assert.equal(first.length, 2);
  const byName = Object.fromEntries(first.map((item) => [item.path.split('/').pop(), item]));
  assert.equal(byName['fast.mp4'].metadata.faststart, true);
  assert.equal(byName['slow.mp4'].metadata.faststart, false);
  const second = await scanDirectory(db, directory, 'ai_media', { apply: true });
  assert.ok(second.every((item) => item.status === 'existing'));
  const conflict = await scanDirectory(db, directory, 'trade', { apply: false });
  assert.ok(conflict.every((item) => item.status === 'conflict'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM assets').get().count, 2);
});

test('trade-meta 假记录导入幂等并跳过 skipped 平台', (t) => {
  const db = testDatabase(t);
  const directory = resolve(ROOT, 'tests/fixtures/trade-meta');
  const first = importTradeMeta(db, { directory, apply: true });
  assert.equal(first.posts, 1);
  importTradeMeta(db, { directory, apply: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM projects WHERE id = 'FIXTURE-TRADE-001'").get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM posts WHERE project_id = 'FIXTURE-TRADE-001'").get().count, 1);
  assert.equal(db.prepare("SELECT platform FROM posts WHERE project_id = 'FIXTURE-TRADE-001'").get().platform, 'instagram');
  assert.equal(historicalTitle({ caption: `${'长'.repeat(90)}\n第二行不应进入标题` }, 'fallback'), '长'.repeat(80));
});

test('YouTube 假库含 url 列，但导入器不读取也不写入该列', (t) => {
  const db = testDatabase(t);
  const directory = temporary(t, 'publish-hub-youtube-');
  const sourcePath = join(directory, 'uploads.sqlite3');
  const source = new DatabaseSync(sourcePath);
  source.exec(readFileSync(resolve(ROOT, 'tests/fixtures/youtube-uploads.sql'), 'utf8'));
  source.close();
  const safeRows = readYoutubeRows(sourcePath).rows;
  assert.deepEqual(Object.keys(safeRows[0]).sort(), ['content_id', 'digest', 'status', 'video_id']);
  importYoutube(db, { path: sourcePath, apply: true });
  importYoutube(db, { path: sourcePath, apply: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM posts WHERE project_id = 'FIXTURE-YT-001'").get().count, 1);
  const targetDump = JSON.stringify({
    projects: db.prepare("SELECT * FROM projects WHERE id = 'FIXTURE-YT-001'").all(),
    posts: db.prepare("SELECT * FROM posts WHERE project_id = 'FIXTURE-YT-001'").all(),
    assets: db.prepare("SELECT * FROM assets WHERE sha256 LIKE 'bbbb%'").all(),
    logs: db.prepare("SELECT * FROM logs WHERE project_id = 'FIXTURE-YT-001'").all(),
  });
  assert.equal(targetDump.includes('SENSITIVE-RESUME-URL-MUST-NOT-LEAK'), false);
});

test('麦田假库按真实表结构导入且全部标记为演示数据', (t) => {
  const db = testDatabase(t);
  const directory = temporary(t, 'publish-hub-maitian-');
  const sourcePath = join(directory, 'hub.db');
  const source = new DatabaseSync(sourcePath);
  source.exec(`
    CREATE TABLE episodes (id TEXT, episode INTEGER, name TEXT, dir TEXT, schedule TEXT, created_at TEXT);
    CREATE TABLE tasks (episode_id TEXT, platform TEXT, state TEXT, detail TEXT, url TEXT, tab_id TEXT, updated_at TEXT, published_at TEXT, published_title TEXT);
    CREATE TABLE samples (ts TEXT, episode_id TEXT, platform TEXT, views INTEGER, likes INTEGER, comments INTEGER, favorites INTEGER, shares INTEGER);
  `);
  source.prepare('INSERT INTO episodes VALUES (?, ?, ?, ?, ?, ?)').run('FIXTURE-MAITIAN-001', 1, '脱敏麦田项目', '/fixture/demo', '2026-01-02T10:00:00Z', '2026-01-01T10:00:00Z');
  source.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('FIXTURE-MAITIAN-001', 'douyin', 'published', null, 'https://example.invalid/demo', null, '2026-01-02T10:01:00Z', '2026-01-02T10:00:00Z', '脱敏标题');
  source.prepare('INSERT INTO tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('FIXTURE-MAITIAN-001', 'zsz', 'published', null, 'https://example.invalid/zsz', null, '2026-01-02T10:01:00Z', '2026-01-02T10:00:00Z', '知识站标题');
  source.prepare('INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('2026-01-03T10:00:00Z', 'FIXTURE-MAITIAN-001', 'douyin', 100, 8, 2, 3, 1);
  source.prepare('INSERT INTO samples VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('2026-01-03T10:00:00Z', 'FIXTURE-MAITIAN-001', 'zsz', 999, 99, 9, 9, 9);
  source.close();
  const result = importMaitianDemo(db, { path: sourcePath, apply: true });
  importMaitianDemo(db, { path: sourcePath, apply: true });
  assert.equal(result.skippedPlatforms, 1);
  assert.equal(result.skippedMetricSamples, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM posts WHERE platform = 'zsz'").get().count, 0);
  assert.equal(db.prepare("SELECT demo FROM projects WHERE id = 'FIXTURE-MAITIAN-001'").get().demo, 1);
  const post = db.prepare("SELECT id, demo FROM posts WHERE project_id = 'FIXTURE-MAITIAN-001'").get();
  assert.equal(post.demo, 1);
  const sample = db.prepare('SELECT views, saves, demo FROM metric_samples WHERE post_id = ?').get(post.id);
  assert.deepEqual({ ...sample }, { views: 100, saves: 3, demo: 1 });
});

test('指标 NULL 保持 NULL，浏览为空或 0 时互动率为空', (t) => {
  const db = testDatabase(t);
  const assetId = insertAsset(db, 'trade', 'metric-null-fixture');
  db.prepare("INSERT INTO projects (id, business_id, asset_id, title) VALUES ('P-METRIC', 'trade', ?, '指标测试')").run(assetId);
  db.prepare("INSERT INTO posts (project_id, platform, external_key) VALUES ('P-METRIC', 'youtube', 'metric-null-post')").run();
  const postId = db.prepare("SELECT id FROM posts WHERE external_key = 'metric-null-post'").get().id;
  db.prepare("INSERT INTO metric_samples (post_id, ts, views, likes, comments, shares, saves, trigger) VALUES (?, '2026-01-01T00:00:00Z', NULL, NULL, 0, NULL, NULL, 'import')").run(postId);
  const row = db.prepare('SELECT views, likes, comments, shares, saves FROM metric_samples WHERE post_id = ?').get(postId);
  assert.equal(row.views, null);
  assert.equal(row.likes, null);
  assert.equal(row.comments, 0);
  assert.equal(interactionRate(row), null);
  assert.equal(interactionRate({ ...row, views: 0 }), null);
  assert.equal(interactionRate({ views: 100, likes: 5, comments: null, shares: 2, saves: null }), 0.07);
});

test('Top/Bottom 只按互动率排序并排除浏览不足 1000 与空互动率', () => {
  const rows = [
    { post_id: 1, views: 5000, interaction_rate: 0.03 },
    { post_id: 2, views: 1000, interaction_rate: 0.12 },
    { post_id: 3, views: 999, interaction_rate: 0.99 },
    { post_id: 4, views: 9000, interaction_rate: null },
    { post_id: 5, views: 2000, interaction_rate: 0.06 },
  ];
  const ranking = rankMetricRows(rows);
  assert.deepEqual(ranking.top.map((row) => row.post_id), [2, 5, 1]);
  assert.deepEqual(ranking.bottom.map((row) => row.post_id), [1, 5, 2]);
});

test('发布日历按项目与日期合并平台，并取最需处理的状态', () => {
  const merged = mergeCalendarRows([
    { project_id: 'P1', title: '同一项目', business_id: 'ai_media', planned_at: '2026-11-24T20:00:00Z', platform: 'bilibili', account: 'B站', state: 'scheduled' },
    { project_id: 'P1', title: '同一项目', business_id: 'ai_media', planned_at: '2026-11-24T20:00:00Z', platform: 'douyin', account: '抖音', state: 'filled' },
    { project_id: 'P2', title: '另一项目', business_id: 'trade', planned_at: '2026-11-24T09:00:00Z', platform: 'youtube', account: 'YT', state: 'ready' },
  ]);
  const first = merged.find((row) => row.project_id === 'P1');
  assert.equal(merged.length, 2);
  assert.deepEqual(first.platforms, ['bilibili', 'douyin']);
  assert.equal(first.state, 'filled');
  assert.equal(first.targets.length, 2);
});

test('分组对比计算视频数、平均浏览和平均互动率', () => {
  const grouped = groupMetricRows([
    { project_id: 'P1', published_at: '2026-11-24T09:00:00Z', duration: 45, platform: 'douyin', handle: '主号', views: 1000, interaction_rate: 0.1 },
    { project_id: 'P2', published_at: '2026-11-24T10:00:00Z', duration: 50, platform: 'douyin', handle: '主号', views: 3000, interaction_rate: 0.2 },
    { project_id: 'P2', published_at: '2026-11-24T10:00:00Z', duration: 50, platform: 'xhs', handle: '小红书', views: null, interaction_rate: null },
  ], 'duration');
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].video_count, 2);
  assert.equal(grouped[0].average_views, 2000);
  assert.ok(Math.abs(grouped[0].average_interaction_rate - 0.15) < 1e-12);
});

test('同龄对比选择与目标天数最接近的实际采集点', () => {
  const selected = closestAgeSample([{ age_days: 1, views: 50 }, { age_days: 3, views: 90 }, { age_days: 7, views: 150 }], 2);
  assert.equal(selected.age_days, 1);
  assert.equal(selected.views, 50);
});

test('周任务下次运行时间覆盖当天、跨周与关闭', () => {
  assert.equal(nextWeeklyRun({ enabled: false, weekday: 1, time: '10:00' }, new Date('2026-11-23T01:00:00Z')), null);
  assert.equal(nextWeeklyRun({ enabled: true, weekday: 1, time: '10:00' }, new Date('2026-11-23T01:00:00Z')).toISOString(), '2026-11-23T02:00:00.000Z');
  assert.equal(nextWeeklyRun({ enabled: true, weekday: 1, time: '10:00' }, new Date('2026-11-23T02:01:00Z')).toISOString(), '2026-11-30T02:00:00.000Z');
  assert.equal(nextWeeklyRun({ enabled: true, weekday: 1, time: '10:00' }, new Date('2026-11-24T12:00:00Z')).toISOString(), '2026-11-30T02:00:00.000Z');
});

test('接口无口令返回 401，服务仅绑定 127.0.0.1，演示数据默认隐藏', async (t) => {
  const directory = temporary(t, 'publish-hub-server-');
  const db = openDatabase(join(directory, 'server.sqlite3'));
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  seedDemo(db);
  const server = listen({ port: 0, key: 'fixture-local-key', db, dist: resolve(ROOT, 'tests/fixtures/static') });
  await new Promise((resolveReady) => server.once('listening', resolveReady));
  t.after(async () => {
    await new Promise((resolveClose) => server.close(resolveClose));
    db.close();
  });
  const address = server.address();
  assert.equal(address.address, HOST);
  const unauthorized = await fetch(`http://${HOST}:${address.port}/api/summary`);
  assert.equal(unauthorized.status, 401);
  const authorized = await fetch(`http://${HOST}:${address.port}/api/summary`, { headers: { Authorization: 'Bearer fixture-local-key' } });
  assert.equal(authorized.status, 200);
  const hidden = await authorized.json();
  assert.equal(hidden.totals.videoCount, 0);
  const shownResponse = await fetch(`http://${HOST}:${address.port}/api/summary?demo=1`, { headers: { Authorization: 'Bearer fixture-local-key' } });
  const shown = await shownResponse.json();
  assert.ok(shown.totals.videoCount > 0);
  assert.ok(Array.isArray(shown.actions));
  assert.ok(Array.isArray(shown.topVideos));
  for (const business of ['ai_media', 'trade', 'drama']) {
    const filteredResponse = await fetch(`http://${HOST}:${address.port}/api/summary?demo=1&business=${business}`, { headers: { Authorization: 'Bearer fixture-local-key' } });
    assert.equal(filteredResponse.status, 200, `总览按业务线 ${business} 筛选应成功`);
    const filtered = await filteredResponse.json();
    assert.ok(filtered.businesses.every((item) => item.id === business));
  }

  const calendarResponse = await fetch(`http://${HOST}:${address.port}/api/calendar?demo=1&from=2026-11-24&to=2026-11-24`, { headers: { Authorization: 'Bearer fixture-local-key' } });
  const calendar = await calendarResponse.json();
  const ep32 = calendar.find((item) => item.project_id === 'DEMO-AI-EP32');
  assert.deepEqual(ep32.platforms.sort(), ['bilibili', 'douyin']);
  assert.equal(ep32.state, 'filled');

  const metricsResponse = await fetch(`http://${HOST}:${address.port}/api/metrics?demo=1&days=0`, { headers: { Authorization: 'Bearer fixture-local-key' } });
  const metrics = await metricsResponse.json();
  assert.ok(metrics.rankings.top.every((row) => row.views >= 1000));
  assert.ok(metrics.groupings.time.length > 0);
  assert.ok(metrics.platformShare.length > 0);

  const videoResponse = await fetch(`http://${HOST}:${address.port}/api/metrics?demo=1&project=DEMO-AI-EP31`, { headers: { Authorization: 'Bearer fixture-local-key' } });
  const video = await videoResponse.json();
  assert.equal(video.comparison.peer_project.id, 'DEMO-AI-SHORT11');
  assert.ok(video.comparison.peer.age_days >= 0);

  const previewResponse = await fetch(`http://${HOST}:${address.port}/api/collect-preview?demo=1&type=business&value=ai_media`, { headers: { Authorization: 'Bearer fixture-local-key' } });
  const preview = await previewResponse.json();
  assert.ok(preview.some((item) => item.platform === 'channels' && item.will_skip));
});

test('历史导入不把未发出或未公开的记录当成已发布', (t) => {
  const db = testDatabase(t);
  importTradeMeta(db, { directory: resolve(ROOT, 'tests/fixtures/trade-meta'), apply: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM projects WHERE id = 'FIXTURE-PENDING-001'").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM posts WHERE project_id = 'FIXTURE-PENDING-001'").get().count, 0);
  const directory = temporary(t, 'publish-hub-youtube-state-');
  const sourcePath = join(directory, 'uploads.sqlite3');
  const source = new DatabaseSync(sourcePath);
  source.exec(readFileSync(resolve(ROOT, 'tests/fixtures/youtube-uploads.sql'), 'utf8'));
  source.exec("INSERT INTO uploads VALUES ('FIXTURE-YT-ODD', 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd', 'weird', NULL, 'x')");
  source.close();
  importYoutube(db, { path: sourcePath, apply: true });
  assert.equal(db.prepare("SELECT state FROM posts WHERE project_id = 'FIXTURE-YT-001'").get().state, 'submitted');
  assert.equal(db.prepare("SELECT state FROM posts WHERE project_id = 'FIXTURE-YT-ODD'").get().state, 'unknown');
});

test('前端页面默认仅允许同源嵌入，不外传来源地址', async (t) => {
  const { createPublishHubServer, FRAME_ANCESTORS } = await import('../server/app.mjs');
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const directory = mkdtempSync(join(tmpdir(), 'publish-hub-frame-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dist = join(directory, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'index.html'), '<!doctype html><title>t</title>');
  const { openDatabase } = await import('../server/db.mjs');
  const db = openDatabase(join(directory, 'f.sqlite3'));
  t.after(() => db.close());
  const server = createPublishHubServer({ db, key: 'k', dist });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.address().port}/`);
  assert.equal(response.headers.get('content-security-policy'), FRAME_ANCESTORS);
  assert.match(FRAME_ANCESTORS, /^frame-ancestors 'self'/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
});

test('登录自启动配置：图形会话、退出自动恢复、只运行工作台服务', async () => {
  const { plistContent, label } = await import('../scripts/service.mjs');
  const xml = plistContent({ runtime: '/opt/node/bin/node', workDir: '/fixture/统一发布工作台', logDir: '/fixture/logs' });
  assert.match(xml, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:/);
  assert.equal(label, 'com.local.publish-hub');
  assert.match(xml, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(xml, /<key>KeepAlive<\/key><true\/>/);
  assert.match(xml, /<string>Aqua<\/string>/);
  assert.match(xml, /<string>\/fixture\/统一发布工作台\/server\/app\.mjs<\/string>/);
  assert.match(xml, /<key>Umask<\/key><integer>63<\/integer>/);
});
