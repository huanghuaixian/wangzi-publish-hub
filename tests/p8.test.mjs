import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, SCHEMA_VERSION } from '../server/db.mjs';
import { syncAccounts, applyFacebookCredentialOverride } from '../server/businesses.mjs';
import { approvalHashForJob, runPreflight } from '../server/publishing.mjs';
import { createPublishHubServer } from '../server/app.mjs';
import { saveMetaCredential } from '../scripts/credential-meta.mjs';
import {
  AI_FACEBOOK_ACCOUNT_ID,
  FACEBOOK_CHUNK_SIZE,
  FACEBOOK_EXPIRED_MESSAGE,
  FACEBOOK_GRAPH_VERSION,
  FACEBOOK_MANUAL_PERMISSION,
  FACEBOOK_PERMISSION_MESSAGE,
  checkFacebookAccount,
  recoverInterruptedApiUploads,
  resetFacebookUploadLocksForTests,
  syncFacebookUpload,
  uploadFacebookJob,
} from '../server/api-upload/facebook.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const UNIQUE_TOKEN = 'P8_UNIQUE_FAKE_PAGE_TOKEN_DO_NOT_LEAK';

test('主页凭据引用只覆盖 AI 自媒体 Facebook，不影响其他账号', () => {
  const rows = [{ id: 'ai-facebook-main', credential_ref: 'old/key' }, { id: 'drama-facebook-main', credential_ref: 'drama/other' }];
  const result = applyFacebookCredentialOverride(rows, 'pubhub-meta/facebook-page-demo');
  assert.equal(result[0].credential_ref, 'pubhub-meta/facebook-page-demo');
  assert.equal(result[1].credential_ref, 'drama/other');
  assert.equal(rows[0].credential_ref, 'old/key');
  assert.throws(() => applyFacebookCredentialOverride(rows, 'invalid'), /凭据引用无效/);
});

test('Facebook 体检网络失败提示网络且不泄漏凭据', async (t) => {
  const item = accountFixture(t, { remoteId: null, prefix: 'p8-network-' });
  const result = await checkFacebookAccount(item.db, item.accountId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => { throw new Error(`network ${UNIQUE_TOKEN}`); },
  });
  assert.match(result.message, /无法连接 Facebook/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(UNIQUE_TOKEN));
});

test('Facebook 体检显示失败步骤且脱敏 Meta 错误', async (t) => {
  const item = accountFixture(t, { remoteId: null, prefix: 'p8-step-' });
  let count = 0;
  const result = await checkFacebookAccount(item.db, item.accountId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => ++count === 1 ? response(200, { id: 'page', name: '主页' }) : response(400, { error: { code: 100, message: `unsupported field ${UNIQUE_TOKEN}` } }),
  });
  assert.match(result.message, /读取主页任务权限失败/);
  assert.match(result.message, /unsupported field/);
  assert.doesNotMatch(result.message, new RegExp(UNIQUE_TOKEN));
});

test('Meta 不支持主页 tasks 字段时保留身份但不声称发布权限已验证', async (t) => {
  const item = accountFixture(t, { remoteId: null, prefix: 'p8-no-tasks-' });
  let count = 0;
  const result = await checkFacebookAccount(item.db, item.accountId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => ++count === 1 ? response(200, { id: '123', name: '主页' }) : response(400, { error: { code: 100, message: '(#100) Tried accessing nonexisting field (tasks)' } }),
  });
  assert.equal(result.identity.id, '123');
  assert.equal(result.status, 'needs_reauth');
  assert.match(result.message, /人工核对 CREATE_CONTENT/);
});

test('人工核验后重复体检只接受同一主页身份', async (t) => {
  const item = accountFixture(t, { remoteId: '123', prefix: 'p8-manual-' });
  item.db.prepare("UPDATE accounts SET status='configured',status_message=? WHERE id=?").run(FACEBOOK_MANUAL_PERMISSION, item.accountId);
  let count = 0;
  const opts = { readCredential: () => UNIQUE_TOKEN, fetch: async () => ++count % 2 ? response(200, { id: '123', name: '主页' }) : response(400, { error: { code: 100, message: 'Tried accessing nonexisting field (tasks)' } }) };
  assert.equal((await checkFacebookAccount(item.db, item.accountId, opts)).status, 'configured');
  opts.fetch = async () => response(200, { id: 'different', name: '其他主页' });
  // 第二次请求也必须返回字段不支持，才能走人工核验分支。
  count = 0;
  opts.fetch = async () => ++count % 2 ? response(200, { id: 'different', name: '其他主页' }) : response(400, { error: { code: 100, message: 'Tried accessing nonexisting field (tasks)' } });
  assert.equal((await checkFacebookAccount(item.db, item.accountId, opts)).status, 'identity_mismatch');
});

function database(t, prefix = 'publish-hub-p8-') {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  const db = openDatabase(resolve(dir, 'test.sqlite3'));
  t.after(() => db.close());
  return { db, dir };
}

function response(status, payload) {
  return { ok: status >= 200 && status < 300, status, async json() { return payload; } };
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function accountFixture(t, options = {}) {
  const { db, dir } = database(t, options.prefix);
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  db.prepare(`UPDATE accounts SET remote_id=?, handle=?, status=?, status_message=NULL WHERE id=?`)
    .run(options.remoteId === undefined ? 'page-p8' : options.remoteId, 'P8 测试主页', options.accountStatus || 'configured', AI_FACEBOOK_ACCOUNT_ID);
  return { db, dir, accountId: AI_FACEBOOK_ACCOUNT_ID };
}

function uploadFixture(t, options = {}) {
  const fixture = accountFixture(t, options);
  const content = options.content || Buffer.alloc(FACEBOOK_CHUNK_SIZE + 19, 7);
  const video = resolve(fixture.dir, 'p8-video.mp4');
  writeFileSync(video, content);
  const sha256 = digest(content);
  const assetId = Number(fixture.db.prepare(`INSERT INTO assets
    (business_id,sha256,path,title,duration,width,height,fps,vcodec,acodec,size,faststart,demo)
    VALUES ('ai_media',?,?,?,120,1080,1920,30,'h264','aac',?,0,0)`)
    .run(sha256, video, 'P8 素材', content.length).lastInsertRowid);
  let versionId = null;
  let cover = null;
  if (options.cover) {
    cover = resolve(fixture.dir, 'cover-16x9.jpg');
    writeFileSync(cover, Buffer.from('offline-cover'));
    versionId = Number(fixture.db.prepare(`INSERT INTO asset_versions (asset_id,version,path,cover_set,demo)
      VALUES (?,'v1',?,?,0)`).run(assetId, video, JSON.stringify({ '16x9': cover })).lastInsertRowid);
  }
  const projectId = `P8-${Math.random().toString(16).slice(2, 10)}`;
  fixture.db.prepare("INSERT INTO projects (id,business_id,asset_id,title,demo) VALUES (?,'ai_media',?,'P8 工程',0)").run(projectId, assetId);
  const copy = { body: `P8 离线正文 ${UNIQUE_TOKEN.replace('TOKEN', 'COPY')}`, human_reviewed: true, cover_ratios: options.cover ? ['16x9'] : [] };
  const jobId = Number(fixture.db.prepare(`INSERT INTO jobs
    (project_id,account_id,asset_id,asset_version_id,copy_json,state,approval_hash,demo)
    VALUES (?,?,?,?,?,?,?,0)`).run(projectId, AI_FACEBOOK_ACCOUNT_ID, assetId, versionId, JSON.stringify(copy), options.state || 'approved', null).lastInsertRowid);
  if ((options.state || 'approved') === 'approved') fixture.db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(approvalHashForJob(fixture.db, jobId), jobId);
  return { ...fixture, content, video, sha256, assetId, versionId, cover, projectId, jobId, copy };
}

test('Facebook API 上传前批准哈希失效会退回草稿且不调用 fetch', async (t) => {
  const item = uploadFixture(t, { prefix: 'p8-stale-approval-' });
  item.db.prepare("UPDATE projects SET planned_at='2026-12-02T10:00:00+08:00' WHERE id=?").run(item.projectId);
  let calls = 0;
  await assert.rejects(uploadFacebookJob(item.db, item.jobId, { confirm: true }, { fetch: async () => { calls += 1; } }), /批准已失效/);
  assert.equal(calls, 0);
  assert.equal(item.db.prepare('SELECT state FROM jobs WHERE id=?').get(item.jobId).state, 'draft');
});

function formObject(body) {
  return Object.fromEntries([...body.entries()].filter(([, value]) => typeof value === 'string'));
}

test('schema 10 与凭据脚本使用隐藏交互，不把令牌放进参数', () => {
  assert.ok(SCHEMA_VERSION >= 10);
  const calls = [];
  const output = [];
  const saved = saveMetaCredential({
    runner(command, args, options) { calls.push({ command, args, options }); return { status: 0 }; },
    output(message) { output.push(message); },
  });
  assert.deepEqual(saved, { service: 'pubhub-meta', account: 'ai-facebook-main' });
  assert.deepEqual(calls[0].args, ['add-generic-password', '-U', '-s', 'pubhub-meta', '-a', 'ai-facebook-main', '-w']);
  assert.equal(calls[0].options.stdio, 'inherit');
  assert.equal(JSON.stringify(calls).includes(UNIQUE_TOKEN), false);
  assert.deepEqual(output, ['已保存']);
});

test('Facebook API 体检写入主页候选，处理 190、权限不足和身份不符', async (t) => {
  const success = accountFixture(t, { remoteId: null, prefix: 'p8-health-success-' });
  const calls = [];
  const ok = await checkFacebookAccount(success.db, success.accountId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return calls.length === 1
        ? response(200, { id: 'page-candidate', name: '候选主页' })
        : response(200, { id: 'page-candidate', name: '候选主页', tasks: ['CREATE_CONTENT', 'ANALYZE'] });
    },
  });
  assert.equal(ok.status, 'configured');
  assert.equal(ok.needsConfirmation, true);
  assert.equal(success.db.prepare('SELECT identity_candidate FROM accounts WHERE id=?').get(success.accountId).identity_candidate, 'page-candidate');
  assert.ok(calls.every((call) => call.url.includes(`/${FACEBOOK_GRAPH_VERSION}/`) && call.init.headers.Authorization === `Bearer ${UNIQUE_TOKEN}`));
  assert.equal(calls.some((call) => call.url.includes(UNIQUE_TOKEN)), false);

  const expired = accountFixture(t, { prefix: 'p8-health-expired-' });
  const invalid = await checkFacebookAccount(expired.db, expired.accountId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => response(400, { error: { code: 190, message: `expired ${UNIQUE_TOKEN}` } }),
  });
  assert.equal(invalid.status, 'needs_reauth');
  assert.equal(invalid.message, FACEBOOK_EXPIRED_MESSAGE);
  assert.equal(JSON.stringify(invalid).includes(UNIQUE_TOKEN), false);

  const permissions = accountFixture(t, { remoteId: null, prefix: 'p8-health-permissions-' });
  let permissionCall = 0;
  const denied = await checkFacebookAccount(permissions.db, permissions.accountId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => ++permissionCall === 1
      ? response(200, { id: 'page-permission', name: '权限主页' })
      : response(200, { id: 'page-permission', name: '权限主页', tasks: ['ANALYZE'] }),
  });
  assert.equal(denied.status, 'needs_reauth');
  assert.equal(denied.message, FACEBOOK_PERMISSION_MESSAGE);

  const mismatch = accountFixture(t, { remoteId: 'bound-page', prefix: 'p8-health-mismatch-' });
  let mismatchCall = 0;
  const changed = await checkFacebookAccount(mismatch.db, mismatch.accountId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => ++mismatchCall === 1
      ? response(200, { id: 'other-page', name: '其他主页' })
      : response(200, { id: 'other-page', name: '其他主页', tasks: ['CREATE_CONTENT'] }),
  });
  assert.equal(changed.status, 'identity_mismatch');
  assert.equal(mismatch.db.prepare('SELECT remote_id FROM accounts WHERE id=?').get(mismatch.accountId).remote_id, 'bound-page');
});

test('Facebook 分段上传按 start、transfer、finish 顺序执行并写入 submitted', async (t) => {
  const item = uploadFixture(t);
  const calls = [];
  const fetch = async (url, init) => {
    const fields = formObject(init.body);
    calls.push({ url, phase: fields.upload_phase, fields, auth: init.headers.Authorization });
    if (fields.upload_phase === 'start') return response(200, { upload_session_id: 'session-p8', video_id: 'video-p8', start_offset: '0', end_offset: String(FACEBOOK_CHUNK_SIZE) });
    if (fields.upload_phase === 'transfer' && Number(fields.start_offset) === 0) return response(200, { start_offset: String(FACEBOOK_CHUNK_SIZE), end_offset: String(item.content.length) });
    if (fields.upload_phase === 'transfer') return response(200, { start_offset: String(item.content.length), end_offset: String(item.content.length) });
    return response(200, { success: true, permalink_url: 'https://www.facebook.com/videos/video-p8' });
  };
  const result = await uploadFacebookJob(item.db, item.jobId, { confirm: true }, { readCredential: () => UNIQUE_TOKEN, fetch });
  assert.deepEqual(calls.map((call) => call.phase), ['start', 'transfer', 'transfer', 'finish']);
  assert.equal(calls[0].fields.file_size, String(item.content.length));
  assert.equal(calls.at(-1).fields.description, item.copy.body);
  assert.equal(calls.at(-1).fields.published, 'true');
  assert.ok(calls.every((call) => call.auth === `Bearer ${UNIQUE_TOKEN}`));
  assert.equal(result.state, 'submitted');
  assert.deepEqual({ ...item.db.prepare('SELECT state,upload_session_id,upload_video_id,upload_offset FROM jobs WHERE id=?').get(item.jobId) }, {
    state: 'submitted', upload_session_id: 'session-p8', upload_video_id: 'video-p8', upload_offset: item.content.length,
  });
  const submittedPost = item.db.prepare('SELECT remote_id,state,title_snapshot FROM posts WHERE job_id=?').get(item.jobId);
  assert.equal(submittedPost.remote_id, 'video-p8');
  assert.equal(submittedPost.title_snapshot, item.copy.body.split('\n')[0]);
});

test('Facebook 上传从已保存 offset 续传，不新建视频', async (t) => {
  const item = uploadFixture(t, { state: 'uploading', prefix: 'p8-resume-' });
  item.db.prepare('UPDATE jobs SET upload_session_id=?,upload_video_id=?,upload_offset=?,upload_size=? WHERE id=?')
    .run('session-resume', 'video-resume', FACEBOOK_CHUNK_SIZE, item.content.length, item.jobId);
  const phases = [];
  const result = await uploadFacebookJob(item.db, item.jobId, { confirm: true }, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async (_url, init) => {
      const fields = formObject(init.body); phases.push(fields.upload_phase);
      if (fields.upload_phase === 'transfer') {
        assert.equal(fields.start_offset, String(FACEBOOK_CHUNK_SIZE));
        return response(200, { start_offset: String(item.content.length), end_offset: String(item.content.length) });
      }
      return response(200, { success: true });
    },
  });
  assert.deepEqual(phases, ['transfer', 'finish']);
  assert.equal(result.videoId, 'video-resume');
});

test('Facebook 上传拒绝错误确认与非 approved 状态', async (t) => {
  const missing = uploadFixture(t, { prefix: 'p8-confirm-' });
  await assert.rejects(uploadFacebookJob(missing.db, missing.jobId, {}, {}), /确认 API 上传/);
  await assert.rejects(uploadFacebookJob(missing.db, missing.jobId, { confirm: 'publish' }, {}), /确认 API 上传/);
  missing.db.prepare("UPDATE jobs SET state='ready' WHERE id=?").run(missing.jobId);
  await assert.rejects(uploadFacebookJob(missing.db, missing.jobId, { confirm: true }, {}), /approved/);
});

test('POST /api/jobs/:id/api-upload 受本地口令和明确确认保护', async (t) => {
  const item = uploadFixture(t, { content: Buffer.from('endpoint-video'), prefix: 'p8-endpoint-' });
  let graphCalls = 0;
  const server = createPublishHubServer({
    db: item.db,
    key: 'p8-local-key',
    dist: item.dir,
    profileRoot: resolve(item.dir, 'profiles'),
    articleOptions: { sourceDir: item.dir },
    releasePackageOptions: { package_source_dir: item.dir, package_copy_fallback_dir: item.dir, package_content_root: item.dir },
    facebookOptions: {
      readCredential: () => UNIQUE_TOKEN,
      fetch: async (_url, init) => {
        graphCalls += 1;
        const fields = formObject(init.body);
        if (fields.upload_phase === 'start') return response(200, { upload_session_id: 'session-endpoint', video_id: 'video-endpoint', start_offset: '0', end_offset: String(item.content.length) });
        if (fields.upload_phase === 'transfer') return response(200, { start_offset: String(item.content.length), end_offset: String(item.content.length) });
        return response(200, { success: true });
      },
    },
  });
  t.after(() => new Promise((done) => server.close(done)));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}/api/jobs/${item.jobId}/api-upload`;
  const unauthorized = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(unauthorized.status, 401);
  const rejected = await fetch(endpoint, {
    method: 'POST', headers: { Authorization: 'Bearer p8-local-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: 'publish' }),
  });
  assert.equal(rejected.status, 400);
  assert.equal(graphCalls, 0);
  const accepted = await fetch(endpoint, {
    method: 'POST', headers: { Authorization: 'Bearer p8-local-key', 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: true }),
  });
  assert.equal(accepted.status, 200);
  assert.equal((await accepted.json()).state, 'submitted');
  assert.equal(graphCalls, 3);
});

test('结果不明进入 unknown 且不重试，明确 4xx 进入 failed', async (t) => {
  const unknown = uploadFixture(t, { prefix: 'p8-unknown-' });
  let unknownCalls = 0;
  await assert.rejects(uploadFacebookJob(unknown.db, unknown.jobId, { confirm: true }, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => { unknownCalls += 1; return response(503, { error: { message: `temporary ${UNIQUE_TOKEN}` } }); },
  }), /REDACTED/);
  assert.equal(unknownCalls, 1);
  assert.equal(unknown.db.prepare('SELECT state FROM jobs WHERE id=?').get(unknown.jobId).state, 'unknown');

  const failed = uploadFixture(t, { prefix: 'p8-failed-' });
  let failedCalls = 0;
  await assert.rejects(uploadFacebookJob(failed.db, failed.jobId, { confirm: true }, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => { failedCalls += 1; return response(400, { error: { message: `bad parameter ${UNIQUE_TOKEN}` } }); },
  }), /REDACTED/);
  assert.equal(failedCalls, 1);
  assert.equal(failed.db.prepare('SELECT state FROM jobs WHERE id=?').get(failed.jobId).state, 'failed');
});

test('16:9 thumb 失败只记脱敏警告，finish 仍完成', async (t) => {
  const item = uploadFixture(t, { cover: true, content: Buffer.from('short-offline-video'), prefix: 'p8-thumb-' });
  const paths = [];
  const result = await uploadFacebookJob(item.db, item.jobId, { confirm: true }, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async (url, init) => {
      paths.push(url);
      if (url.endsWith('/thumbnails')) return response(400, { error: { message: `thumb denied ${UNIQUE_TOKEN}` } });
      const fields = formObject(init.body);
      if (fields.upload_phase === 'start') return response(200, { upload_session_id: 'session-thumb', video_id: 'video-thumb', start_offset: '0', end_offset: String(item.content.length) });
      if (fields.upload_phase === 'transfer') return response(200, { start_offset: String(item.content.length), end_offset: String(item.content.length) });
      return response(200, { success: true });
    },
  });
  assert.equal(result.state, 'submitted');
  assert.ok(paths.some((path) => path.endsWith('/video-thumb/thumbnails')));
  const warning = item.db.prepare('SELECT upload_warning FROM jobs WHERE id=?').get(item.jobId).upload_warning;
  assert.match(warning, /封面上传失败/);
  assert.equal(warning.includes(UNIQUE_TOKEN), false);
});

test('令牌不进入日志、错误、返回值，ready 同步为 published', async (t) => {
  const item = uploadFixture(t, { content: Buffer.from('sync-offline-video'), prefix: 'p8-secret-' });
  const uploaded = await uploadFacebookJob(item.db, item.jobId, { confirm: true }, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async (_url, init) => {
      const fields = formObject(init.body);
      if (fields.upload_phase === 'start') return response(200, { upload_session_id: 'session-secret', video_id: 'video-secret', start_offset: '0', end_offset: String(item.content.length) });
      if (fields.upload_phase === 'transfer') return response(200, { start_offset: String(item.content.length), end_offset: String(item.content.length) });
      return response(200, { success: true });
    },
  });
  const synced = await syncFacebookUpload(item.db, item.jobId, {
    readCredential: () => UNIQUE_TOKEN,
    fetch: async () => response(200, { status: { video_status: 'ready' }, permalink_url: 'https://www.facebook.com/videos/video-secret' }),
  });
  const stored = JSON.stringify({
    logs: item.db.prepare('SELECT action,detail FROM logs WHERE project_id=?').all(item.projectId),
    job: item.db.prepare('SELECT * FROM jobs WHERE id=?').get(item.jobId),
    post: item.db.prepare('SELECT * FROM posts WHERE job_id=?').get(item.jobId),
    uploaded, synced,
  });
  assert.equal(stored.includes(UNIQUE_TOKEN), false);
  assert.equal(synced.state, 'published');
  assert.equal(item.db.prepare('SELECT state FROM posts WHERE job_id=?').get(item.jobId).state, 'published');
});

test('API Facebook 预检跳过浏览器与 faststart，检查绑定、令牌、正文、大小和时长', async (t) => {
  const item = uploadFixture(t, { state: 'draft', content: Buffer.from('preflight-video'), prefix: 'p8-preflight-' });
  const result = await runPreflight(item.db, item.jobId, {
    exists: () => true,
    sha256File: async () => item.sha256,
    probeVideo: () => ({ duration: 120, width: 1080, height: 1920, fps: 30, vcodec: 'h264', acodec: 'aac', size: item.content.length, faststart: false }),
  });
  assert.equal(result.ready, true);
  const ids = result.checks.map((check) => check.id);
  for (const id of ['api-driver', 'identity-bound', 'credential-health', 'facebook-body', 'facebook-size', 'facebook-duration']) assert.ok(ids.includes(id));
  assert.equal(ids.includes('browser-login'), false);
  assert.equal(ids.includes('faststart'), false);
  assert.equal(ids.includes('publisher-duplicate'), false);
});

test('重启恢复只把 API uploading 改为 unknown', (t) => {
  const item = uploadFixture(t, { state: 'uploading', prefix: 'p8-recovery-' });
  assert.equal(recoverInterruptedApiUploads(item.db), 1);
  const recovered = item.db.prepare('SELECT state,failure_reason FROM jobs WHERE id=?').get(item.jobId);
  assert.equal(recovered.state, 'unknown');
  assert.match(recovered.failure_reason, /禁止自动重试/);
  assert.equal(recoverInterruptedApiUploads(item.db), 0);
});

test('syncAccounts 从 browser 切换 api 时保留已绑定 remote_id', (t) => {
  const { db, dir } = database(t, 'p8-sync-accounts-');
  const config = resolve(dir, 'accounts.json');
  writeFileSync(config, JSON.stringify([{
    id: AI_FACEBOOK_ACCOUNT_ID, business_id: 'ai_media', platform: 'facebook', handle: '测试主页',
    remote_id: null, driver: 'browser', status: 'not_connected', login_required: false, cdp_port: 9363,
  }]));
  syncAccounts(db, config);
  db.prepare("UPDATE accounts SET remote_id='bound-before-switch',status='configured' WHERE id=?").run(AI_FACEBOOK_ACCOUNT_ID);
  writeFileSync(config, JSON.stringify([{
    id: AI_FACEBOOK_ACCOUNT_ID, business_id: 'ai_media', platform: 'facebook', handle: '测试主页',
    remote_id: null, driver: 'api', credential_ref: 'pubhub-meta/ai-facebook-main', status: 'needs_reauth', login_required: false,
  }]));
  syncAccounts(db, config);
  const account = db.prepare('SELECT driver,remote_id,credential_ref,status FROM accounts WHERE id=?').get(AI_FACEBOOK_ACCOUNT_ID);
  assert.deepEqual({ ...account }, { driver: 'api', remote_id: 'bound-before-switch', credential_ref: 'pubhub-meta/ai-facebook-main', status: 'needs_reauth' });
});

test.afterEach(() => resetFacebookUploadLocksForTests());
