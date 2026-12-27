import { existsSync, readFileSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import { sha256File } from '../assets.mjs';
import { readKeychainCredential, redactSecrets } from '../credentials.mjs';
import { withTransaction } from '../db.mjs';
import { assertApprovalCurrent, facebookUploadMethod } from '../publishing.mjs';
import { platformPostTitle } from '../post-titles.mjs';

export const AI_FACEBOOK_ACCOUNT_ID = 'ai-facebook-main';
export const FACEBOOK_GRAPH_VERSION = 'v21.0';
export const FACEBOOK_GRAPH_ORIGIN = 'https://graph.facebook.com';
export const FACEBOOK_CHUNK_SIZE = 4 * 1024 * 1024;
export const FACEBOOK_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
export const FACEBOOK_PERMISSION_MESSAGE = '重新授权时需勾选 pages_manage_posts、pages_read_engagement、pages_show_list';
export const FACEBOOK_EXPIRED_MESSAGE = '主页令牌无效或不可用，请检查账号所配置的钥匙串凭据并重新授权';
export const FACEBOOK_MANUAL_PERMISSION = '发布权限由用户通过 me/accounts 人工核对';

const uploadLocks = new Set();

class GraphError extends Error {
  constructor(message, { status = 0, code = null, uncertain = false } = {}) {
    super(message);
    this.name = 'GraphError';
    this.status = status;
    this.code = code;
    this.uncertain = uncertain;
  }
}

function safeMessage(value, token) {
  const text = value instanceof Error ? `${value.name}: ${value.message}` : String(value || 'Facebook Graph API 请求失败');
  return redactSecrets(text, [token]);
}

function graphUrl(path) {
  return `${FACEBOOK_GRAPH_ORIGIN}/${FACEBOOK_GRAPH_VERSION}/${String(path).replace(/^\/+/, '')}`;
}

async function graphJson(fetchImpl, token, path, init = {}) {
  let response;
  try {
    response = await fetchImpl(graphUrl(path), {
      ...init,
      signal: init.signal || AbortSignal.timeout(FACEBOOK_REQUEST_TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
    });
  } catch (error) {
    throw new GraphError(safeMessage(error, token), { uncertain: true });
  }
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    const code = payload?.error?.code ?? null;
    const message = safeMessage(payload?.error?.message || `Facebook Graph API 返回 HTTP ${response.status}`, token);
    throw new GraphError(message, { status: response.status, code, uncertain: response.status >= 500 });
  }
  return payload;
}

function account(db, accountId = AI_FACEBOOK_ACCOUNT_ID) {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!row || row.id !== AI_FACEBOOK_ACCOUNT_ID || row.business_id !== 'ai_media' || row.platform !== 'facebook' || row.driver !== 'api') {
    throw new Error('只支持 ai-facebook-main 的 Facebook API 操作');
  }
  return row;
}

function setAccountStatus(db, accountId, status, message, candidate = null) {
  db.prepare(`UPDATE accounts SET status = ?, status_message = ?, login_required = 0,
    identity_candidate = ?, identity_candidate_name = ?, checked_at = ? WHERE id = ?`)
    .run(status, message || null, candidate?.id || null, candidate?.name || null, new Date().toISOString(), accountId);
}

function taskNames(tasks) {
  return (Array.isArray(tasks) ? tasks : []).map((item) => String(typeof item === 'string' ? item : item?.name || item?.task || '')).filter(Boolean);
}

export async function checkFacebookAccount(db, accountId = AI_FACEBOOK_ACCOUNT_ID, options = {}) {
  const target = account(db, accountId);
  const readCredential = options.readCredential || readKeychainCredential;
  const fetchImpl = options.fetch || globalThis.fetch;
  let token = '';
  let step = '读取凭据';
  try {
    token = await readCredential(target.credential_ref);
    step = '读取主页身份';
    const me = await graphJson(fetchImpl, token, 'me?fields=id,name');
    if (!me?.id) throw new GraphError('未读取到 Facebook 主页身份', { status: 400 });
    step = '读取主页任务权限';
    let page;
    try {
      page = await graphJson(fetchImpl, token, `${encodeURIComponent(me.id)}?fields=id,name,tasks`);
    } catch (error) {
      if (error instanceof GraphError && error.code === 100 && /nonexisting field \(tasks\)/i.test(error.message)) {
        const identity = { id: String(me.id), name: String(me.name || '').trim() };
        if (target.remote_id && String(target.remote_id) !== identity.id) {
          setAccountStatus(db, target.id, 'identity_mismatch', '主页 ID 与已绑定身份不一致', identity);
          return { accountId: target.id, status: 'identity_mismatch', identity };
        }
        if (target.remote_id && target.status === 'configured' && target.status_message === FACEBOOK_MANUAL_PERMISSION) {
          setAccountStatus(db, target.id, 'configured', FACEBOOK_MANUAL_PERMISSION, identity);
          return { accountId: target.id, status: 'configured', identity, message: FACEBOOK_MANUAL_PERMISSION };
        }
        const message = '已读取主页身份；Meta 不提供主页 tasks 字段，请通过用户口令的 me/accounts 人工核对 CREATE_CONTENT 权限';
        setAccountStatus(db, target.id, 'needs_reauth', message, identity);
        return { accountId: target.id, status: 'needs_reauth', identity, needsConfirmation: false, message };
      }
      throw error;
    }
    const identity = { id: String(page?.id || me.id), name: String(page?.name || me.name || '').trim() };
    const tasks = taskNames(page?.tasks);
    if (!tasks.includes('CREATE_CONTENT')) {
      setAccountStatus(db, target.id, 'needs_reauth', FACEBOOK_PERMISSION_MESSAGE, identity);
      return { accountId: target.id, status: 'needs_reauth', identity, message: FACEBOOK_PERMISSION_MESSAGE };
    }
    const matches = !target.remote_id || String(target.remote_id) === identity.id;
    setAccountStatus(db, target.id, matches ? 'configured' : 'identity_mismatch', matches ? null : '主页 ID 与已绑定身份不一致', identity);
    return { accountId: target.id, status: matches ? 'configured' : 'identity_mismatch', identity, needsConfirmation: !target.remote_id };
  } catch (error) {
    const invalid = error?.code === 190;
    const message = invalid || safeMessage(error, token) === 'Error: 需重新授权' ? FACEBOOK_EXPIRED_MESSAGE
      : error instanceof GraphError && error.uncertain ? '无法连接 Facebook，请检查 VPN 和工作台网络后重新体检'
      : error instanceof GraphError ? `Facebook ${step}失败（HTTP ${Number(error.status) || 0}，错误码 ${Number(error.code) || '未知'}）：${safeMessage(error, token).slice(0, 300)}`
      : 'Facebook 体检失败，请检查钥匙串凭据和网络';
    setAccountStatus(db, target.id, 'needs_reauth', message);
    return { accountId: target.id, status: 'needs_reauth', identity: null, message };
  }
}

function jobDetail(db, jobId) {
  const row = db.prepare(`
    SELECT j.*, p.business_id, p.title AS project_title, a.path AS asset_path, a.sha256, a.size,
      ac.id AS target_account_id, ac.platform, ac.handle, ac.remote_id, ac.driver,
      ac.status AS account_status, ac.credential_ref, av.cover_set
    FROM jobs j JOIN projects p ON p.id = j.project_id JOIN assets a ON a.id = j.asset_id
    JOIN accounts ac ON ac.id = j.account_id LEFT JOIN asset_versions av ON av.id = j.asset_version_id
    WHERE j.id = ?
  `).get(jobId);
  if (!row) throw new Error('发布任务不存在');
  return { ...row, copy: JSON.parse(row.copy_json || row.copy_snapshot || '{}') };
}

function assertApiJob(job) {
  if (job.target_account_id !== AI_FACEBOOK_ACCOUNT_ID || job.business_id !== 'ai_media' || job.platform !== 'facebook'
      || job.driver !== 'api' || facebookUploadMethod(job.copy) !== 'api') {
    throw new Error('该任务不属于 ai-facebook-main API 上传');
  }
}

function writeLog(db, job, action, detail) {
  db.prepare(`INSERT INTO logs (business_id,project_id,asset_id,action,actor,detail)
    VALUES (?,?,?,?, 'system', ?)`)
    .run(job.business_id, job.project_id, job.asset_id, action, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

function form(fields) {
  const value = new FormData();
  for (const [key, item] of Object.entries(fields)) if (item != null) value.append(key, String(item));
  return value;
}

function coverPath(job) {
  if (!Array.isArray(job.copy.cover_ratios) || !job.copy.cover_ratios.includes('16x9')) return null;
  let covers = {};
  try { covers = JSON.parse(job.cover_set || '{}') || {}; } catch { return null; }
  const item = covers['16x9'] || covers['16:9'];
  const path = typeof item === 'string' ? item : item?.path;
  if (!path) return null;
  const absolute = isAbsolute(path) ? path : resolve(dirname(job.asset_path), path);
  return existsSync(absolute) ? absolute : null;
}

async function defaultReadChunk(path, offset, length) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function upsertSubmittedPost(db, job, videoId, permalink = null) {
  const titleSnapshot = platformPostTitle(job.platform, job.copy, job.project_title);
  const existing = db.prepare('SELECT id FROM posts WHERE job_id = ?').get(job.id);
  if (existing) {
    db.prepare("UPDATE posts SET remote_id = ?, permalink = COALESCE(?, permalink), state = 'submitted', title_snapshot = ? WHERE id = ?")
      .run(videoId, permalink, titleSnapshot, existing.id);
  } else {
    db.prepare(`INSERT INTO posts (job_id,project_id,account_id,platform,remote_id,permalink,state,title_snapshot,external_key,demo)
      VALUES (?,?,?,?,?,?,'submitted',? ,?,0)`)
      .run(job.id, job.project_id, job.account_id, job.platform, videoId, permalink, titleSnapshot, `job:${job.id}`);
  }
}

function updateFailure(db, job, state, message, action) {
  const safe = String(message || 'Facebook API 上传失败');
  db.prepare('UPDATE jobs SET state = ?, failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(state, safe, job.id);
  writeLog(db, job, action, { jobId: job.id, error: safe });
}

export async function uploadFacebookJob(db, jobId, input = {}, options = {}) {
  if (input.confirm !== true) throw new Error('请确认 API 上传');
  const initial = jobDetail(db, jobId);
  assertApiJob(initial);
  if (!['approved', 'uploading'].includes(initial.state)) throw new Error('只有 approved 或 uploading 状态可以执行 API 上传');
  if (initial.state === 'approved') assertApprovalCurrent(db, jobId);
  if (!initial.remote_id) throw new Error('Facebook 主页身份尚未绑定');
  if (initial.account_status !== 'configured') throw new Error('Facebook 凭据体检状态不是 configured');
  if (uploadLocks.has(jobId)) throw new Error('该任务已有 API 上传正在进行');
  const duplicate = db.prepare(`SELECT j.id FROM jobs j WHERE j.asset_id = ? AND j.account_id = ?
    AND j.id <> ? AND j.state IN ('submitted','published') LIMIT 1`).get(initial.asset_id, initial.account_id, jobId);
  if (duplicate) throw new Error('同素材×同账号已有已提交或已发布上传');

  uploadLocks.add(jobId);
  let token = '';
  let started = initial.state === 'uploading';
  try {
    const actualHash = await (options.sha256File || sha256File)(initial.asset_path);
    if (actualHash !== initial.sha256) throw new Error('素材 sha256 与档案不一致');
    const size = statSync(initial.asset_path).size;
    token = await (options.readCredential || readKeychainCredential)(initial.credential_ref);
    const fetchImpl = options.fetch || globalThis.fetch;
    const readChunk = options.readChunk || defaultReadChunk;
    let sessionId = initial.upload_session_id;
    let videoId = initial.upload_video_id;
    let offset = Number(initial.upload_offset || 0);
    let serverEnd = Math.min(size, offset + FACEBOOK_CHUNK_SIZE);

    if (!started) {
      db.prepare(`UPDATE jobs SET state='uploading', failure_reason=NULL, upload_size=?, upload_offset=0,
        upload_warning=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(size, jobId);
      started = true;
      writeLog(db, initial, 'facebook.upload.started', { jobId, size });
      const payload = await graphJson(fetchImpl, token, `${encodeURIComponent(initial.remote_id)}/videos`, {
        method: 'POST', body: form({ upload_phase: 'start', file_size: size }),
      });
      sessionId = String(payload?.upload_session_id || '');
      videoId = String(payload?.video_id || '');
      offset = Number(payload?.start_offset || 0);
      serverEnd = Number(payload?.end_offset || Math.min(size, offset + FACEBOOK_CHUNK_SIZE));
      if (!sessionId || !videoId || !Number.isFinite(offset)) throw new GraphError('Facebook start 回包不完整', { uncertain: true });
      db.prepare(`UPDATE jobs SET upload_session_id=?, upload_video_id=?, upload_offset=?, upload_size=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`)
        .run(sessionId, videoId, offset, size, jobId);
    } else {
      if (!sessionId || !videoId) throw new GraphError('上传会话信息不完整，禁止新建视频自动重试', { uncertain: true });
      writeLog(db, initial, 'facebook.upload.resumed', { jobId, offset });
    }

    while (offset < size) {
      const requestedEnd = Math.min(size, offset + FACEBOOK_CHUNK_SIZE, serverEnd > offset ? serverEnd : size);
      const chunk = await readChunk(initial.asset_path, offset, requestedEnd - offset);
      if (!chunk.length) throw new GraphError('读取视频分段失败', { uncertain: true });
      const body = form({ upload_phase: 'transfer', upload_session_id: sessionId, start_offset: offset });
      body.append('video_file_chunk', new Blob([chunk]), 'chunk.bin');
      const payload = await graphJson(fetchImpl, token, `${encodeURIComponent(initial.remote_id)}/videos`, { method: 'POST', body });
      const next = Number(payload?.start_offset);
      serverEnd = Number(payload?.end_offset || Math.min(size, next + FACEBOOK_CHUNK_SIZE));
      if (!Number.isFinite(next) || next <= offset || next > size) throw new GraphError('Facebook transfer offset 无效', { uncertain: true });
      offset = next;
      db.prepare('UPDATE jobs SET upload_offset=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(offset, jobId);
      writeLog(db, initial, 'facebook.upload.progress', { jobId, offset });
    }

    const finished = await graphJson(fetchImpl, token, `${encodeURIComponent(initial.remote_id)}/videos`, {
      method: 'POST',
      body: form({ upload_phase: 'finish', upload_session_id: sessionId, description: String(initial.copy.body || ''), published: true }),
    });
    if (!finished || finished.success !== true) throw new GraphError('Facebook finish 未返回明确成功结果', { uncertain: true });
    // 自定义封面要在 finish 之后设置（视频对象此时才完整）；失败只记警告，不影响上传结果
    const cover = coverPath(initial);
    if (cover) {
      try {
        const body = new FormData();
        body.append('source', new Blob([readFileSync(cover)]), basename(cover));
        body.append('is_preferred', 'true');
        await graphJson(fetchImpl, token, `${encodeURIComponent(videoId)}/thumbnails`, { method: 'POST', body });
      } catch (error) {
        const warning = `16:9 封面上传失败：${safeMessage(error, token)}`;
        db.prepare('UPDATE jobs SET upload_warning=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(warning, jobId);
        writeLog(db, initial, 'facebook.upload.thumb-warning', { jobId, warning });
      }
    }

    const permalink = finished.permalink_url || finished.permalink || null;
    withTransaction(db, () => {
      db.prepare("UPDATE jobs SET state='submitted', failure_reason=NULL, upload_offset=?, updated_at=CURRENT_TIMESTAMP WHERE id=?").run(size, jobId);
      upsertSubmittedPost(db, initial, videoId, permalink);
      writeLog(db, initial, 'facebook.upload.completed', { jobId, videoId });
    });
    return { jobId, state: 'submitted', videoId, offset: size, size, warning: jobDetail(db, jobId).upload_warning || null };
  } catch (error) {
    const message = safeMessage(error, token);
    if (started) updateFailure(db, initial, error?.uncertain ? 'unknown' : 'failed', message,
      error?.uncertain ? 'facebook.upload.unknown' : 'facebook.upload.failed');
    throw new Error(message);
  } finally {
    uploadLocks.delete(jobId);
  }
}

function remoteReady(payload) {
  const status = payload?.status;
  return String(status?.video_status || status?.status || status || '').toLowerCase() === 'ready';
}

export async function syncFacebookUpload(db, jobId, options = {}) {
  const job = jobDetail(db, jobId);
  assertApiJob(job);
  if (!['submitted', 'published'].includes(job.state)) throw new Error('只有 submitted 任务可以同步 Facebook 结果');
  if (!job.upload_video_id) throw new Error('任务没有 Facebook video_id');
  const token = await (options.readCredential || readKeychainCredential)(job.credential_ref);
  const payload = await graphJson(options.fetch || globalThis.fetch, token,
    `${encodeURIComponent(job.upload_video_id)}?fields=status,permalink_url`);
  const state = remoteReady(payload) ? 'published' : 'submitted';
  const permalink = payload?.permalink_url || null;
  withTransaction(db, () => {
    db.prepare('UPDATE jobs SET state=?, updated_at=CURRENT_TIMESTAMP WHERE id=?').run(state, jobId);
    db.prepare(`UPDATE posts SET state=?, permalink=COALESCE(?,permalink),
      published_at=CASE WHEN ?='published' THEN COALESCE(published_at,?) ELSE published_at END WHERE job_id=?`)
      .run(state, permalink, state, new Date().toISOString(), jobId);
    writeLog(db, job, 'facebook.upload.synced', { jobId, state, videoId: job.upload_video_id });
  });
  return { jobId, state, videoId: job.upload_video_id, permalink };
}

export function facebookCover(db, jobId) {
  const job = jobDetail(db, jobId);
  assertApiJob(job);
  const path = coverPath(job);
  if (!path) throw new Error('该任务没有 16:9 封面');
  const extension = extname(path).toLowerCase();
  if (!['.png', '.jpg', '.jpeg'].includes(extension)) throw new Error('封面格式不受支持');
  return { body: readFileSync(path), contentType: extension === '.png' ? 'image/png' : 'image/jpeg', name: basename(path) };
}

export function recoverInterruptedApiUploads(db) {
  const rows = db.prepare(`SELECT j.id,j.project_id,j.asset_id,p.business_id FROM jobs j
    JOIN projects p ON p.id=j.project_id JOIN accounts a ON a.id=j.account_id
    WHERE j.state='uploading' AND a.id=? AND a.driver='api'
      AND COALESCE(json_extract(j.copy_json,'$.upload_method'),'api')='api'`).all(AI_FACEBOOK_ACCOUNT_ID);
  for (const job of rows) {
    db.prepare("UPDATE jobs SET state='unknown', failure_reason=?, updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .run('API 上传过程中工作台被关闭，请到 Facebook 主页确认是否已发出；禁止自动重试', job.id);
    writeLog(db, job, 'facebook.upload.interrupted', { jobId: job.id });
  }
  return rows.length;
}

export function resetFacebookUploadLocksForTests() {
  uploadLocks.clear();
}
