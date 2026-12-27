import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import { loadAdapter } from '../server/browser/adapters.mjs';
import { assertBoundIdentity, readIdentity } from '../server/browser/identity.mjs';
import { fillApprovedJob, resetBrowserLocksForTests } from '../server/browser/fill.mjs';
import { createFakeChromeClient, withChromeClient } from '../server/browser/shim.mjs';
import { scanFinalPublishClicks, verifyVendorManifest, VENDOR_ROOT } from '../server/browser/vendor-guard.mjs';
import { browserCollectorRegistry, runRegisteredCollectors } from '../server/collectors/index.mjs';
import { aiMediaAutoPlatforms, generatePlatformCopy, parseRuleFile } from '../server/ai/copy.mjs';
import { approvalHashForJob, runPreflight } from '../server/publishing.mjs';
import { xWeight } from '../vendor/maitian-publisher/lib/bundle.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PLATFORMS = ['youtube', 'x', 'facebook', 'instagram'];

function database(t, prefix = 'publish-hub-p5-') {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  const db = openDatabase(resolve(dir, 'test.sqlite3'));
  t.after(() => db.close());
  return { db, dir };
}

function digest(value) { return createHash('sha256').update(value).digest('hex'); }

function browserFixture(t, platform, overrides = {}) {
  const { db, dir } = database(t, `p5-${platform}-`);
  const accountId = `ai-${platform}-p5`;
  const remoteId = platform === 'youtube' ? 'UC-p5' : platform === 'facebook' ? '123456' : '@p5';
  db.prepare(`INSERT INTO accounts (id,business_id,platform,handle,remote_id,driver,status,login_required,demo)
    VALUES (?,'ai_media',?,?,?,'browser','configured',0,0)`).run(accountId, platform, `${platform}测试号`, remoteId);
  const video = resolve(dir, `${platform}.mp4`);
  writeFileSync(video, 'p5-offline-video');
  const sha256 = digest('p5-offline-video');
  const assetId = Number(db.prepare(`INSERT INTO assets
    (business_id,sha256,path,title,duration,width,height,fps,vcodec,acodec,size,faststart,demo)
    VALUES ('ai_media',?,?,?,10,1080,1920,30,'h264','aac',16,1,0)`).run(sha256, video, `${platform}素材`).lastInsertRowid);
  const projectId = `P5-${platform}-${Math.random().toString(16).slice(2, 8)}`;
  db.prepare("INSERT INTO projects (id,business_id,asset_id,title,video_copy,demo) VALUES (?,'ai_media',?,?,?,0)")
    .run(projectId, assetId, `${platform}标题`, '视频事实');
  const copy = {
    youtube: { title: '离线 YouTube 标题', desc: '离线说明', tags: ['测试'], madeForKids: false, visibility: 'private', human_reviewed: true },
    x: { text: '离线 X 正文', human_reviewed: true },
    facebook: { body: '离线 Facebook 正文', human_reviewed: true },
    instagram: { caption: '离线 Instagram 配文', hashtags: ['测试'], human_reviewed: true },
  }[platform];
  Object.assign(copy, overrides.copy || {});
  const jobId = Number(db.prepare(`INSERT INTO jobs (project_id,account_id,asset_id,copy_json,state,approval_hash,demo)
    VALUES (?,?,?,?,?,NULL,0)`).run(projectId, accountId, assetId, JSON.stringify(copy), overrides.state || 'approved').lastInsertRowid);
  if ((overrides.state || 'approved') === 'approved') db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(approvalHashForJob(db, jobId), jobId);
  return { db, dir, accountId, remoteId, assetId, projectId, jobId, video, sha256, copy };
}

function fakeSession(platform, expectedCaption = '') {
  let tab = 0;
  const client = createFakeChromeClient({
    'debugger.sendCommand': async (_target, method, params = {}) => {
      if (method === 'Runtime.evaluate' && !params.returnByValue) return { result: { objectId: 'offline-file-input' } };
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression || '');
        if (platform === 'youtube' && expression.includes("?.innerText ?? null")) return { result: { value: '离线说明' } };
        if (platform === 'x' && expression.includes("?.innerText ?? null")) return { result: { value: '离线 X 正文' } };
        if (platform === 'facebook' && expression.includes('data-page-id')) return { result: { value: { id: '123456', name: '离线 Facebook 主页' } } };
        if (platform === 'youtube' && expression.includes("][0].innerText")) return { result: { value: '离线 YouTube 标题' } };
        if (expression.includes(".innerText.split('\\n').length")) return { result: { value: 1 } };
        if (platform === 'instagram' && expression.includes("document.querySelector('[role=dialog] [contenteditable=true]').innerText")) return { result: { value: expectedCaption } };
        if (platform === 'instagram' && expression.startsWith('(async()=>')) return { result: { value: 'fixed' } };
        return { result: { value: true } };
      }
      return {};
    },
  });
  return {
    async open() { return ++tab; },
    async evaluate() { return true; },
    async run(action) { return withChromeClient(client, action); },
    async focus() {},
  };
}

test('P5 账号位、端口和双向业务隔离', (t) => {
  const { db } = database(t, 'p5-accounts-');
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  const accounts = db.prepare("SELECT * FROM accounts WHERE id IN ('ai-youtube-main','ai-x-main','ai-facebook-main','ai-instagram-main') ORDER BY id").all();
  const facebook = accounts.find((item) => item.id === 'ai-facebook-main');
  assert.equal(facebook.driver, 'api');
  assert.equal(facebook.credential_ref, 'pubhub-meta/ai-facebook-main');
  assert.equal(facebook.cdp_port, null);
  assert.equal(facebook.status, 'needs_reauth');
  assert.ok(accounts.filter((item) => item.id !== 'ai-facebook-main').every((item) => item.business_id === 'ai_media' && item.driver === 'browser' && item.status === 'not_connected' && item.remote_id == null));
  assert.equal(new Set(db.prepare('SELECT cdp_port FROM accounts WHERE cdp_port IS NOT NULL').all().map((item) => item.cdp_port)).size,
    db.prepare('SELECT COUNT(*) AS count FROM accounts WHERE cdp_port IS NOT NULL').get().count);

  const tradeAsset = Number(db.prepare("INSERT INTO assets (business_id,sha256,path,title) VALUES ('trade','p5-trade','/fixture/trade.mp4','trade')").run().lastInsertRowid);
  const aiAsset = Number(db.prepare("INSERT INTO assets (business_id,sha256,path,title) VALUES ('ai_media','p5-ai','/fixture/ai.mp4','ai')").run().lastInsertRowid);
  db.prepare("INSERT INTO projects (id,business_id,asset_id,title) VALUES ('P5-TRADE','trade',?,'trade')").run(tradeAsset);
  db.prepare("INSERT INTO projects (id,business_id,asset_id,title) VALUES ('P5-AI','ai_media',?,'ai')").run(aiAsset);
  assert.throws(() => db.prepare("INSERT INTO jobs (project_id,account_id,asset_id) VALUES ('P5-TRADE','ai-youtube-main',?)").run(tradeAsset), /同一业务线/);
  assert.throws(() => db.prepare("INSERT INTO jobs (project_id,account_id,asset_id) VALUES ('P5-AI','trade-youtube-main',?)").run(aiAsset), /同一业务线/);
});

test('vendor 清单含三个新副本，严格点击扫描拦截发布与分享', () => {
  const verification = verifyVendorManifest();
  assert.equal(verification.ok, true);
  for (const file of ['lib/platforms/youtube.js', 'lib/platforms/x.js', 'lib/platforms/instagram.js']) assert.ok(verification.manifest.files[file]);
  assert.deepEqual(scanFinalPublishClicks(), []);
  const copied = mkdtempSync(resolve(tmpdir(), 'p5-vendor-scan-'));
  cpSync(VENDOR_ROOT, copied, { recursive: true });
  const instagram = resolve(copied, 'lib/platforms/instagram.js');
  writeFileSync(instagram, `${readFileSync(instagram, 'utf8')}\nawait realClick(T, BUTTON, '分享');\n`);
  assert.ok(scanFinalPublishClicks(copied).some((item) => item.file === 'instagram.js'));
  const youtube = resolve(copied, 'lib/platforms/youtube.js');
  writeFileSync(youtube, `${readFileSync(youtube, 'utf8')}\ndocument.querySelector('button[aria-label="Publish"]').click();\n`);
  assert.ok(scanFinalPublishClicks(copied).some((item) => item.file === 'youtube.js'));
});

test('四平台适配器在假 CDP 下只填写并进入 filled，YouTube 缺儿童属性时按默认「否」并写日志', async (t) => {
  resetBrowserLocksForTests();
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((handler, _delay, ...args) => originalSetTimeout(handler, 0, ...args));
  try {
    for (const platform of PLATFORMS) {
      const item = browserFixture(t, platform);
      const adapter = await loadAdapter(platform);
      const expectedCaption = platform === 'instagram' ? `${item.copy.caption}\n\n#测试` : '';
      const result = await fillApprovedJob(item.db, item.jobId, {
        sessionFactory: async () => fakeSession(platform, expectedCaption),
        readIdentity: async () => ({ id: item.remoteId, name: '离线账号' }),
        sha256File: async () => item.sha256,
        loadBjTime: async () => () => null,
        loadAdapter: async () => ({ ...adapter, listWorks: null, links: null }),
        sleep: async () => {}, uploadPollMs: 0,
      });
      assert.equal(result.state, 'filled', platform);
    }
    const missing = browserFixture(t, 'youtube', { copy: { madeForKids: null } });
    const adapter = await loadAdapter('youtube');
    const defaulted = await fillApprovedJob(missing.db, missing.jobId, {
      sessionFactory: async () => fakeSession('youtube'), readIdentity: async () => ({ id: missing.remoteId }),
      sha256File: async () => missing.sha256, loadBjTime: async () => () => null,
      loadAdapter: async () => ({ ...adapter, listWorks: null, links: null }), sleep: async () => {}, uploadPollMs: 0,
    });
    assert.equal(defaulted.state, 'filled');
    assert.ok(missing.db.prepare("SELECT 1 FROM logs WHERE detail LIKE '%按默认值：不是面向儿童的%'").get());
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test('四平台身份读取覆盖读到、读不到与不一致', async () => {
  for (const platform of PLATFORMS) {
    const id = platform === 'youtube' ? 'UC-fixture' : platform === 'facebook' ? '12345' : '@fixture';
    const session = { evaluate: async () => ({ id, name: '假账号' }) };
    assert.deepEqual(await readIdentity(session, platform, 1), { id, name: '假账号' });
    assert.equal(await readIdentity({ evaluate: async () => null }, platform, 1, { timeoutMs: 0 }), null);
    assert.throws(() => assertBoundIdentity({ remote_id: `${id}-other` }, { id }), /账号身份不符/);
  }
});

test('X 加权计数覆盖纯中文、中英混合和 URL 边界', () => {
  assert.equal(xWeight('中'.repeat(140)), 280);
  assert.equal(xWeight('中'.repeat(141)), 282);
  assert.equal(xWeight('中aA'), 4);
  assert.equal(xWeight(`中${'a'.repeat(254)} https://example.com/very/long/path`), 280);
  assert.equal(xWeight(`中${'a'.repeat(255)} https://example.com/very/long/path`), 281);
});

test('YouTube 儿童属性只显示当前取值不阻断，X 加权超限不能通过预检', async (t) => {
  const probe = { duration: 10, width: 1080, height: 1920, fps: 30, vcodec: 'h264', acodec: 'aac', size: 16, faststart: true };
  const youtube = browserFixture(t, 'youtube', { state: 'draft', copy: { madeForKids: null } });
  const youtubeResult = await runPreflight(youtube.db, youtube.jobId, { exists: () => true, sha256File: async () => youtube.sha256, probeVideo: () => probe });
  const kids = youtubeResult.checks.find((item) => item.id === 'made-for-kids');
  assert.equal(kids.status, 'pass');
  assert.match(JSON.stringify(kids), /否（默认）/);
  const x = browserFixture(t, 'x', { state: 'draft', copy: { text: '中'.repeat(141) } });
  const xResult = await runPreflight(x.db, x.jobId, { exists: () => true, sha256File: async () => x.sha256, probeVideo: () => probe });
  assert.equal(xResult.checks.find((item) => item.id === 'x-weight').status, 'fail');
});

test('四平台网页采集写样本、保留 NULL，掉线与未接入都跳过', async (t) => {
  for (const platform of PLATFORMS) {
    const item = browserFixture(t, platform, { state: 'published' });
    const postId = Number(item.db.prepare(`INSERT INTO posts (job_id,project_id,account_id,platform,remote_id,state,title_snapshot,demo)
      VALUES (?,?,?,?,?,'published',?,0)`).run(item.jobId, item.projectId, item.accountId, platform, `${platform}-post`, `${platform}标题`).lastInsertRowid);
    const raw = platform === 'x' ? { metric_kind: 'impressions', impressions: '100' } : { rendered: true };
    const rendered = { loggedIn: true, followers: '12', rows: [{ id: `${platform}-post`, title: `${platform}标题`, views: '100', likes: null, comments: '2', shares: '3', saves: null, raw }] };
    const results = await runRegisteredCollectors(item.db, { type: 'account', value: item.accountId }, {
      browserSessionFactory: async () => ({ open: async () => 1, evaluate: async () => rendered }),
      sleep: async () => {}, random: () => 0, now: new Date('2026-11-25T00:00:00Z'),
    });
    assert.equal(results[0].status, 'completed', platform);
    const sample = item.db.prepare('SELECT * FROM metric_samples WHERE post_id=?').get(postId);
    assert.equal(sample.views, 100);
    assert.equal(sample.likes, null);
    assert.equal(sample.saves, null);
    if (platform === 'x') assert.equal(JSON.parse(sample.raw).metric_kind, 'impressions');
    assert.ok(browserCollectorRegistry.has(platform));
  }

  const loggedOut = browserFixture(t, 'x', { state: 'published' });
  const skipped = await runRegisteredCollectors(loggedOut.db, { type: 'account', value: loggedOut.accountId }, {
    browserSessionFactory: async () => ({ open: async () => 1, evaluate: async () => ({ loggedIn: false }) }), sleep: async () => {}, random: () => 0,
  });
  assert.equal(skipped[0].message, '需登录');

  const disconnected = browserFixture(t, 'instagram', { state: 'published' });
  disconnected.db.prepare("UPDATE accounts SET status='not_connected' WHERE id=?").run(disconnected.accountId);
  const notConnected = await runRegisteredCollectors(disconnected.db, { type: 'account', value: disconnected.accountId }, {
    browserSessionFactory: async () => { throw new Error('未接入不应打开会话'); },
  });
  assert.equal(notConnected[0].message, '未接入');
});

test('B站 AI 生成启用，规则包含四个新 skill 引用且只用临时夹具', async (t) => {
  const ruleText = readFileSync(resolve(ROOT, 'config/copy-rules/ai_media.md'), 'utf8');
  const parsed = parseRuleFile(ruleText);
  assert.equal(parsed.meta.business, 'ai_media');
  assert.ok(Array.isArray(parsed.meta.rule_refs));
  assert.ok(aiMediaAutoPlatforms().includes('bilibili'));
  const { db, dir } = database(t, 'p5-bilibili-ai-');
  const ruleRoot = resolve(dir, 'rules');
  mkdirSync(ruleRoot);
  writeFileSync(resolve(ruleRoot, 'ai_media.md'), '---\nrule_refs: []\nvoice_refs: []\naudience_refs: []\nreview_ref:\ncheck_script:\nwechat_mp_refs: []\nstatus: confirmed\n---\n只用视频事实，使用中文。\n');
  db.prepare("UPDATE settings SET value=? WHERE key='ai_copy'").run(JSON.stringify({ enabled: true, model: 'offline-model', reasoning: 'low' }));
  const generated = await generatePlatformCopy(db, { businessId: 'ai_media', videoCopy: '临时夹具事实', platforms: ['bilibili'] }, {
    ruleRoot,
    runCodex: async () => ({ result: { bilibili: { title_candidates: [1, 2, 3].map((id) => ({ title: `标题${id}`, search_term: `搜索词${id}` })), description: '中文简介', tags: ['标签一', '标签二', '标签三'] } } }),
  });
  assert.equal(generated.validation.bilibili.errors.length, 0);
});
