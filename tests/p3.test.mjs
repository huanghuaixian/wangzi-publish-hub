import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db.mjs';
import {
  addBusinessNote,
  getProjectReview,
  getProjectTags,
  listBusinessNotes,
  markBusinessNoteDone,
  putProjectReview,
  putProjectTags,
} from '../server/analysis.mjs';
import { groupMetricRows, runWeeklyTick, updateWeeklySettings } from '../server/metrics.mjs';
import {
  buildWeeklyPayload,
  editWeeklyFindings,
  generateFindings,
  generateWeeklyReport,
  getWeeklyReport,
  weeklyReportCsv,
  weeklyReportMarkdown,
} from '../server/weekly-reports.mjs';
import {
  buildWeeklyFeishuCard,
  configureWeeklyNotification,
  sendWeeklyReportToFeishu,
  weeklyNotificationSettings,
} from '../server/weekly-notifications.mjs';
import { HOST, listen } from '../server/app.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function database(t) {
  const directory = mkdtempSync(join(tmpdir(), 'publish-hub-p3-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(join(directory, 'p3.sqlite3'));
  t.after(() => db.close());
  return db;
}

function localIso(year, month, day, hour = 0, minute = 0, second = 0) {
  return new Date(year, month - 1, day, hour, minute, second).toISOString();
}

function account(db, id, business = 'ai_media', platform = 'douyin') {
  db.prepare(`INSERT INTO accounts (id, business_id, platform, handle, driver, demo)
    VALUES (?, ?, ?, ?, 'api', 0)`).run(id, business, platform, id);
}

function project(db, id, { business = 'ai_media', duration = 45, publishedAt = null, platform = 'douyin', accountId = null, demo = 0 } = {}) {
  const assetId = Number(db.prepare(`INSERT INTO assets (business_id, sha256, path, title, duration, demo)
    VALUES (?, ?, ?, ?, ?, ?)`).run(business, `sha-${id}`, `/fixture/${id}.mp4`, id, duration, demo).lastInsertRowid);
  db.prepare(`INSERT INTO projects (id, business_id, asset_id, title, demo) VALUES (?, ?, ?, ?, ?)`)
    .run(id, business, assetId, id, demo);
  if (!publishedAt) return { assetId, postId: null };
  const postId = Number(db.prepare(`INSERT INTO posts
    (project_id, account_id, platform, permalink, published_at, state, external_key, demo)
    VALUES (?, ?, ?, ?, ?, 'published', ?, ?)`)
    .run(id, accountId, platform, `https://example.invalid/${id}`, publishedAt, `p3:${id}`, demo).lastInsertRowid);
  return { assetId, postId };
}

function sample(db, postId, ts, values = {}, demo = 0) {
  db.prepare(`INSERT INTO metric_samples
    (post_id, ts, views, likes, comments, shares, saves, trigger, demo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(postId, ts, values.views ?? null, values.likes ?? null, values.comments ?? null,
      values.shares ?? null, values.saves ?? null, demo ? 'demo' : 'weekly', demo);
}

test('标签与复盘 CRUD 校验枚举、字数和业务线备注隔离', (t) => {
  const db = database(t);
  project(db, 'TAG-A', { duration: 29, publishedAt: localIso(2026, 11, 2, 9) });
  project(db, 'TAG-B', { business: 'trade' });
  const tags = putProjectTags(db, 'TAG-A', { topics: ['AI', '工作流'], title_type: 'tutorial', hook: 'result_first' }, new Date(localIso(2026, 11, 5)));
  assert.deepEqual(tags.topics, ['AI', '工作流']);
  assert.equal(tags.duration_bucket, '< 30 秒');
  assert.equal(tags.time_slot, '08–12');
  assert.deepEqual(getProjectTags(db, 'TAG-A').topics, ['AI', '工作流']);
  assert.throws(() => putProjectTags(db, 'TAG-A', { topics: [], title_type: 'auto', hook: 'question' }), /标题类型无效/);
  assert.throws(() => putProjectTags(db, 'TAG-A', { topics: ['长'.repeat(21)], title_type: 'other', hook: 'other' }), /20 字/);

  const review = putProjectReview(db, 'TAG-A', {
    verdict: 'above', went_well: '开头清楚', change_next: '缩短铺垫', next_action: '继续结果先行',
    append_note: true, business_id: 'ai_media',
  }, new Date(localIso(2026, 11, 5, 9)));
  assert.equal(review.review.verdict, 'above');
  assert.equal(getProjectReview(db, 'TAG-A').review.next_action, '继续结果先行');
  assert.equal(listBusinessNotes(db, 'ai_media').length, 1);
  assert.throws(() => addBusinessNote(db, { businessId: 'trade', projectId: 'TAG-A', text: '越界' }), /别的业务线/);
  const done = markBusinessNoteDone(db, review.note.id, new Date(localIso(2026, 11, 6)));
  assert.ok(done.done_at);
  assert.equal(listBusinessNotes(db, 'ai_media').length, 0);
  assert.throws(() => putProjectReview(db, 'TAG-A', { verdict: 'great' }), /结论无效/);
});

test('标签 API 对非法枚举返回 400，业务接口均要求本地口令', async (t) => {
  const db = database(t);
  project(db, 'TAG-API');
  const server = listen({ port: 0, key: 'p3-local-key', db, dist: resolve(ROOT, 'tests/fixtures/static') });
  await new Promise((resolveReady) => server.once('listening', resolveReady));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const port = server.address().port;
  assert.equal((await fetch(`http://${HOST}:${port}/api/projects/TAG-API/tags`)).status, 401);
  const response = await fetch(`http://${HOST}:${port}/api/projects/TAG-API/tags`, {
    method: 'PUT', headers: { Authorization: 'Bearer p3-local-key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ topics: [], title_type: 'generated', hook: 'question' }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /标题类型无效/);
});

function weeklyFixture(t) {
  const db = database(t);
  account(db, 'weekly-main');
  const newPost = project(db, 'NEW', { accountId: 'weekly-main', publishedAt: localIso(2026, 11, 2, 0, 0) }).postId;
  sample(db, newPost, localIso(2026, 11, 8, 23, 59), { views: 100, comments: 5, saves: 1 });
  const oldPost = project(db, 'OLD', { accountId: 'weekly-main', publishedAt: localIso(2026, 10, 20, 12) }).postId;
  sample(db, oldPost, localIso(2026, 11, 1, 23, 59), { views: 200, likes: 10, comments: 5, saves: 2 });
  sample(db, oldPost, localIso(2026, 11, 8, 22), { views: 180, likes: 8, comments: 7, saves: 2 });
  const missingPost = project(db, 'MISSING', { accountId: 'weekly-main', publishedAt: localIso(2026, 10, 22, 12) }).postId;
  sample(db, missingPost, localIso(2026, 11, 8, 21), { views: 90, likes: 9 });
  project(db, 'SUNDAY', { accountId: 'weekly-main', publishedAt: localIso(2026, 11, 8, 23, 59) });
  project(db, 'NEXT-MONDAY', { accountId: 'weekly-main', publishedAt: localIso(2026, 11, 9, 0, 0) });
  return db;
}

test('周差值覆盖新发、跨周、缺上周点、NULL、负差值和本机周边界', (t) => {
  const db = weeklyFixture(t);
  db.prepare('UPDATE accounts SET credential_expires_at = ? WHERE id = ?').run(localIso(2026, 11, 12), 'weekly-main');
  const payload = buildWeeklyPayload(db, { weekStart: '2026-11-02', businessId: 'ai_media', demo: false });
  assert.equal(payload.published.videos, 2);
  assert.equal(payload.published.platform_posts, 2);
  assert.equal(payload.metrics.views, 80);
  assert.equal(payload.metrics.likes, -2);
  assert.equal(payload.metrics.comments, 7);
  assert.equal(payload.metrics.saves, 1);
  assert.equal(payload.metrics.interactions, 6);
  assert.equal(payload.metrics.missing_posts, 2);
  assert.equal(payload.metrics.negative_posts, 1);
  assert.ok(Math.abs(payload.metrics.interaction_rate - 0.075) < 1e-12);
  assert.ok(payload.metrics.detail.find((item) => item.project_id === 'MISSING').missing);
  assert.equal(payload.videos.some((item) => item.project_id === 'NEXT-MONDAY'), false);
  assert.ok(payload.needs_attention.some((item) => item.text.includes('授权将到期')));
});

test('粉丝净增与 8 周折线保留缺周和缺快照账号', (t) => {
  const db = database(t);
  account(db, 'followers-ok');
  account(db, 'followers-missing', 'ai_media', 'bilibili');
  db.prepare(`INSERT INTO account_snapshots (account_id, ts, followers, trigger, demo) VALUES (?, ?, 100, 'weekly', 0)`)
    .run('followers-ok', localIso(2026, 11, 1, 20));
  db.prepare(`INSERT INTO account_snapshots (account_id, ts, followers, trigger, demo) VALUES (?, ?, 125, 'weekly', 0)`)
    .run('followers-ok', localIso(2026, 11, 8, 20));
  db.prepare(`INSERT INTO account_snapshots (account_id, ts, followers, trigger, demo) VALUES (?, ?, 50, 'weekly', 0)`)
    .run('followers-missing', localIso(2026, 11, 8, 20));
  const followers = buildWeeklyPayload(db, { weekStart: '2026-11-02', businessId: 'ai_media', demo: false }).followers;
  assert.equal(followers.net, 25);
  assert.equal(followers.missing_accounts, 1);
  const points = followers.series.find((item) => item.id === 'followers-ok').points;
  assert.equal(points.length, 8);
  assert.equal(points.filter((item) => item.followers == null).length, 6);
  assert.deepEqual(points.slice(-2).map((item) => item.followers), [100, 125]);
});

test('分组含未标注、样本标记、中位数、topic 多计和精确时长档', () => {
  const rows = [
    { project_id: 'A', duration: 29, published_at: localIso(2026, 11, 2, 7), title_type: null, hook: null, topics: '[]', views: 100, interaction_rate: .1 },
    { project_id: 'B', duration: 30, published_at: localIso(2026, 11, 2, 9), title_type: 'list', hook: 'number', topics: '["AI","效率"]', views: 300, interaction_rate: .2 },
    { project_id: 'C', duration: 61, published_at: localIso(2026, 11, 2, 23), title_type: 'list', hook: 'number', topics: '["AI"]', views: 200, interaction_rate: .15 },
  ];
  const title = groupMetricRows(rows, 'title_type');
  assert.equal(title.find((item) => item.key === '未标注').video_count, 1);
  assert.equal(title.find((item) => item.key === 'list').sample_small, true);
  assert.equal(title.find((item) => item.key === 'list').median_views, 250);
  const topics = groupMetricRows(rows, 'topic');
  assert.equal(topics.find((item) => item.key === 'AI').video_count, 2);
  assert.equal(topics.find((item) => item.key === '效率').video_count, 1);
  assert.equal(groupMetricRows(rows, 'duration').length, 3);
  assert.deepEqual(groupMetricRows(rows, 'time').map((item) => item.key).sort(), ['08 点前', '08–12', '22 点后'].sort());
});

test('同龄第 N 天接口取最近采集点并返回实际天数分布，CSV 带核对列', async (t) => {
  const db = database(t);
  account(db, 'age-main');
  const postId = project(db, 'AGE', { accountId: 'age-main', publishedAt: localIso(2026, 11, 1, 12) }).postId;
  putProjectTags(db, 'AGE', { topics: ['AI'], title_type: 'number', hook: 'number' });
  sample(db, postId, localIso(2026, 11, 3, 12), { views: 20, likes: 2 });
  sample(db, postId, localIso(2026, 11, 5, 12), { views: 40, likes: 4 });
  const server = listen({ port: 0, key: 'p3-age-key', db, dist: resolve(ROOT, 'tests/fixtures/static') });
  await new Promise((resolveReady) => server.once('listening', resolveReady));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const base = `http://${HOST}:${server.address().port}`;
  const headers = { Authorization: 'Bearer p3-age-key' };
  const metrics = await (await fetch(`${base}/api/metrics?days=0&age_days=3`, { headers })).json();
  assert.equal(metrics.rows[0].views, 20);
  assert.equal(metrics.rows[0].age_days, 2);
  assert.deepEqual(metrics.age_distribution, { min: 2, max: 2 });
  const csv = await (await fetch(`${base}/api/metrics/export.csv?days=0&age_days=3`, { headers })).text();
  for (const header of ['title_type', 'hook', 'topics', 'duration_bucket', 'time_slot', 'age_days', 'collected_at', 'permalink']) assert.match(csv, new RegExp(header));
  assert.match(csv, /https:\/\/example\.invalid\/AGE/);
});

test('发现规则接受刚好 30%、拒绝不足两条、读取定时警告且最多 6 条', (t) => {
  const db = database(t);
  db.prepare(`INSERT INTO logs (business_id, action, detail, created_at, demo)
    VALUES ('ai_media', 'browser.schedule.warning', '假警告', ?, 0)`).run(localIso(2026, 11, 4));
  const videos = [
    { project_id: 'A1', title_type: 'list', hook: 'number', time_slot: '08–12', topics: [], views: 130, interaction_rate: .13 },
    { project_id: 'A2', title_type: 'list', hook: 'number', time_slot: '08–12', topics: [], views: 130, interaction_rate: .13 },
    { project_id: 'B1', title_type: 'story', hook: 'story', time_slot: '18–22', topics: [], views: 100, interaction_rate: .1 },
    { project_id: 'B2', title_type: 'story', hook: 'story', time_slot: '18–22', topics: [], views: 100, interaction_rate: .1 },
    { project_id: 'ONLY', title_type: 'question', hook: 'pain', time_slot: '22 点后', topics: [], views: 1000, interaction_rate: .9 },
  ];
  const bounds = { startIso: localIso(2026, 11, 2), endIso: localIso(2026, 11, 9) };
  const findings = generateFindings(db, { videos, businessId: 'ai_media', demo: false, bounds });
  assert.ok(findings.some((item) => item.includes('至少30%')));
  assert.ok(findings.some((item) => item.includes('定时')));
  assert.equal(findings.some((item) => item.includes('question')), false);
  assert.ok(findings.length <= 6);
  assert.ok(findings.every((item) => [...item].length <= 80));
});

test('周报唯一键、重新生成保留手工发现，每周 tick 自动生成上周四份报告', (t) => {
  const db = database(t);
  const first = generateWeeklyReport(db, { weekStart: '2026-11-02', businessId: 'all', now: new Date(localIso(2026, 11, 10)) });
  editWeeklyFindings(db, first.id, { findingsText: '人工发现保留' });
  const second = generateWeeklyReport(db, { weekStart: '2026-11-02', businessId: 'all', now: new Date(localIso(2026, 11, 11)) });
  assert.equal(second.id, first.id);
  assert.equal(getWeeklyReport(db, first.id).findings_text, '人工发现保留');
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM weekly_reports WHERE week_start='2026-11-02' AND business_id='all'").get().count, 1);

  updateWeeklySettings(db, { enabled: true, weekday: 1, time: '10:00' }, new Date(2026, 10, 15, 12));
  const run = runWeeklyTick(db, new Date(2026, 10, 16, 10, 0, 1));
  assert.ok(run && !run.duplicate);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM weekly_reports WHERE week_start='2026-11-09' AND trigger='weekly'").get().count, 4);
});

test('Markdown 与 CSV 导出包含固定结构、采集时间和永久链接', (t) => {
  const db = database(t);
  account(db, 'export-main');
  const postId = project(db, 'EXPORT', { accountId: 'export-main', publishedAt: localIso(2026, 11, 3, 12) }).postId;
  sample(db, postId, localIso(2026, 11, 8, 12), { views: 100, likes: 10 });
  const report = generateWeeklyReport(db, { weekStart: '2026-11-02', businessId: 'ai_media' });
  const markdown = weeklyReportMarkdown(report);
  for (const heading of ['# 周报', '## 核心指标', '## 各业务线', '## 本周发布的视频', '## 粉丝变化', '## 本周发现', '## 需要处理']) assert.match(markdown, new RegExp(heading));
  const csv = weeklyReportCsv(report);
  assert.match(csv, /permalink,collected_at/);
  assert.match(csv, /https:\/\/example\.invalid\/EXPORT/);
  assert.match(csv, /2026-/);
});

test('飞书默认关闭，假发送卡片不含 webhook 和 localKey，失败不重试并记日志', async (t) => {
  const db = database(t);
  const report = generateWeeklyReport(db, { weekStart: '2026-11-02', businessId: 'all' });
  assert.equal(weeklyNotificationSettings(db).enabled, false);
  const written = [];
  assert.throws(() => configureWeeklyNotification(db, { enabled: true, webhook: 'https://example.invalid/hook' }, {
    writer: (reference, value) => written.push([reference, value]),
  }), /只接受飞书群机器人/);
  assert.equal(written.length, 0);
  configureWeeklyNotification(db, { enabled: true, webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/fixture-token', signing_secret: 'fixture-sign' }, {
    writer: (reference, value) => written.push([reference, value]),
  });
  assert.equal(written.length, 2);
  const card = buildWeeklyFeishuCard(report, { localUrl: 'http://127.0.0.1:3300/?key=localKey-secret' });
  const cardText = JSON.stringify(card);
  assert.doesNotMatch(cardText, /example\.invalid\/hook|fixture-token/);
  assert.doesNotMatch(cardText, /localKey-secret/);

  let calls = 0;
  const sent = await sendWeeklyReportToFeishu(db, report, {
    readCredential: async (reference) => reference.includes('signing') ? 'fixture-sign' : 'https://example.invalid/hook',
    fetchImpl: async (url, init) => { calls += 1; assert.match(url, /^https:\/\/example\.invalid\/hook/); assert.doesNotMatch(init.body, /hook|localKey/); return { ok: true, json: async () => ({ code: 0 }) }; },
  });
  assert.deepEqual(sent, { sent: true });
  assert.equal(calls, 1);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT detail FROM logs WHERE action='weekly.feishu.sent'").get()), /example\.invalid/);

  calls = 0;
  await assert.rejects(() => sendWeeklyReportToFeishu(db, report, {
    readCredential: async (reference) => reference.includes('signing') ? 'fixture-sign' : 'https://example.invalid/hook',
    fetchImpl: async () => { calls += 1; return { ok: false, status: 500, json: async () => ({}) }; },
  }), /飞书返回 500/);
  assert.equal(calls, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action='weekly.feishu.failed'").get().count, 1);
});

test('demo 周报与真实周报数据互不混合', (t) => {
  const db = database(t);
  account(db, 'mix-main');
  const realPost = project(db, 'REAL', { accountId: 'mix-main', publishedAt: localIso(2026, 11, 3), demo: 0 }).postId;
  sample(db, realPost, localIso(2026, 11, 8), { views: 10 }, 0);
  const demoPost = project(db, 'DEMO', { accountId: 'mix-main', publishedAt: localIso(2026, 11, 4), demo: 1 }).postId;
  sample(db, demoPost, localIso(2026, 11, 8), { views: 100 }, 1);
  const real = generateWeeklyReport(db, { weekStart: '2026-11-02', businessId: 'all', demo: false });
  const demo = generateWeeklyReport(db, { weekStart: '2026-11-02', businessId: 'all', demo: true });
  assert.deepEqual(real.payload.videos.map((item) => item.project_id), ['REAL']);
  assert.deepEqual(demo.payload.videos.map((item) => item.project_id), ['DEMO']);
  assert.notEqual(real.id, demo.id);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM weekly_reports WHERE week_start='2026-11-02' AND business_id='all'").get().count, 2);
});

test('周报使用周结束后那次每周采集（周一 10:00）的数据，相邻两周差值首尾相接', (t) => {
  const db = database(t);
  account(db, 'monday-run');
  const run = (finishedLocal) => db.prepare(`INSERT INTO collect_runs (scope_type, trigger, started_at, finished_at, status, demo)
    VALUES ('all', 'weekly', ?, ?, 'completed', 0)`).run(finishedLocal, finishedLocal);
  // 周三发布；第一次采集是下周一 10:00 的每周任务
  const postId = project(db, 'WED', { accountId: 'monday-run', publishedAt: localIso(2026, 11, 4, 20) }).postId;
  run(localIso(2026, 11, 9, 10, 5));
  sample(db, postId, localIso(2026, 11, 9, 10, 2), { views: 500, likes: 20 });
  run(localIso(2026, 11, 16, 10, 5));
  sample(db, postId, localIso(2026, 11, 16, 10, 2), { views: 800, likes: 30 });
  // 周报生成于周一采集完成之后；晚于截止点的手动采集不计入
  sample(db, postId, localIso(2026, 11, 16, 15), { views: 9999, likes: 999 });
  const now = new Date(localIso(2026, 11, 16, 16));
  const first = buildWeeklyPayload(db, { weekStart: '2026-11-02', businessId: 'ai_media', demo: false, now });
  assert.equal(first.metrics.missing_posts, 0);
  assert.equal(first.metrics.views, 500);
  const second = buildWeeklyPayload(db, { weekStart: '2026-11-09', businessId: 'ai_media', demo: false, now });
  assert.equal(second.metrics.views, 300);
  assert.equal(second.metrics.likes, 10);
  assert.equal(first.metrics.views + second.metrics.views, 800);
});
