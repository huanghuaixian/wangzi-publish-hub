import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import {
  approvalHashForJob, listQueue, runPreflight, updateJobDraft,
} from '../server/publishing.mjs';
import { fillApprovedJob, resetBrowserLocksForTests } from '../server/browser/fill.mjs';
import {
  facebookBrowserAccountAction, facebookBrowserHealth, saveFacebookBrowserHealth,
} from '../server/browser/facebook-account.mjs';
import { resolveBrowserProfiles } from '../server/browser/profiles.mjs';
import { createFakeChromeClient, installChromeShim, withChromeClient } from '../server/browser/shim.mjs';
import {
  CUSTOM_ADAPTER_ROOT, scanFinalPublishClicks, VENDOR_ROOT,
} from '../server/browser/vendor-guard.mjs';
import { uploadFacebookJob } from '../server/api-upload/facebook.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fixture(t, { method = 'browser', state = 'draft', accountStatus = 'needs_reauth', health = 'configured' } = {}) {
  const dir = mkdtempSync(resolve(tmpdir(), 'pubhub-facebook-browser-'));
  const db = openDatabase(resolve(dir, 'test.sqlite3'));
  t.after(() => db.close());
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  const remoteId = 'page-browser-fixture';
  db.prepare(`UPDATE accounts SET remote_id=?,handle='离线主页',status=?,chrome_profile=?,cdp_port=9457 WHERE id='ai-facebook-main'`)
    .run(remoteId, accountStatus, resolve(dir, 'profile'));
  if (health) saveFacebookBrowserHealth(db, 'ai-facebook-main', {
    status: health,
    identity: health === 'configured' ? { id: remoteId, name: '离线主页' } : { id: 'other-page', name: '其他主页' },
    message: '离线体检',
  });
  const content = 'offline-facebook-browser-video';
  const video = resolve(dir, 'video.mp4');
  writeFileSync(video, content);
  const sha256 = digest(content);
  const assetId = Number(db.prepare(`INSERT INTO assets
    (business_id,sha256,path,title,duration,width,height,fps,vcodec,acodec,size,faststart,demo)
    VALUES('ai_media',?,?,?,30,1920,1080,30,'h264','aac',?,1,0)`)
    .run(sha256, video, '离线素材', content.length).lastInsertRowid);
  const projectId = `FB-BROWSER-${Math.random().toString(16).slice(2, 9)}`;
  db.prepare("INSERT INTO projects(id,business_id,asset_id,title,demo) VALUES(?,'ai_media',?,'Facebook 浏览器工程',0)")
    .run(projectId, assetId);
  const copy = { body: '离线 Facebook 正文', upload_method: method, human_reviewed: true, cover_ratios: [] };
  const jobId = Number(db.prepare(`INSERT INTO jobs(project_id,account_id,asset_id,copy_json,state,demo)
    VALUES(?,'ai-facebook-main',?,?,?,0)`).run(projectId, assetId, JSON.stringify(copy), state).lastInsertRowid);
  if (state === 'approved') db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(approvalHashForJob(db, jobId), jobId);
  return { db, dir, remoteId, video, sha256, assetId, projectId, copy, jobId };
}

const probe = { duration: 30, width: 1920, height: 1080, fps: 30, vcodec: 'h264', acodec: 'aac', size: 32, faststart: true };

test('upload_method 改变会作废批准并退回草稿', (t) => {
  const item = fixture(t, { state: 'approved' });
  const result = updateJobDraft(item.db, item.jobId, { copy: { ...item.copy, upload_method: 'api' } });
  assert.equal(result.state, 'draft');
  assert.equal(result.approval_hash, null);
  assert.equal(result.approvalInvalidated, true);
});

test('浏览器方式预检不检查 API 令牌，API 方式保持令牌体检', async (t) => {
  const browser = fixture(t, { method: 'browser', accountStatus: 'needs_reauth' });
  const browserResult = await runPreflight(browser.db, browser.jobId, {
    exists: () => true, sha256File: async () => browser.sha256, probeVideo: () => probe,
  });
  const browserIds = browserResult.checks.map((item) => item.id);
  assert.equal(browserResult.ready, true);
  assert.ok(browserIds.includes('browser-login'));
  assert.ok(browserIds.includes('browser-identity'));
  assert.equal(browserIds.includes('credential-health'), false);

  const api = fixture(t, { method: 'api', accountStatus: 'needs_reauth' });
  const apiResult = await runPreflight(api.db, api.jobId, {
    exists: () => true, sha256File: async () => api.sha256, probeVideo: () => probe,
  });
  assert.equal(apiResult.ready, false);
  assert.equal(apiResult.checks.find((item) => item.id === 'credential-health').status, 'fail');
  assert.equal(apiResult.checks.some((item) => item.id === 'browser-login'), false);
});

test('Facebook 浏览器任务能只填写到 filled，API 入口拒绝同一任务', async (t) => {
  resetBrowserLocksForTests();
  const item = fixture(t, { state: 'approved' });
  let filled = 0;
  const result = await fillApprovedJob(item.db, item.jobId, {
    sha256File: async () => item.sha256,
    readIdentity: async () => ({ id: item.remoteId, name: '离线主页' }),
    loadBjTime: async () => () => null,
    loadAdapter: async () => ({
      upload: 'https://business.facebook.com/latest/composer', ready: 'true', listWorks: null,
      async fill(ctx) { filled += 1; assert.equal(ctx.remoteId, item.remoteId); },
    }),
    sessionFactory: async () => ({
      async open() { return 1; }, async evaluate() { return true; }, async run(action) { return action(); },
      async focus() {}, async closeTab() {}, close() {},
    }),
  });
  assert.equal(result.state, 'filled');
  assert.equal(filled, 1);
  assert.equal(item.db.prepare('SELECT state FROM jobs WHERE id=?').get(item.jobId).state, 'filled');
  await assert.rejects(uploadFacebookJob(item.db, item.jobId, { confirm: true }), /API 上传/);
});

test('主页 ID 不符时在上传前停止', async (t) => {
  resetBrowserLocksForTests();
  const item = fixture(t, { state: 'approved' });
  let adapterCalls = 0;
  await assert.rejects(fillApprovedJob(item.db, item.jobId, {
    sha256File: async () => item.sha256,
    readIdentity: async () => ({ id: 'different-page', name: '其他主页' }),
    loadAdapter: async () => ({ upload: 'https://business.facebook.com/latest/composer', ready: 'true', listWorks: null, async fill() { adapterCalls += 1; } }),
    sessionFactory: async () => ({ async open() { return 1; }, async evaluate() { return true; }, async closeTab() {}, close() {} }),
  }), /账号身份不符/);
  assert.equal(adapterCalls, 0);
});

test('浏览器体检只写独立状态，不覆盖 API 绑定和授权状态', async (t) => {
  resetBrowserLocksForTests();
  const item = fixture(t, { accountStatus: 'needs_reauth', health: null });
  const before = item.db.prepare("SELECT remote_id,status,status_message,credential_ref FROM accounts WHERE id='ai-facebook-main'").get();
  const result = await facebookBrowserAccountAction(item.db, 'ai-facebook-main', {
    readIdentity: async () => ({ id: item.remoteId, name: '离线主页' }),
    sessionFactory: async () => ({ async open() { return 7; }, async closeTab() {}, close() {} }),
  });
  const after = item.db.prepare("SELECT remote_id,status,status_message,credential_ref FROM accounts WHERE id='ai-facebook-main'").get();
  assert.deepEqual({ ...after }, { ...before });
  assert.equal(result.status, 'configured');
  assert.equal(facebookBrowserHealth(item.db).identity.id, item.remoteId);
});

test('API 账号也分配独立 Chrome 资料，端口冲突覆盖双通道账号', () => {
  const root = mkdtempSync(resolve(tmpdir(), 'pubhub-facebook-profiles-'));
  const rows = resolveBrowserProfiles([
    { id: 'ai-facebook-main', driver: 'api', chrome_profile: null, cdp_port: null },
    { id: 'browser-a', driver: 'browser', chrome_profile: 'profiles/a', cdp_port: 9341 },
  ], { root });
  assert.equal(rows.find((row) => row.id === 'ai-facebook-main').cdp_port, 9342);
  assert.match(rows.find((row) => row.id === 'ai-facebook-main').chrome_profile, /data\/chrome-profiles\/ai-facebook-main$/);
  assert.throws(() => resolveBrowserProfiles([
    { id: 'ai-facebook-main', driver: 'api', chrome_profile: 'profiles/facebook', cdp_port: 9450 },
    { id: 'browser-a', driver: 'browser', chrome_profile: 'profiles/a', cdp_port: 9450 },
  ], { root }), /端口冲突/);
});

test('队列和编辑器按上传方式显示操作，Facebook 适配器受最终点击扫描保护', async (t) => {
  const item = fixture(t, { state: 'approved' });
  assert.equal(listQueue(item.db, 'ai_media')[0].uploadMethod, 'browser');
  const source = readFileSync(resolve(ROOT, 'src/components/FlatFilledQueue.tsx'), 'utf8') + readFileSync(resolve(ROOT, 'src/pages/SettingsAccountsPages.tsx'), 'utf8') + readFileSync(resolve(ROOT, 'src/components/VideoWorkspace.tsx'), 'utf8');
  assert.match(source, /上传方式/);
  assert.match(source, /publishActionFor\(job\) === 'fill'[\s\S]*开始填写/);
  assert.match(source, /publishActionFor\(job\) === 'api-upload'[\s\S]*API 上传/);
  assert.match(source, /去登录（浏览器）/);
  assert.match(source, /浏览器体检/);
  installChromeShim();
  const { default: facebookAdapter, SELECTORS } = await import('../server/browser/adapters/facebook.mjs');
  assert.ok(SELECTORS.cover);
  assert.ok(SELECTORS.uploading);
  assert.ok(facebookAdapter.uploadDone);
  assert.deepEqual(scanFinalPublishClicks(), []);

  const custom = mkdtempSync(resolve(tmpdir(), 'pubhub-facebook-adapter-scan-'));
  cpSync(CUSTOM_ADAPTER_ROOT, custom, { recursive: true });
  const target = resolve(custom, 'facebook.mjs');
  writeFileSync(target, `${readFileSync(target, 'utf8')}\ndocument.querySelector('button[aria-label="Publish"]').click();\n`);
  assert.ok(scanFinalPublishClicks(VENDOR_ROOT, custom).some((row) => row.file === 'facebook.mjs'));
});

test('Facebook composer 当前主页不符时在选择文件前停止', async () => {
  installChromeShim();
  const { default: adapter } = await import('../server/browser/adapters/facebook.mjs');
  const client = createFakeChromeClient({
    'debugger.sendCommand': async (_target, method) => method === 'Runtime.evaluate'
      ? { result: { value: { id: 'other-page', name: '其他主页' } } } : {},
  });
  await assert.rejects(withChromeClient(client, () => adapter.fill({
    tabId: 1, remoteId: 'bound-page', video: '/tmp/offline.mp4', p: { body: '正文' },
    cover: () => null, schedule: null, log() {}, note() {},
  })), /composer 当前主页与已绑定主页不一致/);
});

test.afterEach(() => resetBrowserLocksForTests());
