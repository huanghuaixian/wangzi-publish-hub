import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { calendar, summary } from '../server/app.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function fixture(t) {
  const dir = mkdtempSync(resolve(tmpdir(), 'pubhub-calendar-fix-'));
  const db = openDatabase(resolve(dir, 'test.sqlite3'));
  t.after(() => db.close());
  const accounts = [
    ['ai-fb', 'ai_media', 'facebook', 'AI Facebook', 0],
    ['ai-x', 'ai_media', 'x', 'AI X', 0],
    ['ai-wechat', 'ai_media', 'wechat_mp', '公众号', 0],
    ['ai-zhihu', 'ai_media', 'zhihu', '知乎', 0],
    ['trade-yt', 'trade', 'youtube', '外贸 YouTube', 0],
    ['demo-fb', 'ai_media', 'facebook', '演示 Facebook', 1],
  ];
  const insertAccount = db.prepare(`INSERT INTO accounts
    (id,business_id,platform,handle,driver,status,login_required,demo) VALUES (?,?,?,?,'api','configured',0,?)`);
  for (const row of accounts) insertAccount.run(...row);
  return db;
}

function asset(db, business, suffix) {
  return Number(db.prepare('INSERT INTO assets(business_id,sha256,path,title,demo) VALUES(?,?,?,?,0)')
    .run(business, `calendar-${suffix}`, `/tmp/${suffix}.mp4`, suffix).lastInsertRowid);
}

function project(db, id, business = 'ai_media', demo = 0) {
  const assetId = asset(db, business, id);
  db.prepare('INSERT INTO projects(id,business_id,asset_id,title,demo) VALUES(?,?,?,?,?)')
    .run(id, business, assetId, `标题 ${id}`, demo);
  return assetId;
}

test('日历按 post 实际时间和已发布回退时间归入北京日期，并合并同工程多平台', (t) => {
  const db = fixture(t);
  project(db, 'P-IMMEDIATE');
  db.prepare(`INSERT INTO posts(project_id,account_id,platform,published_at,state,created_at,demo)
    VALUES('P-IMMEDIATE','ai-fb','facebook','2026-11-27T23:30:00Z','published','2026-11-27T23:31:00Z',0)`).run();
  db.prepare(`INSERT INTO posts(project_id,account_id,platform,published_at,state,created_at,demo)
    VALUES('P-IMMEDIATE','ai-x','x','2026-11-28T01:00:00Z','published','2026-11-28T01:01:00Z',0)`).run();

  project(db, 'P-CREATED');
  db.prepare(`INSERT INTO posts(project_id,account_id,platform,published_at,scheduled_at,state,created_at,demo)
    VALUES('P-CREATED','ai-fb','facebook',NULL,NULL,'published','2026-11-27T23:40:00Z',0)`).run();

  const rows = calendar(db, new URL('http://local/api/calendar?from=2026-11-28&to=2026-11-28&business=ai_media'));
  const immediate = rows.find((row) => row.project_id === 'P-IMMEDIATE');
  assert.equal(immediate.calendar_date, '2026-11-28');
  assert.deepEqual(immediate.platforms.sort(), ['facebook', 'x']);
  assert.equal(immediate.targets.length, 2);
  assert.equal(rows.find((row) => row.project_id === 'P-CREATED').calendar_date, '2026-11-28');
});

test('文章确认发布和已填未确认任务进入日历并保留文章跳转信息', (t) => {
  const db = fixture(t);
  db.prepare(`INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform,updated_at)
    VALUES('article-published','ai-wechat','已发布文章','filled','complete','{}','wechat_mp','2026-11-27T20:00:00Z')`).run();
  db.prepare(`INSERT INTO article_posts(article_id,platform,account_id,state,confirmed_at,demo)
    VALUES('article-published','wechat_mp','ai-wechat','published','2026-11-27T23:30:00Z',0)`).run();
  db.prepare(`INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform,updated_at)
    VALUES('article-filled','ai-zhihu','待点发布文章','filled','complete','{}','zhihu','2026-11-28T00:10:00Z')`).run();

  const rows = calendar(db, new URL('http://local/api/calendar?from=2026-11-28&to=2026-11-28&business=ai_media'));
  const published = rows.find((row) => row.article_id === 'article-published');
  const filled = rows.find((row) => row.article_id === 'article-filled');
  assert.deepEqual([published.kind, published.state, published.action_page, published.action_platform], ['article', 'published', 'articles', 'wechat_mp']);
  assert.deepEqual([filled.kind, filled.state, filled.action_page, filled.action_platform], ['article', 'filled', 'articles', 'zhihu']);
});

test('日历业务线和演示开关隔离', (t) => {
  const db = fixture(t);
  project(db, 'P-AI');
  project(db, 'P-TRADE', 'trade');
  project(db, 'P-DEMO', 'ai_media', 1);
  db.prepare("INSERT INTO posts(project_id,account_id,platform,published_at,state,demo) VALUES('P-AI','ai-fb','facebook','2026-11-28T01:00:00Z','published',0)").run();
  db.prepare("INSERT INTO posts(project_id,account_id,platform,published_at,state,demo) VALUES('P-TRADE','trade-yt','youtube','2026-11-28T01:00:00Z','published',0)").run();
  db.prepare("INSERT INTO posts(project_id,account_id,platform,published_at,state,demo) VALUES('P-DEMO','demo-fb','facebook','2026-11-28T01:00:00Z','published',1)").run();
  const ai = calendar(db, new URL('http://local/api/calendar?from=2026-11-28&to=2026-11-28&business=ai_media'));
  assert.deepEqual(ai.map((row) => row.project_id), ['P-AI']);
  const allWithDemo = calendar(db, new URL('http://local/api/calendar?from=2026-11-28&to=2026-11-28&business=all&demo=1'));
  assert.deepEqual(new Set(allWithDemo.map((row) => row.project_id)), new Set(['P-AI', 'P-TRADE', 'P-DEMO']));
});

test('总览本周日程与日历共用实际发布时间口径', (t) => {
  const db = fixture(t);
  const now = new Date();
  const monday = new Date(now);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  const sunday = new Date(monday); sunday.setDate(monday.getDate() + 6);
  const dateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  project(db, 'P-WEEK');
  db.prepare("INSERT INTO posts(project_id,account_id,platform,published_at,state,demo) VALUES('P-WEEK','ai-fb','facebook',?,'published',0)")
    .run(`${dateKey(monday)}T12:00:00+08:00`);
  const overview = summary(db, new URL('http://local/api/summary?business=ai_media'));
  const week = calendar(db, new URL(`http://local/api/calendar?from=${dateKey(monday)}&to=${dateKey(sunday)}&business=ai_media`));
  assert.deepEqual(overview.schedule.map((row) => row.project_id), week.map((row) => row.project_id));
  assert.deepEqual(overview.schedule.map((row) => row.planned_at), week.map((row) => row.planned_at));
});

test('顶栏导航只渲染页面文字，不保留阶段字段或 P9 标签', () => {
  const source = readFileSync(resolve(ROOT, 'src/PublishHub.tsx'), 'utf8');
  const constants = readFileSync(resolve(ROOT, 'src/lib/constants.ts'), 'utf8');
  const nav = constants.slice(constants.indexOf('const NAV = ['), constants.indexOf('const PAGE_TITLES'));
  const header = source.slice(source.indexOf('<header className="pubhub-header"'), source.indexOf('</header>'));
  assert.doesNotMatch(nav, /['"]P\d+['"]/);
  assert.match(header, /NAV\.map\(\(\[id, title\]\)/);
  assert.doesNotMatch(header, /phase|<small>\{phase\}/);
});
