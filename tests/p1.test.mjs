import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import {
  approvalHashForJob,
  approveJob,
  computeApprovalHash,
  generateHandoff,
  setExternalRef,
  markUnknownReviewed,
  normalizePlannedAt,
  runPreflight,
  shellQuote,
  syncJobResult,
  updateJobDraft,
} from '../server/publishing.mjs';
import { collectYoutube } from '../server/collectors/youtube.mjs';
import { runRegisteredCollectors } from '../server/collectors/index.mjs';
import { HOST, calendar, listen, summary } from '../server/app.mjs';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor } from '../src/publish-utils.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function temporary(t, prefix = 'publish-hub-p1-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function database(t) {
  const directory = temporary(t);
  const db = openDatabase(join(directory, 'test.sqlite3'));
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  db.prepare("UPDATE accounts SET remote_id = 'UC-demo-trade-channel', status = 'configured' WHERE id = 'trade-youtube-main'").run();
  db.prepare("UPDATE accounts SET remote_id = 'demo-trade-fb-page', status = 'configured' WHERE id = 'trade-facebook-main'").run();
  db.prepare("UPDATE accounts SET remote_id = 'demo-trade-ig-account', status = 'configured' WHERE id = 'trade-instagram-main'").run();
  t.after(() => db.close());
  return { db, directory };
}

function fixtureJob(t, platform = 'instagram', input = {}) {
  const { db, directory } = database(t);
  const path = input.path || join(directory, '含 空格视频.mp4');
  writeFileSync(path, 'offline-video-fixture');
  const sha = input.sha || 'a'.repeat(64);
  const assetId = Number(db.prepare(`
    INSERT INTO assets (business_id, sha256, path, title, duration, width, height, fps, vcodec, acodec, size, faststart)
    VALUES ('trade', ?, ?, '离线素材', 30, 1080, 1920, 30, 'h264', 'aac', 1000, 1)
  `).run(sha, path).lastInsertRowid);
  const projectId = input.projectId || `P1_${platform}_${Math.random().toString(16).slice(2)}`;
  db.prepare(`INSERT INTO projects (id, business_id, asset_id, title, planned_at) VALUES (?, 'trade', ?, '离线工程', '2026-11-26T09:00:00Z')`).run(projectId, assetId);
  const accountId = `trade-${platform}-main`;
  const copy = input.copy || (platform === 'youtube'
    ? { title: 'Offline title', description: 'Offline description', privacy_status: 'private', made_for_kids: false, english_reviewed: true, comparison_reviewed: true, warnings_acknowledged: true }
    : { caption: 'Offline caption', english_reviewed: true, comparison_reviewed: true, warnings_acknowledged: true });
  const jobId = Number(db.prepare(`
    INSERT INTO jobs (project_id, account_id, asset_id, copy_json, scheduled_at, state)
    VALUES (?, ?, ?, ?, '2026-11-26T09:00:00Z', 'draft')
  `).run(projectId, accountId, assetId, JSON.stringify(copy)).lastInsertRowid);
  return { db, directory, path, sha, assetId, projectId, jobId, copy, accountId };
}

function probe(overrides = {}) {
  return { duration: 30, width: 1080, height: 1920, fps: 30, vcodec: 'h264', acodec: 'aac', size: 1000, faststart: true, ...overrides };
}

test('已有发布记录的任务不能被保存或重新预检，即使状态被误改', async (t) => {
  const item = fixtureJob(t);
  item.db.prepare("INSERT INTO posts (job_id,project_id,account_id,platform,state) VALUES (?,?,?,'instagram','published')").run(item.jobId, item.projectId, item.accountId);
  item.db.prepare("UPDATE jobs SET state='ready' WHERE id=?").run(item.jobId);
  assert.throws(() => updateJobDraft(item.db, item.jobId, { copy: { caption: 'changed' } }), /已有发布记录/);
  await assert.rejects(runPreflight(item.db, item.jobId), /已有发布记录/);
  assert.equal(item.db.prepare('SELECT state FROM jobs WHERE id=?').get(item.jobId).state, 'ready');
});

async function preflight(t, platform, probeResult, input = {}) {
  const fixture = fixtureJob(t, platform, input);
  const result = await runPreflight(fixture.db, fixture.jobId, {
    sha256File: async () => fixture.sha,
    probeVideo: () => probeResult,
    metaRecords: input.metaRecords || { records: [] },
    youtubeRows: input.youtubeRows || { rows: [] },
  });
  return { ...fixture, result };
}

test('approval_hash 对素材、账号、文案和计划时间逐项敏感，改稿会撤销批准并留日志', (t) => {
  const base = { assetSha256: 'a'.repeat(64), accountId: 'A', copy: { caption: 'x' }, scheduledAt: '2026-01-01' };
  const hash = computeApprovalHash(base);
  assert.notEqual(hash, computeApprovalHash({ ...base, assetSha256: 'b'.repeat(64) }));
  assert.notEqual(hash, computeApprovalHash({ ...base, accountId: 'B' }));
  assert.notEqual(hash, computeApprovalHash({ ...base, copy: { caption: 'y' } }));
  assert.notEqual(hash, computeApprovalHash({ ...base, scheduledAt: '2026-01-02' }));

  const fixture = fixtureJob(t);
  const approvalHash = approvalHashForJob(fixture.db, fixture.jobId);
  fixture.db.prepare("UPDATE jobs SET state = 'approved', approval_hash = ?, approved_at = '2026-01-01' WHERE id = ?").run(approvalHash, fixture.jobId);
  fixture.db.prepare("INSERT INTO approvals (job_id, actor, approval_hash, approved_at) VALUES (?, 'tester', ?, '2026-01-01')").run(fixture.jobId, approvalHash);
  const updated = updateJobDraft(fixture.db, fixture.jobId, { copy: { ...fixture.copy, caption: 'changed' } });
  assert.equal(updated.state, 'draft');
  assert.equal(updated.approval_hash, null);
  assert.equal(updated.approvalInvalidated, true);
  assert.equal(fixture.db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action = 'approval.invalidated'").get().count, 1);
  assert.ok(fixture.db.prepare('SELECT invalidated_at FROM approvals WHERE job_id = ?').get(fixture.jobId).invalidated_at);

  const changes = [
    (item) => {
      const secondPath = join(item.directory, 'second.mp4');
      writeFileSync(secondPath, 'second');
      const secondAsset = Number(item.db.prepare("INSERT INTO assets (business_id, sha256, path, title) VALUES ('trade', ?, ?, 'second')").run('f'.repeat(64), secondPath).lastInsertRowid);
      return { assetId: secondAsset };
    },
    () => ({ accountId: 'trade-facebook-main' }),
    (item) => ({ copy: { ...item.copy, caption: 'another-copy' } }),
    () => ({ scheduledAt: '2026-12-01T09:00:00Z' }),
  ];
  for (const change of changes) {
    const item = fixtureJob(t);
    const itemHash = approvalHashForJob(item.db, item.jobId);
    item.db.prepare("UPDATE jobs SET state = 'approved', approval_hash = ?, approved_at = '2026-01-01' WHERE id = ?").run(itemHash, item.jobId);
    const result = updateJobDraft(item.db, item.jobId, change(item));
    assert.equal(result.state, 'draft');
    assert.equal(result.approval_hash, null);
    assert.equal(item.db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action = 'approval.invalidated'").get().count, 1);
  }
});

test('预检后改文案退回草稿，空预检与过期预检不能批准，无改动保存保留 ready', async (t) => {
  const changed = await preflight(t, 'instagram', probe());
  assert.equal(changed.result.ready, true);
  const saved = updateJobDraft(changed.db, changed.jobId, { copy: changed.copy });
  assert.equal(saved.state, 'ready');
  const edited = updateJobDraft(changed.db, changed.jobId, { copy: { ...changed.copy, caption: 'changed after preflight' } });
  assert.equal(edited.state, 'draft');
  assert.equal(edited.checks.length, 0);
  assert.throws(() => approveJob(changed.db, changed.jobId), /只有预检全过/);

  const empty = fixtureJob(t);
  empty.db.prepare("UPDATE jobs SET state='ready', checks_json='[]', preflight_hash=? WHERE id=?")
    .run(approvalHashForJob(empty.db, empty.jobId), empty.jobId);
  assert.throws(() => approveJob(empty.db, empty.jobId), /缺少有效预检/);

  const stale = fixtureJob(t);
  stale.db.prepare("UPDATE jobs SET state='ready', checks_json=?, preflight_hash=? WHERE id=?")
    .run(JSON.stringify([{ id: 'ok', status: 'pass' }]), approvalHashForJob(stale.db, stale.jobId), stale.jobId);
  stale.db.prepare("UPDATE jobs SET copy_json=? WHERE id=?").run(JSON.stringify({ ...stale.copy, caption: 'bypassed update' }), stale.jobId);
  assert.throws(() => approveJob(stale.db, stale.jobId), /内容已改变/);
});

test('计划时间统一按北京时间规范化，回显往返和日历日期不偏移', (t) => {
  assert.equal(normalizePlannedAt('2026-11-30T20:00'), '2026-11-30T20:00+08:00');
  assert.equal(normalizePlannedAt('2026-11-30T20:00:30'), '2026-11-30T20:00:30+08:00');
  assert.equal(normalizePlannedAt('2026-11-30T20:00+08:00'), '2026-11-30T20:00+08:00');
  assert.equal(normalizePlannedAt('2026-11-30T12:00:00Z'), '2026-11-30T12:00:00Z');
  assert.throws(() => normalizePlannedAt('2026/11/30 20:00'), /格式无效/);
  assert.equal(beijingDateTimeInput('2026-11-30T12:00:00Z'), '2026-11-30T20:00');
  assert.equal(beijingDateTimeInput('2026-11-30T20:00+08:00'), '2026-11-30T20:00');

  const fixture = fixtureJob(t);
  fixture.db.prepare("UPDATE projects SET planned_at='2026-11-27T23:00:00Z' WHERE id=?").run(fixture.projectId);
  fixture.db.prepare('UPDATE jobs SET scheduled_at=NULL WHERE id=?').run(fixture.jobId);
  const rows = calendar(fixture.db, new URL('http://local/api/calendar?from=2026-11-28&to=2026-11-28&business=trade'));
  assert.equal(rows.some((row) => row.project_id === fixture.projectId), true);

  fixture.db.prepare("UPDATE projects SET planned_at='2026-11-30T20:00+08:00' WHERE id=?").run(fixture.projectId);
  fixture.db.prepare("UPDATE jobs SET scheduled_at='2026-11-30T20:00+08:00',state='approved' WHERE id=?").run(fixture.jobId);
  const hash = approvalHashForJob(fixture.db, fixture.jobId);
  fixture.db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(hash, fixture.jobId);
  const unchanged = updateJobDraft(fixture.db, fixture.jobId, { plannedAt: '2026-11-30T20:00+08:00', scheduledAt: '2026-11-30T20:00+08:00' });
  assert.equal(unchanged.state, 'approved');
  assert.equal(unchanged.approval_hash, hash);

  // 编辑器回显后原样保存：写法不同但时刻相同，必须保留原值、不作废批准
  for (const stored of ['2026-11-30T20:00:00+08:00', '2026-11-30T12:00:00.000Z']) {
    fixture.db.prepare('UPDATE projects SET planned_at=? WHERE id=?').run(stored, fixture.projectId);
    fixture.db.prepare("UPDATE jobs SET scheduled_at=?,state='approved' WHERE id=?").run(stored, fixture.jobId);
    const storedHash = approvalHashForJob(fixture.db, fixture.jobId);
    fixture.db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(storedHash, fixture.jobId);
    const fromEditor = beijingDateTimeInput(stored);
    const resaved = updateJobDraft(fixture.db, fixture.jobId, { plannedAt: fromEditor, scheduledAt: fromEditor });
    assert.equal(resaved.state, 'approved');
    assert.equal(resaved.scheduled_at, stored);
    assert.equal(resaved.approval_hash, storedHash);
  }
});

test('全部业务线打开 AI 工程时按工程业务线保存且保留隐藏文案字段', () => {
  const form = {
    humanReviewed: true, aiCheckConfirmed: false, warningsAcknowledged: true,
    englishReviewed: false, comparisonReviewed: false, madeForKids: 'false',
    domestic: {}, extended: {
      facebook: { body: 'AI Facebook 正文' },
      youtube: { title: 'AI 标题', desc: 'AI 说明', tags: ['AI'], visibility: 'public', madeForKids: false },
    },
  };
  const facebook = editorCopyFor({ platform: 'facebook', copy: { body: '旧正文', cover_ratios: ['16x9'], ai_generated: true } }, form, 'ai_media', false);
  assert.equal(facebook.body, 'AI Facebook 正文');
  assert.deepEqual(facebook.cover_ratios, ['16x9']);
  assert.equal(facebook.ai_generated, true);
  const youtube = editorCopyFor({ platform: 'youtube', copy: { desc: '旧说明', visibility: 'unlisted', cover_ratios: ['16x9'], category_hint: '科技' } }, form, 'ai_media', false);
  assert.equal(youtube.desc, 'AI 说明');
  assert.equal(youtube.visibility, 'public');
  assert.deepEqual(youtube.cover_ratios, ['16x9']);
  assert.equal(youtube.category_hint, '科技');

  const source = readFileSync(resolve(ROOT, 'src/components/VideoWorkspace.tsx'), 'utf8');
  const editorSource = source;
  assert.match(editorSource, /projectApi\.data\?\.project\?\.business_id \|\| newBusiness/);
  assert.match(editorSource, /disabled=\{!activeBusiness \|\| !form\.id/);
  assert.doesNotMatch(editorSource, /business === 'all' \? 'trade' : business/);
});

test('发布队列全部筛选直接传给后端', () => {
  const source = readFileSync(resolve(ROOT, 'src/components/FlatFilledQueue.tsx'), 'utf8');
  const queue = source;
  assert.match(queue, /const activeBusiness = business;/);
  assert.match(queue, /`\/queue\?business=\$\{activeBusiness\}`/);
});

test('废弃批准码接口已从服务端删除', () => {
  const source = `${readFileSync(resolve(ROOT, 'server/app.mjs'), 'utf8')}\n${readFileSync(resolve(ROOT, 'server/publishing.mjs'), 'utf8')}`;
  for (const name of [['approval', 'code'].join('-'), ['approval', 'Codes'].join(''), ['create', 'Approval', 'Code'].join('')]) assert.equal(source.includes(name), false);
});

test('接口错误只有 401 提示检查本地口令', () => {
  assert.match(apiErrorHint(401), /本地口令/);
  assert.doesNotMatch(apiErrorHint(400), /口令/);
  assert.match(apiErrorHint(400), /接口报错/);
  const source = readFileSync(resolve(ROOT, 'src/lib/api.ts'), 'utf8');
  assert.match(source, /status: error\.status \|\| null/);
});

test('总览返回失败任务、按工程合并草稿和待发布文章并带跳转目标', (t) => {
  const fixture = fixtureJob(t);
  fixture.db.prepare("UPDATE jobs SET state='failed',failure_reason='离线失败' WHERE id=?").run(fixture.jobId);
  fixture.db.prepare("INSERT INTO jobs(project_id,account_id,asset_id,copy_json,state) VALUES(?,'trade-facebook-main',?,'{}','draft')")
    .run(fixture.projectId, fixture.assetId);
  fixture.db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform) VALUES('article-action','ai-wechat-main','待发布文章','filled','complete','{}','wechat_mp')").run();
  const result = summary(fixture.db, new URL('http://local/api/summary?business=all'));
  const failed = result.actions.find((item) => item.kind === 'failed_job');
  const draft = result.actions.find((item) => item.kind === 'draft_project');
  const article = result.actions.find((item) => item.kind === 'article');
  assert.deepEqual([failed.action_page, failed.action_tab], ['queue', 'failed']);
  assert.deepEqual([draft.action_page, draft.action_tab], ['queue', 'draft']);
  assert.deepEqual([article.action_page, article.action_platform, article.article_id], ['articles', 'wechat_mp', 'article-action']);

  const source = readFileSync(resolve(ROOT, 'src/pages/WorkbenchPage.tsx'), 'utf8');
  const shell = readFileSync(resolve(ROOT, 'src/pages/PublishCenterPage.tsx'), 'utf8');
  assert.match(source, /item\.action_page === 'articles'[\s\S]*action_platform/);
  assert.match(shell, /route\.queueTab/);
});

test('文章切换会同时重置公众号与知乎字段', () => {
  const source = readFileSync(resolve(ROOT, 'src/pages/ArticlesPage.tsx'), 'utf8');
  const articles = source.slice(source.indexOf('function Articles('));
  const firstEffect = articles.indexOf('useEffect(() => {');
  const resetStart = articles.indexOf('useEffect(() => {', firstEffect + 1);
  const reset = articles.slice(resetStart, articles.indexOf('useEffect(() => {', resetStart + 1));
  assert.match(reset, /setFields\(\{ title: selected\.title[\s\S]*reviewed: false/);
  assert.match(reset, /setZhihuFields\(\{ title: selected\.title, topics: \[\], reviewed: false(?:, import_mode: '(?:html|markdown)')? \}\)/);
  assert.doesNotMatch(reset, /platform !== 'wechat_mp'/);
});

test('文章预检只采纳当前平台和当前文章的响应', () => {
  const response = { platform: 'zhihu', articleId: 'article-b', can_fill: true };
  assert.equal(currentArticlePreflight(response, 'zhihu', 'article-b'), response);
  assert.equal(currentArticlePreflight(response, 'wechat_mp', 'article-b'), null);
  assert.equal(currentArticlePreflight(response, 'zhihu', 'article-a'), null);
  const source = readFileSync(resolve(ROOT, 'src/pages/ArticlesPage.tsx'), 'utf8');
  const articles = source.slice(source.indexOf('function Articles('));
  assert.match(articles, /if \(!selected \|\| platform !== 'wechat_mp'\) return/);
  assert.match(articles, /currentArticlePreflight\(preflight, platform, selected\?\.id\)/);
});

test('知乎文章填写轮询和失败刷新使用当前平台任务源', () => {
  const source = readFileSync(resolve(ROOT, 'src/pages/ArticlesPage.tsx'), 'utf8');
  const articles = source.slice(source.indexOf('function Articles('));
  assert.match(articles, /const taskSource = platform === 'zhihu' \? zhihuTaskApi : taskApi/);
  assert.match(articles, /setInterval\(\(\) => taskSource\.reload\(\), 700\)/);
  assert.match(articles, /填写停止：[\s\S]*taskSource\.reload\(\)/);
  assert.doesNotMatch(articles, /setInterval\(\(\) => taskApi\.reload/);
});

test('Meta 预检覆盖时长、比例、帧率、编码、大小、文案与内容 ID 边界', async (t) => {
  for (const [duration, expected] of [[3.9, false], [4, true], [60, true], [60.1, false]]) {
    const { result } = await preflight(t, 'instagram', probe({ duration }));
    assert.equal(result.checks.find((item) => item.id === 'duration').status === 'pass', expected);
  }
  const cases = [
    [probe({ width: 1080, height: 1080 }), 'ratio'],
    [probe({ fps: 22.9 }), 'fps'],
    [probe({ vcodec: 'vp9' }), 'vcodec'],
    [probe({ acodec: 'mp3' }), 'acodec'],
    [probe({ size: 1_000_000_001 }), 'size'],
  ];
  for (const [spec, id] of cases) {
    const { result } = await preflight(t, 'facebook', spec);
    assert.equal(result.checks.find((item) => item.id === id).status, 'fail');
  }
  assert.equal((await preflight(t, 'instagram', probe(), { copy: { caption: 'x'.repeat(2200), english_reviewed: true, comparison_reviewed: true, warnings_acknowledged: true } })).result.checks.find((item) => item.id === 'caption').status, 'pass');
  assert.equal((await preflight(t, 'instagram', probe(), { copy: { caption: 'x'.repeat(2201), english_reviewed: true, comparison_reviewed: true, warnings_acknowledged: true } })).result.checks.find((item) => item.id === 'caption').status, 'fail');
  const badId = await preflight(t, 'instagram', probe(), { projectId: 'bad id' });
  assert.equal(badId.result.checks.find((item) => item.id === 'content-id').status, 'fail');
});

test('YouTube 必选面向儿童，竖屏超过 180 秒拒绝；发布器记录重复会拒绝', async (t) => {
  const missing = await preflight(t, 'youtube', probe(), { copy: { title: 'x', description: '', privacy_status: 'private', made_for_kids: null, english_reviewed: true, comparison_reviewed: true, warnings_acknowledged: true } });
  assert.equal(missing.result.checks.find((item) => item.id === 'made-for-kids').status, 'fail');
  const tooLong = await preflight(t, 'youtube', probe({ duration: 180.1 }));
  assert.equal(tooLong.result.checks.find((item) => item.id === 'youtube-duration').status, 'fail');
  const duplicate = await preflight(t, 'instagram', probe(), {
    projectId: 'DUPLICATE_META',
    metaRecords: { records: [{ filename: 'fixture.json', data: { preview: { content_id: 'DUPLICATE_META' }, platforms: { instagram: { status: 'published' } } } }] },
  });
  assert.equal(duplicate.result.checks.find((item) => item.id === 'publisher-duplicate').status, 'fail');
});

test('预检显式拒绝短剧黑名单和跨业务线素材，警告只提示不挡 ready', async (t) => {
  const blocked = fixtureJob(t);
  blocked.db.prepare("INSERT INTO blocked_hashes (sha256, reason, business_id) VALUES (?, 'fixture', 'drama')").run(blocked.sha);
  const blockedResult = await runPreflight(blocked.db, blocked.jobId, { sha256File: async () => blocked.sha, probeVideo: () => probe(), metaRecords: { records: [] } });
  assert.equal(blockedResult.checks.find((item) => item.id === 'drama-blocklist').status, 'fail');

  const crossed = fixtureJob(t);
  crossed.db.prepare("UPDATE assets SET business_id = 'ai_media' WHERE id = ?").run(crossed.assetId);
  const crossedResult = await runPreflight(crossed.db, crossed.jobId, { sha256File: async () => crossed.sha, probeVideo: () => probe(), metaRecords: { records: [] } });
  assert.equal(crossedResult.checks.find((item) => item.id === 'business').status, 'fail');

  const warning = fixtureJob(t, 'instagram', { copy: { caption: 'ok', english_reviewed: true, comparison_reviewed: true, warnings_acknowledged: false } });
  warning.db.prepare('UPDATE assets SET faststart = 0 WHERE id = ?').run(warning.assetId);
  const warningResult = await runPreflight(warning.db, warning.jobId, { sha256File: async () => warning.sha, probeVideo: () => probe({ faststart: false }), metaRecords: { records: [] } });
  assert.equal(warningResult.checks.find((item) => item.id === 'faststart').status, 'warn');
  assert.equal(warningResult.ready, true); // 2026-11-29 起警告不再需要人工确认
});

test('未失败任务的素材×账号在数据库层唯一', (t) => {
  const fixture = fixtureJob(t);
  assert.throws(() => fixture.db.prepare(`INSERT INTO jobs (project_id, account_id, asset_id, state) VALUES (?, ?, ?, 'ready')`).run(fixture.projectId, fixture.accountId, fixture.assetId), /UNIQUE/);
  fixture.db.prepare("UPDATE jobs SET state = 'failed' WHERE id = ?").run(fixture.jobId);
  fixture.db.prepare("INSERT INTO projects (id, business_id, asset_id, title) VALUES ('AFTER_FAILURE', 'trade', ?, '失败后重建')").run(fixture.assetId);
  assert.doesNotThrow(() => fixture.db.prepare(`INSERT INTO jobs (project_id, account_id, asset_id, state) VALUES ('AFTER_FAILURE', ?, ?, 'ready')`).run(fixture.accountId, fixture.assetId));
});

test('人工批准与发布包内容正确，路径安全转义且同一批准版本只能生成一次', (t) => {
  const fixture = fixtureJob(t, 'instagram');
  const checks = [{ id: 'ok', status: 'pass' }];
  fixture.db.prepare("UPDATE jobs SET state = 'ready', checks_json = ?, preflight_hash = ? WHERE id = ?")
    .run(JSON.stringify(checks), approvalHashForJob(fixture.db, fixture.jobId), fixture.jobId);
  approveJob(fixture.db, fixture.jobId, { code: 'ABCD', expectedCode: 'ABCD', note: 'fixture' });
  const handoffRoot = join(fixture.directory, '交接 包');
  const result = generateHandoff(fixture.db, fixture.jobId, {
    handoffRoot,
    metaPublisher: '/fixture/发布 器/publisher.py',
    metaWorkdir: '/fixture/工作 目录',
  });
  const command = readFileSync(join(result.directory, 'commands.sh'), 'utf8');
  assert.match(command, /preview/);
  assert.match(command, /^# .*publish/m);
  assert.match(command, /'\/fixture\/发布 器\/publisher\.py'/);
  assert.equal(readFileSync(join(result.directory, 'caption.txt'), 'utf8'), fixture.copy.caption);
  assert.match(readFileSync(join(result.directory, 'README.txt'), 'utf8'), /PUBLISH\/UPLOAD/);
  assert.throws(() => generateHandoff(fixture.db, fixture.jobId, { handoffRoot }), /只能生成一次/);
  assert.equal(shellQuote("中 文/a'b"), `'中 文/a'"'"'b'`);
});

test('YouTube 发布包 metadata 字段完整且命令只写不执行', (t) => {
  const fixture = fixtureJob(t, 'youtube');
  fixture.db.prepare("UPDATE jobs SET state = 'ready', checks_json = ?, preflight_hash = ? WHERE id = ?")
    .run(JSON.stringify([{ id: 'ok', status: 'pass' }]), approvalHashForJob(fixture.db, fixture.jobId), fixture.jobId);
  approveJob(fixture.db, fixture.jobId, { code: '1234', expectedCode: '1234', note: 'fixture' });
  const result = generateHandoff(fixture.db, fixture.jobId, { handoffRoot: join(fixture.directory, 'handoff'), youtubeUploader: '/fixture/中文 路径/uploader.py' });
  const metadata = JSON.parse(readFileSync(join(result.directory, 'metadata.json'), 'utf8'));
  assert.equal(metadata.content_type, 'trade');
  assert.equal(metadata.channel_id, 'UC-demo-trade-channel');
  assert.equal(metadata.privacy_status, 'private');
  assert.equal(metadata.english_reviewed, true);
  assert.equal(metadata.human_approved, true);
  assert.equal(metadata.made_for_kids, false);
  assert.match(readFileSync(join(result.directory, 'commands.sh'), 'utf8'), /python3 '\/fixture\/中文 路径\/uploader\.py'/);
});

test('同步映射 processing/published/error/unknown，多条匹配要求人工选择，unknown 只能记录人工核查', (t) => {
  const statuses = [
    ['processing', 'submitted'], ['published', 'published'], ['unknown', 'unknown'],
  ];
  for (const [source, expected] of statuses) {
    const fixture = fixtureJob(t, 'instagram');
    fixture.db.prepare("UPDATE jobs SET state = 'approved' WHERE id = ?").run(fixture.jobId);
    const records = { records: [{ filename: `${'b'.repeat(64)}.json`, data: { preview: { content_id: fixture.projectId, sha256: fixture.sha }, platforms: { instagram: { status: source, remote_id: `remote-${source}` } } } }] };
    assert.equal(syncJobResult(fixture.db, fixture.jobId, { metaRecords: records }).state, expected);
  }
  const errorFixture = fixtureJob(t, 'facebook');
  errorFixture.db.prepare("UPDATE jobs SET state = 'approved' WHERE id = ?").run(errorFixture.jobId);
  const errorRecord = { records: [{ filename: `${'c'.repeat(64)}.json`, data: { preview: { content_id: errorFixture.projectId, sha256: errorFixture.sha }, platforms: { facebook: { status: 'published', error: 'uncertain' } } } }] };
  assert.equal(syncJobResult(errorFixture.db, errorFixture.jobId, { metaRecords: errorRecord }).state, 'unknown');
  assert.throws(() => markUnknownReviewed(errorFixture.db, errorFixture.jobId, ''), /说明/);
  assert.equal(markUnknownReviewed(errorFixture.db, errorFixture.jobId, '已在后台核查').state, 'unknown');

  const multi = fixtureJob(t, 'youtube');
  multi.db.prepare("UPDATE jobs SET state = 'approved' WHERE id = ?").run(multi.jobId);
  const result = syncJobResult(multi.db, multi.jobId, { youtubeRows: { rows: [
    { content_id: multi.projectId, digest: multi.sha, status: 'complete', video_id: 'v1' },
    { content_id: multi.projectId, digest: multi.sha, status: 'complete', video_id: 'v2' },
  ] } });
  assert.equal(result.needsSelection, true);
  assert.deepEqual(result.candidates, ['v1', 'v2']);
});

function response(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) };
}

test('采集器写入正确指标，缺字段保持 NULL，凭据失败跳过且唯一令牌不落库', async (t) => {
  const fixture = fixtureJob(t, 'instagram');
  fixture.db.prepare(`INSERT INTO posts (job_id, project_id, account_id, platform, remote_id, state, external_key) VALUES (?, ?, ?, 'instagram', 'media-1', 'published', 'collector-fixture')`)
    .run(fixture.jobId, fixture.projectId, fixture.accountId);
  const token = 'UNIQUE_FAKE_TOKEN_MUST_NEVER_PERSIST';
  const fetchImpl = async (url) => {
    if (url.includes('/media-1/insights')) return response({ data: [{ name: 'views', values: [{ value: 123 }] }, { name: 'shares', values: [{ value: 4 }] }] });
    if (url.includes('/media-1?')) return response({ like_count: 8, comments_count: 2, permalink: 'https://example.invalid/media' });
    return response({ followers_count: 321 });
  };
  const result = await runRegisteredCollectors(fixture.db, { type: 'account', value: fixture.accountId }, {
    readCredential: () => token, fetchImpl, sleep: async () => {}, random: () => 0, now: new Date('2026-01-01T00:00:00Z'),
  });
  assert.equal(result[0].status, 'completed');
  const sample = fixture.db.prepare('SELECT views, likes, comments, shares, saves, raw FROM metric_samples').get();
  assert.deepEqual({ views: sample.views, likes: sample.likes, comments: sample.comments, shares: sample.shares, saves: sample.saves }, { views: 123, likes: 8, comments: 2, shares: 4, saves: null });
  assert.equal(sample.raw.includes(token), false);
  const dump = JSON.stringify({ samples: fixture.db.prepare('SELECT * FROM metric_samples').all(), logs: fixture.db.prepare('SELECT * FROM logs').all() });
  assert.equal(dump.includes(token), false);

  const credentialFailure = await runRegisteredCollectors(fixture.db, { type: 'account', value: fixture.accountId }, { readCredential: () => { throw new Error(`bad ${token}`); } });
  assert.equal(credentialFailure[0].message, '需重新授权');
  assert.equal(fixture.db.prepare('SELECT status FROM accounts WHERE id = ?').get(fixture.accountId).status, 'needs_reauth');

  const failed = await runRegisteredCollectors(fixture.db, { type: 'account', value: fixture.accountId }, {
    readCredential: () => token,
    fetchImpl: async () => response({ error: `remote echoed ${token}` }, 500),
    sleep: async () => {},
  });
  assert.equal(JSON.stringify(failed).includes(token), false);
});

test('YouTube 频道 ID 不一致使整账号失败，HTTP 429 不自动重试', async () => {
  const credential = JSON.stringify({ client_id: 'client', client_secret: 'secret', refresh_token: 'refresh' });
  let calls = 0;
  await assert.rejects(() => collectYoutube({
    account: { remote_id: 'expected-channel' }, posts: [{ id: 1, remote_id: 'video' }], credential,
    fetchImpl: async (url) => {
      calls += 1;
      if (url.includes('oauth2')) return response({ access_token: 'access' });
      return response({ items: [{ id: 'wrong-channel', statistics: {} }] });
    }, sleep: async () => {},
  }), /频道 ID/);
  assert.equal(calls, 2);

  calls = 0;
  await assert.rejects(() => collectYoutube({
    account: { remote_id: 'expected-channel' }, posts: [{ id: 1, remote_id: 'video' }], credential,
    fetchImpl: async (url) => {
      calls += 1;
      if (url.includes('oauth2')) return response({ access_token: 'access' });
      if (url.includes('/channels')) return response({ items: [{ id: 'expected-channel', statistics: {} }] });
      return response({ error: 'rate limited' }, 429);
    }, sleep: async () => {},
  }), /429/);
  assert.equal(calls, 3);
});

test('P1 页面接口要求口令，编辑器只返回同业务线素材和账号', async (t) => {
  const { db } = database(t);
  db.prepare("INSERT INTO assets (business_id, sha256, path, title) VALUES ('trade', ?, '/fixture/trade.mp4', 'trade')").run('d'.repeat(64));
  db.prepare("INSERT INTO assets (business_id, sha256, path, title) VALUES ('drama', ?, '/fixture/drama.mp4', 'drama')").run('e'.repeat(64));
  const server = listen({ port: 0, key: 'p1-local-key', db, dist: resolve(ROOT, 'tests/fixtures/static') });
  await new Promise((ready) => server.once('listening', ready));
  t.after(() => new Promise((done) => server.close(done)));
  const port = server.address().port;
  assert.equal((await fetch(`http://${HOST}:${port}/api/editor-options?business=trade`)).status, 401);
  const responseData = await fetch(`http://${HOST}:${port}/api/editor-options?business=trade`, { headers: { Authorization: 'Bearer p1-local-key' } });
  const data = await responseData.json();
  assert.ok(data.assets.every((asset) => asset.path.includes('trade')));
  assert.ok(data.accounts.every((account) => account.id.startsWith('trade-')));
});

test('child_process 仅用于 ffprobe、security、open -R、AI runner、文案检查与公众号 NSPasteboard，不存在发布器执行调用', () => {
  const files = ['server/assets.mjs', 'server/credentials.mjs', 'server/publishing.mjs'];
  const sources = files.map((file) => readFileSync(resolve(ROOT, file), 'utf8')).join('\n');
  assert.equal(readdirSync(resolve(ROOT, 'server')).some((name) => /publisher-runner/i.test(name)), false);
  assert.doesNotMatch(sources, /spawn(?:Sync)?\([^\n]*(?:publisher\.py|uploader\.py|commands\.sh)/);
  const imports = [];
  for (const file of readdirSync(resolve(ROOT, 'server'), { recursive: true })) {
    if (!String(file).endsWith('.mjs')) continue;
    const source = readFileSync(resolve(ROOT, 'server', String(file)), 'utf8');
    if (source.includes('node:child_process')) imports.push(String(file));
  }
  assert.deepEqual(imports.sort(), ['ai/codex-runner.mjs', 'ai/copy.mjs', 'assets.mjs', 'browser/chrome.mjs', 'browser/human-input.mjs', 'credentials.mjs', 'publishing.mjs', 'xhs-local.mjs']);
  const copy = readFileSync(resolve(ROOT, 'server/ai/copy.mjs'), 'utf8');
  assert.match(copy, /spawnProcess\('python3', \['-I', script\.path, '-'\]/);
  assert.doesNotMatch(copy, /spawnProcess\([^\n]*(?:publisher\.py|uploader\.py|commands\.sh)/);
  const chrome = readFileSync(resolve(ROOT, 'server/browser/chrome.mjs'), 'utf8');
  assert.doesNotMatch(chrome, /publisher\.py|uploader\.py|commands\.sh/);
  const article = readFileSync(resolve(ROOT, 'server/browser/wechat-article.mjs'), 'utf8');
  const humanInput = readFileSync(resolve(ROOT, 'server/browser/human-input.mjs'), 'utf8');
  assert.match(humanInput, /NSPasteboard/);
  assert.doesNotMatch(article, /publisher\.py|uploader\.py|commands\.sh/);
});

test('Meta 采集令牌只走请求头，不出现在网址里', async (t) => {
  const fixture = fixtureJob(t, 'instagram');
  fixture.db.prepare(`INSERT INTO posts (job_id, project_id, account_id, platform, remote_id, state, external_key) VALUES (?, ?, ?, 'instagram', 'media-h', 'published', 'header-fixture')`)
    .run(fixture.jobId, fixture.projectId, fixture.accountId);
  const token = 'HEADER_ONLY_FAKE_TOKEN';
  const seen = [];
  const fetchImpl = async (url, options = {}) => { seen.push({ url, auth: options.headers?.Authorization }); return response(url.includes('/insights') ? { data: [] } : { followers_count: 1, like_count: 1, comments_count: 1 }); };
  await runRegisteredCollectors(fixture.db, { type: 'account', value: fixture.accountId }, { readCredential: () => token, fetchImpl, sleep: async () => {}, random: () => 0 });
  assert.ok(seen.length >= 2);
  for (const call of seen) { assert.equal(call.url.includes(token), false); assert.equal(call.auth, `Bearer ${token}`); }
});

function approveMeta(fixture, platform, caption) {
  const accountId = `trade-${platform}-main`;
  const jobId = Number(fixture.db.prepare(`INSERT INTO jobs (project_id, account_id, asset_id, copy_json, scheduled_at, state) VALUES (?, ?, ?, ?, '2026-11-26T09:00:00Z', 'ready')`)
    .run(fixture.projectId, accountId, fixture.assetId, JSON.stringify({ ...fixture.copy, caption })).lastInsertRowid);
  fixture.db.prepare('UPDATE jobs SET checks_json = ?, preflight_hash = ? WHERE id = ?')
    .run(JSON.stringify([{ id: 'ok', status: 'pass' }]), approvalHashForJob(fixture.db, jobId), jobId);
  return jobId;
}

test('IG 与 FB 同项目时合并为一个发布包、不带 --only，并共用审核码', (t) => {
  const fixture = fixtureJob(t, 'instagram');
  fixture.db.prepare("UPDATE jobs SET state = 'ready', checks_json = ?, preflight_hash = ? WHERE id = ?")
    .run(JSON.stringify([{ id: 'ok', status: 'pass' }]), approvalHashForJob(fixture.db, fixture.jobId), fixture.jobId);
  const fbJob = approveMeta(fixture, 'facebook', fixture.copy.caption);
  approveJob(fixture.db, fixture.jobId, { code: 'AAAA', expectedCode: 'AAAA' });
  assert.throws(() => generateHandoff(fixture.db, fixture.jobId, { handoffRoot: join(fixture.directory, 'h1') }), /请先批准同项目的 Facebook/);
  approveJob(fixture.db, fbJob, { code: 'BBBB', expectedCode: 'BBBB' });
  const result = generateHandoff(fixture.db, fixture.jobId, { handoffRoot: join(fixture.directory, 'h2') });
  assert.equal(result.siblingJobId, fbJob);
  const command = readFileSync(join(result.directory, 'commands.sh'), 'utf8');
  assert.equal(command.includes('--only'), false);
  assert.equal(fixture.db.prepare('SELECT handoff_dir FROM jobs WHERE id = ?').get(fbJob).handoff_dir, result.directory);
  assert.throws(() => generateHandoff(fixture.db, fbJob, { handoffRoot: join(fixture.directory, 'h3') }), /只能生成一次/);
  setExternalRef(fixture.db, fixture.jobId, 'c'.repeat(64));
  assert.equal(fixture.db.prepare('SELECT external_ref FROM jobs WHERE id = ?').get(fbJob).external_ref, 'c'.repeat(64));
});

test('IG 与 FB 文案不一致时拒绝生成合并发布包', (t) => {
  const fixture = fixtureJob(t, 'instagram');
  fixture.db.prepare("UPDATE jobs SET state = 'ready', checks_json = ?, preflight_hash = ? WHERE id = ?")
    .run(JSON.stringify([{ id: 'ok', status: 'pass' }]), approvalHashForJob(fixture.db, fixture.jobId), fixture.jobId);
  const fbJob = approveMeta(fixture, 'facebook', 'Different caption');
  approveJob(fixture.db, fixture.jobId, { code: 'AAAA', expectedCode: 'AAAA' });
  approveJob(fixture.db, fbJob, { code: 'BBBB', expectedCode: 'BBBB' });
  assert.throws(() => generateHandoff(fixture.db, fixture.jobId, { handoffRoot: join(fixture.directory, 'h4') }), /文案必须一致/);
});

test('重启时同步账号配置不会冲掉已人工绑定的远端 ID 和体检状态', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'publish-hub-sync-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = openDatabase(join(directory, 'sync.sqlite3'));
  t.after(() => db.close());
  const config = resolve(ROOT, 'config/accounts.example.json');
  syncAccounts(db, config);
  db.prepare("UPDATE accounts SET remote_id = 'uid-real', status = 'configured', login_required = 0 WHERE id = 'ai-douyin-main'").run();
  syncAccounts(db, config);
  const row = db.prepare("SELECT remote_id, status, login_required FROM accounts WHERE id = 'ai-douyin-main'").get();
  assert.equal(row.remote_id, 'uid-real');
  assert.equal(row.status, 'configured');
  assert.equal(row.login_required, 0);
});

test('手动重发保留旧作品并允许重新预检', async (t) => {
  const item = fixtureJob(t);
  const { reopenForPreflight } = await import('../server/publishing.mjs');
  item.db.prepare("INSERT INTO posts (job_id,project_id,account_id,platform,state,external_key) VALUES (?,?,?,'instagram','published',?)")
    .run(item.jobId,item.projectId,item.accountId,'job:'+item.jobId);
  item.db.prepare("UPDATE jobs SET state='published' WHERE id=?").run(item.jobId);
  assert.equal(reopenForPreflight(item.db,item.jobId,'published').state,'draft');
  assert.equal(item.db.prepare('SELECT job_id FROM posts WHERE project_id=?').get(item.projectId).job_id,null);
  assert.throws(() => reopenForPreflight(item.db,item.jobId,'published'));
  assert.equal((await runPreflight(item.db,item.jobId,{sha256File:async()=>item.sha,probeVideo:()=>probe(),metaRecords:{records:[]}})).ready,true);
});
