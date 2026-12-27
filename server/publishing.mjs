import { checkLocalVideo, recordLocalVideo } from './xhs-local.mjs';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from 'node:fs';
import { basename, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { probeVideo, sha256File } from './assets.mjs';
import { validateJobIsolation } from './businesses.mjs';
import { withTransaction } from './db.mjs';
import { readTradeMetaRecords } from './importers/trade-meta-records.mjs';
import { readYoutubeRows } from './importers/youtube-uploads.mjs';
import { PLATFORMS, validate as validateVendorBundle, xWeight } from '../vendor/maitian-publisher/lib/bundle.js';
import { PLATFORM_RULES, validatePlatformCopy } from './browser/adapters/rules.mjs';
import { platformPostTitle } from './post-titles.mjs';
import { facebookBrowserHealth } from './browser/facebook-account.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const META_PUBLISHER = resolve(process.env.PUBHUB_META_PUBLISHER || join_or_resolve(ROOT, 'publishers/meta/publisher.py'));
export const META_WORKDIR = resolve(process.env.PUBHUB_META_WORKDIR || join_or_resolve(ROOT, 'publishers/meta'));
export const YOUTUBE_UPLOADER = resolve(process.env.PUBHUB_YOUTUBE_UPLOADER || join_or_resolve(ROOT, 'publishers/youtube/uploader.py'));
function join_or_resolve(base, sub) { return resolve(base, sub); }
export const DEFAULT_HANDOFF_ROOT = resolve(ROOT, 'data/handoff');

export const CONTENT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const META_PLATFORMS = new Set(['facebook', 'instagram']);
const VENDOR_BROWSER_PLATFORMS = new Set(['douyin', 'bilibili', 'xhs', 'channels', 'youtube', 'x', 'instagram']);
const CUSTOM_BROWSER_PLATFORMS = new Set(Object.keys(PLATFORM_RULES));
const BROWSER_PLATFORMS = new Set([...VENDOR_BROWSER_PLATFORMS, ...CUSTOM_BROWSER_PLATFORMS]);
export const REQUIRED_COVERS = {
  douyin: ['4x3', '3x4'], bilibili: ['4x3', '16x9'], xhs: ['3x4'], channels: ['3x4'], // 视频号分享卡默认用视频第一帧，4:3 有则上传、缺省不拦截
  youtube: [], x: [], facebook: [], instagram: [],
  tiktok: [], linkedin: [], threads: [], pinterest: [], wechat_mp: [], zhihu: [],
};

export function bilibiliCoverRatio(covers, requested) {
  const ratios = Array.isArray(requested) ? requested.map((ratio) => String(ratio).replace(':', 'x')) : [];
  if (ratios.includes('16x9') && !ratios.includes('4x3')) return '16x9';
  if (!(covers['4x3'] || covers['4:3']) && (covers['16x9'] || covers['16:9'])) return '16x9';
  return '4x3';
}

function browserPlatformCopy(platform, copy) {
  if (platform === 'instagram') {
    const hashtags = (copy.hashtags || []).map((item) => `#${String(item).replace(/^#/, '')}`);
    return { ...copy, caption: [copy.caption, hashtags.join(' ')].filter(Boolean).join('\n\n') };
  }
  return copy;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function normalizeCopy(copy) {
  return JSON.stringify(canonical(copy && typeof copy === 'object' ? copy : {}));
}

export function facebookUploadMethod(copy) {
  return copy?.upload_method === 'browser' ? 'browser' : 'api';
}

export function normalizePlannedAt(value) {
  if (value == null || value === '') return null;
  const text = String(value).trim();
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2}))?$/.exec(text);
  if (local) return `${local[1]}${local[2] ? `:${local[2]}` : ''}+08:00`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(text)
      && Number.isFinite(Date.parse(text))) return text;
  throw new Error('计划时间格式无效，请使用北京时间日期和时间');
}

export function computeApprovalHash({ assetSha256, accountId, copy, scheduledAt }) {
  return createHash('sha256')
    .update(String(assetSha256))
    .update('\0')
    .update(String(accountId))
    .update('\0')
    .update(normalizeCopy(copy))
    .update('\0')
    .update(String(scheduledAt || ''))
    .digest('hex');
}

function jobDetail(db, jobId) {
  const row = db.prepare(`
    SELECT j.*, pr.business_id, pr.title AS project_title, pr.master_copy, pr.video_copy, pr.zh_copy, pr.planned_at,
      a.sha256, a.path AS asset_path, a.title AS asset_title, a.duration, a.width, a.height,
      a.fps, a.vcodec, a.acodec, a.size, a.faststart,
      ac.platform, ac.handle, ac.remote_id, ac.driver, ac.status AS account_status,
      ac.chrome_profile, ac.cdp_port,
      b.review_requirement,
      av.cover_set, av.path AS version_path
    FROM jobs j
    JOIN projects pr ON pr.id = j.project_id
    JOIN assets a ON a.id = j.asset_id
    JOIN accounts ac ON ac.id = j.account_id
    JOIN businesses b ON b.id = pr.business_id
    LEFT JOIN asset_versions av ON av.id = j.asset_version_id
    WHERE j.id = ?
  `).get(jobId);
  if (!row) throw new Error('发布任务不存在');
  return {
    ...row,
    copy: JSON.parse(row.copy_json || row.copy_snapshot || '{}'),
    checks: JSON.parse(row.checks_json || '[]'),
  };
}

export function approvalHashForJob(db, jobId) {
  const job = jobDetail(db, jobId);
  return computeApprovalHash({
    assetSha256: job.sha256,
    accountId: job.account_id,
    copy: { ...job.copy, _master_copy: job.master_copy || '', _video_copy: job.video_copy || '', _zh_copy: job.zh_copy || '', _asset_version_id: job.asset_version_id || null },
    scheduledAt: job.scheduled_at || job.planned_at,
  });
}

export function assertApprovalCurrent(db, jobId) {
  const job = jobDetail(db, jobId);
  const currentHash = approvalHashForJob(db, jobId);
  if (job.state === 'approved' && job.approval_hash && job.approval_hash === currentHash) return job;
  if (job.state === 'approved') {
    const invalidatedAt = new Date().toISOString();
    withTransaction(db, () => {
      db.prepare(`UPDATE jobs SET state='draft', checks_json=NULL, preflight_hash=NULL,
        approval_hash=NULL, approved_at=NULL, approved_by_note=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(jobId);
      db.prepare('UPDATE approvals SET invalidated_at=? WHERE job_id=? AND invalidated_at IS NULL').run(invalidatedAt, jobId);
      db.prepare(`INSERT INTO logs (business_id,project_id,asset_id,action,actor,detail)
        VALUES (?,?,?,'approval.invalidated','system',?)`)
        .run(job.business_id, job.project_id, job.asset_id, JSON.stringify({ jobId, reason: '批准哈希与当前任务内容不一致' }));
    });
  }
  throw new Error('批准已失效，请重新预检和批准');
}

export function listEditorData(db, businessId = 'trade') {
  const assets = db.prepare(`
    SELECT id, title, path, sha256, duration, width, height, fps, vcodec, acodec, size, faststart,
      (SELECT id FROM asset_versions av WHERE av.asset_id = assets.id ORDER BY av.created_at DESC, av.id DESC LIMIT 1) AS default_version_id,
      (SELECT cover_set FROM asset_versions av WHERE av.asset_id = assets.id ORDER BY av.created_at DESC, av.id DESC LIMIT 1) AS cover_set
    FROM assets WHERE business_id = ? AND demo = 0 ORDER BY created_at DESC, id DESC
  `).all(businessId);
  const accounts = db.prepare(`
    SELECT id, platform, handle, remote_id, driver, status, chrome_profile, cdp_port
    FROM accounts WHERE business_id = ? ORDER BY platform, handle
  `).all(businessId);
  const projects = db.prepare(`
    SELECT pr.*, COUNT(j.id) AS job_count
    FROM projects pr LEFT JOIN jobs j ON j.project_id = pr.id
    WHERE pr.business_id = ? AND pr.demo = 0
    GROUP BY pr.id ORDER BY pr.created_at DESC
  `).all(businessId);
  const versions = db.prepare(`SELECT av.id, av.asset_id, av.version, av.variant, av.cover_set
    FROM asset_versions av JOIN assets a ON a.id = av.asset_id WHERE a.business_id = ? AND av.demo = 0
    ORDER BY av.asset_id, av.created_at DESC, av.id DESC`).all(businessId);
  const reviewRequirement = db.prepare('SELECT review_requirement FROM businesses WHERE id = ?').get(businessId)?.review_requirement || '';
  const notes = db.prepare(`
    SELECT n.*, pr.title AS source_title
    FROM business_notes n JOIN projects pr ON pr.id = n.source_project_id
    WHERE n.business_id = ? AND n.done_at IS NULL
    ORDER BY n.created_at DESC, n.id DESC
  `).all(businessId);
  return { businessId, reviewRequirement, assets, versions, accounts, projects, notes };
}

export function getProjectEditor(db, projectId) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!project) throw new Error('发布工程不存在');
  const jobs = db.prepare('SELECT id FROM jobs WHERE project_id = ? ORDER BY id').all(projectId).map((row) => jobDetail(db, row.id));
  return { project, jobs };
}

export function createProject(db, input) {
  if (!CONTENT_ID.test(String(input.id || ''))) throw new Error('内容 ID 格式无效');
  const asset = db.prepare('SELECT id, business_id FROM assets WHERE id = ?').get(input.assetId);
  if (!asset || asset.business_id !== input.businessId) throw new Error('素材与发布工程业务线不一致');
  const accountIds = [...new Set(input.accountIds || [])];
  if (!accountIds.length) throw new Error('至少选择一个账号');
  const plannedAt = normalizePlannedAt(input.plannedAt);
  return withTransaction(db, () => {
    const version = input.assetVersionId == null
      ? db.prepare('SELECT id FROM asset_versions WHERE asset_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(input.assetId)
      : db.prepare('SELECT id FROM asset_versions WHERE id = ? AND asset_id = ?').get(input.assetVersionId, input.assetId);
    if (input.assetVersionId != null && !version) throw new Error('素材版本不存在');
    db.prepare(`
      INSERT INTO projects (id, business_id, asset_id, title, master_copy, video_copy, zh_copy, planned_at, demo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(input.id, input.businessId, input.assetId, input.title || input.id, input.masterCopy || '', input.videoCopy || '', input.zhCopy || '', plannedAt);
    const ids = [];
    for (const accountId of accountIds) {
      validateJobIsolation(db, { projectId: input.id, accountId, assetId: input.assetId });
      const copy = input.copyByPlatform?.[db.prepare('SELECT platform FROM accounts WHERE id = ?').get(accountId).platform] || {};
      const result = db.prepare(`
        INSERT INTO jobs (project_id, account_id, asset_id, asset_version_id, copy_json, scheduled_at, state, demo)
        VALUES (?, ?, ?, ?, ?, ?, 'draft', 0)
      `).run(input.id, accountId, input.assetId, version?.id ?? null, normalizeCopy(copy), plannedAt);
      ids.push(Number(result.lastInsertRowid));
    }
    db.prepare("INSERT INTO logs (business_id, project_id, action, actor, detail) VALUES (?, ?, 'project.create', 'local-user', ?)")
      .run(input.businessId, input.id, JSON.stringify({ accountIds }));
    return { projectId: input.id, jobIds: ids };
  });
}

// A manual new round keeps the old post and its metric samples in the archive.
export function reopenForPreflight(db, jobId, expectedState) {
  return withTransaction(db, () => {
    const job = jobDetail(db, jobId);
    if (job.state !== expectedState || !['approved','filled','submitted','scheduled','published','unknown'].includes(job.state))
      throw new Error('任务状态已变化或正在执行，请刷新后再预检');
    db.prepare("UPDATE posts SET job_id=NULL, external_key=CASE WHEN external_key='job:' || job_id THEN 'archived-post:' || id ELSE external_key END WHERE job_id=?").run(jobId);
    db.prepare("UPDATE approvals SET invalidated_at=CURRENT_TIMESTAMP WHERE job_id=? AND invalidated_at IS NULL").run(jobId);
    db.prepare(`UPDATE jobs SET state='draft', checks_json=NULL, preflight_hash=NULL, approval_hash=NULL,
      approved_at=NULL, approved_by_note=NULL, handoff_dir=NULL, handoff_hash=NULL, external_ref=NULL,
      upload_session_id=NULL, upload_video_id=NULL, upload_offset=NULL, upload_size=NULL, upload_warning=NULL,
      failure_reason=NULL, unknown_review_note=NULL, unknown_reviewed_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(jobId);
    db.prepare("INSERT INTO logs (business_id,project_id,action,actor,detail) VALUES (?,?,'job.reopen','local-user',?)")
      .run(job.business_id,job.project_id,JSON.stringify({jobId, previousState: expectedState}));
    return { state: 'draft' };
  });
}

export function updateJobDraft(db, jobId, input) {
  const before = jobDetail(db, jobId);
  if (!['draft', 'ready', 'failed', 'approved'].includes(before.state) || db.prepare('SELECT 1 FROM posts WHERE job_id = ?').get(jobId)) throw new Error('该任务已有发布记录或正在发布，不能修改草稿');
  const nextAccount = input.accountId ?? before.account_id;
  const nextAsset = input.assetId ?? before.asset_id;
  const nextVersion = input.assetVersionId === undefined ? before.asset_version_id : input.assetVersionId;
  validateJobIsolation(db, { projectId: before.project_id, accountId: nextAccount, assetId: nextAsset });
  if (nextVersion != null && !db.prepare('SELECT 1 FROM asset_versions WHERE id = ? AND asset_id = ?').get(nextVersion, nextAsset)) throw new Error('素材版本不存在');
  const nextCopy = input.copy ?? before.copy;
  // 同一时刻的不同写法（编辑器回显为北京时间后再保存）保留原值，避免无改动保存也作废批准
  const keepSameInstant = (next, previous) => (next && previous && Date.parse(next) === Date.parse(previous) ? previous : next);
  const normalizedPlanned = input.plannedAt === undefined ? undefined : keepSameInstant(normalizePlannedAt(input.plannedAt), before.planned_at);
  const nextScheduled = input.scheduledAt === undefined
    ? (normalizedPlanned === undefined ? before.scheduled_at : keepSameInstant(normalizedPlanned, before.scheduled_at))
    : keepSameInstant(normalizePlannedAt(input.scheduledAt), before.scheduled_at);
  const projectCopyChanged = (input.masterCopy !== undefined && input.masterCopy !== (before.master_copy || ''))
    || (input.videoCopy !== undefined && input.videoCopy !== (before.video_copy || ''))
    || (input.zhCopy !== undefined && input.zhCopy !== (before.zh_copy || ''));
  const changed = before.account_id !== nextAccount
    || before.asset_id !== nextAsset
    || before.asset_version_id !== nextVersion
    || normalizeCopy(before.copy) !== normalizeCopy(nextCopy)
    || String(before.scheduled_at || '') !== String(nextScheduled || '')
    || projectCopyChanged;
  const invalidated = changed && Boolean(before.approval_hash);
  const otherApproved = projectCopyChanged
    ? db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE project_id = ? AND id <> ? AND approval_hash IS NOT NULL AND state IN ('draft','ready','failed','approved') AND NOT EXISTS (SELECT 1 FROM posts WHERE posts.job_id = jobs.id)").get(before.project_id, jobId).count
    : 0;
  const anyInvalidated = invalidated || otherApproved > 0;
  const nextState = changed && ['ready', 'approved'].includes(before.state) ? 'draft' : before.state;
  withTransaction(db, () => {
    db.prepare(`
      UPDATE jobs SET account_id = ?, asset_id = ?, asset_version_id = ?, copy_json = ?, scheduled_at = ?,
        state = ?, checks_json = CASE WHEN ? THEN NULL ELSE checks_json END,
        preflight_hash = CASE WHEN ? THEN NULL ELSE preflight_hash END,
        approval_hash = CASE WHEN ? THEN NULL ELSE approval_hash END,
        approved_at = CASE WHEN ? THEN NULL ELSE approved_at END,
        approved_by_note = CASE WHEN ? THEN NULL ELSE approved_by_note END,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nextAccount, nextAsset, nextVersion, normalizeCopy(nextCopy), nextScheduled, nextState,
      changed ? 1 : 0, changed ? 1 : 0, invalidated ? 1 : 0, invalidated ? 1 : 0, invalidated ? 1 : 0, jobId);
    if (input.masterCopy !== undefined || input.videoCopy !== undefined || input.zhCopy !== undefined || input.title !== undefined || input.plannedAt !== undefined) {
      db.prepare(`UPDATE projects SET title = ?, master_copy = ?, video_copy = ?, zh_copy = ?, planned_at = ? WHERE id = ?`)
        .run(input.title ?? before.project_title, input.masterCopy ?? before.master_copy, input.videoCopy ?? before.video_copy, input.zhCopy ?? before.zh_copy,
          normalizedPlanned === undefined ? before.planned_at : normalizedPlanned, before.project_id);
    }
    if (projectCopyChanged) {
      db.prepare(`UPDATE jobs SET state = 'draft', checks_json = NULL, preflight_hash = NULL, approval_hash = NULL,
        approved_at = NULL, approved_by_note = NULL, updated_at = CURRENT_TIMESTAMP
        WHERE project_id = ? AND id <> ? AND approval_hash IS NOT NULL AND state IN ('draft','ready','failed','approved') AND NOT EXISTS (SELECT 1 FROM posts WHERE posts.job_id = jobs.id)`).run(before.project_id, jobId);
      db.prepare(`UPDATE approvals SET invalidated_at = ?
        WHERE job_id IN (SELECT id FROM jobs WHERE project_id = ? AND state = 'draft' AND NOT EXISTS (SELECT 1 FROM posts WHERE posts.job_id = jobs.id)) AND invalidated_at IS NULL`)
        .run(new Date().toISOString(), before.project_id);
    }
    if (invalidated) {
      db.prepare('UPDATE approvals SET invalidated_at = ? WHERE job_id = ? AND invalidated_at IS NULL').run(new Date().toISOString(), jobId);
    }
    if (anyInvalidated) {
      db.prepare(`INSERT INTO logs (business_id, project_id, action, actor, detail)
        VALUES (?, ?, 'approval.invalidated', 'local-user', ?)`)
        .run(before.business_id, before.project_id, JSON.stringify({ jobId, affectedJobs: 1 + otherApproved, reason: '素材、账号、文案或计划时间已改变' }));
    }
  });
  return { ...jobDetail(db, jobId), approvalInvalidated: anyInvalidated };
}

function check(id, label, status, detail = '') {
  return { id, label, status, detail };
}

function flattenAiChecks(value) {
  if (Array.isArray(value)) return value.flatMap(flattenAiChecks);
  if (value && typeof value === 'object' && typeof value.status !== 'string') return Object.values(value).flatMap(flattenAiChecks);
  return value && typeof value === 'object' ? [value] : [];
}

function addAiCopyChecks(db, job, results) {
  if (job.business_id !== 'ai_media' || job.copy.ai_generated !== true) return;
  const titleCandidates = Array.isArray(job.copy.ai_title_candidates) ? job.copy.ai_title_candidates : [];
  const selectedTitle = Number.isInteger(job.copy.ai_selected_title_index)
    && job.copy.ai_selected_title_index >= 0
    && job.copy.ai_selected_title_index < titleCandidates.length;
  const shortCandidates = Array.isArray(job.copy.ai_short_title_candidates) ? job.copy.ai_short_title_candidates : [];
  const selectedShortTitle = job.platform !== 'channels' || (Number.isInteger(job.copy.ai_selected_short_title_index)
    && job.copy.ai_selected_short_title_index >= 0
    && job.copy.ai_selected_short_title_index < shortCandidates.length);
  results.push(check('ai-title-selected', '已人工选择 AI 标题候选', selectedTitle && selectedShortTitle ? 'pass' : 'fail'));

  const fieldChecks = flattenAiChecks(job.copy.ai_checks);
  const scriptPassed = fieldChecks.length > 0 && fieldChecks.every((item) => item.status === 'pass');
  const manuallyConfirmed = job.copy.ai_check_confirmed === true;
  const failedItems = fieldChecks.filter((item) => item.status !== 'pass');
  results.push(check(
    'ai-liveness-check',
    '活人感检查通过或已人工确认',
    scriptPassed || manuallyConfirmed ? 'pass' : 'warn',
    scriptPassed ? '检查脚本全部通过' : manuallyConfirmed ? '已人工确认' : failedItems.map((item) => item.message).filter(Boolean).join('；') || '检查未运行',
  ));
  if (manuallyConfirmed && !scriptPassed) {
    db.prepare(`INSERT INTO logs (business_id,project_id,action,actor,detail)
      VALUES (?,?,'ai.copy.check.manual-confirmation','local-user',?)`)
      .run(job.business_id, job.project_id, JSON.stringify({ jobId: job.id, platform: job.platform, unresolved_checks: failedItems.length }));
  }
}

function recordPreview(record) {
  return record?.preview && typeof record.preview === 'object' ? record.preview : record || {};
}

function metaDuplicate(records, contentId, sha256) {
  return records.some(({ data }) => {
    const preview = recordPreview(data);
    const statusValues = Object.values(data.platforms || data.results || {}).map((value) => String(value?.status || value?.state || value).toLowerCase());
    const topStatus = String(data.status || data.state || '').toLowerCase();
    const nonPending = statusValues.length
      ? statusValues.some((status) => !['', 'pending', 'skipped'].includes(status))
      : !['', 'pending', 'skipped'].includes(topStatus);
    const digest = preview.sha256 || preview.digest || preview.video_sha256;
    const id = preview.content_id || preview.contentId || preview.id;
    return nonPending && (id === contentId || digest === sha256);
  });
}

function youtubeDuplicate(rows, contentId, sha256) {
  return rows.some((row) => String(row.content_id) === contentId || String(row.digest) === sha256);
}

export async function runPreflight(db, jobId, options = {}) {
  const job = jobDetail(db, jobId);
  if (!['draft', 'ready', 'failed'].includes(job.state) || db.prepare('SELECT 1 FROM posts WHERE job_id = ?').get(jobId)) throw new Error('该任务已有发布记录或状态不允许预检');
  const facebookBrowserJob = job.account_id === 'ai-facebook-main' && job.business_id === 'ai_media'
    && job.platform === 'facebook' && job.driver === 'api' && facebookUploadMethod(job.copy) === 'browser';
  const browserJob = (job.driver === 'browser' && BROWSER_PLATFORMS.has(job.platform)) || facebookBrowserJob;
  const facebookApiJob = job.account_id === 'ai-facebook-main' && job.business_id === 'ai_media'
    && job.platform === 'facebook' && job.driver === 'api' && facebookUploadMethod(job.copy) === 'api';
  const results = [];
  const accountBusiness = db.prepare('SELECT business_id FROM accounts WHERE id = ?').get(job.account_id)?.business_id;
  const assetBusiness = db.prepare('SELECT business_id FROM assets WHERE id = ?').get(job.asset_id)?.business_id;
  results.push(check('business', '业务线一致', accountBusiness === job.business_id && assetBusiness === job.business_id ? 'pass' : 'fail'));
  const blocked = db.prepare('SELECT 1 FROM blocked_hashes WHERE sha256 = ?').get(job.sha256);
  results.push(check('drama-blocklist', '未命中短剧黑名单', job.business_id === 'trade' && blocked ? 'fail' : 'pass'));

  const fileExists = (options.exists || existsSync)(job.asset_path);
  results.push(check('file-exists', '素材文件存在', fileExists ? 'pass' : 'fail', job.asset_path));
  let actual = null;
  let probe = null;
  if (fileExists) {
    actual = await (options.sha256File || sha256File)(job.asset_path);
    results.push(check('sha256', '素材 sha256 与档案一致', actual === job.sha256 ? 'pass' : 'fail'));
    try {
      probe = (options.probeVideo || probeVideo)(job.asset_path);
    } catch (error) {
      results.push(check('ffprobe', 'ffprobe 规格读取成功', 'fail', error.message));
    }
  }

  const spec = probe || job;
  if (META_PLATFORMS.has(job.platform) && !browserJob && !facebookApiJob) {
    results.push(check('duration', '时长 4–60 秒', spec.duration >= 4 && spec.duration <= 60 ? 'pass' : 'fail', `${spec.duration ?? '–'} 秒`));
    results.push(check('ratio', '比例 9:16 且不低于 540×960', spec.width >= 540 && spec.height >= 960 && Math.abs(spec.width / spec.height - 9 / 16) < 0.01 ? 'pass' : 'fail', `${spec.width ?? '–'}×${spec.height ?? '–'}`));
    results.push(check('fps', '帧率 23–60 fps', spec.fps >= 23 && spec.fps <= 60 ? 'pass' : 'fail', String(spec.fps ?? '–')));
    results.push(check('vcodec', '视频编码 H.264/HEVC', ['h264', 'hevc', 'h265'].includes(String(spec.vcodec).toLowerCase()) ? 'pass' : 'fail', String(spec.vcodec ?? '–')));
    results.push(check('acodec', '音频编码 AAC', String(spec.acodec).toLowerCase() === 'aac' ? 'pass' : 'fail', String(spec.acodec ?? '–')));
    results.push(check('size', '文件不超过 1 GB', spec.size <= 1_000_000_000 ? 'pass' : 'fail', String(spec.size ?? '–')));
    const caption = String(job.copy.caption || '');
    results.push(check('caption', 'Meta 共用文案 1–2200 字符', caption.length >= 1 && caption.length <= 2200 ? 'pass' : 'fail', `${caption.length}/2200`));
  }
  if (facebookApiJob) {
    const body = String(job.copy.body || '');
    results.push(check('api-driver', '账号使用 api 驱动', 'pass'));
    results.push(check('identity-bound', 'Facebook 主页身份已绑定', job.remote_id ? 'pass' : 'fail'));
    results.push(check('credential-health', '令牌体检状态 configured', job.account_status === 'configured' ? 'pass' : 'fail', job.account_status));
    results.push(check('facebook-body', 'Facebook 正文 1–63206 字符', body.length >= 1 && body.length <= 63206 ? 'pass' : 'fail', `${body.length}/63206`));
    results.push(check('facebook-size', '视频不超过 10 GB', spec.size <= 10_000_000_000 ? 'pass' : 'fail', String(spec.size ?? '–')));
    results.push(check('facebook-duration', '视频时长不超过 240 分钟', spec.duration <= 14_400 ? 'pass' : 'fail', `${spec.duration ?? '–'} 秒`));
  }
  if (job.platform === 'youtube' && !browserJob) {
    const title = String(job.copy.title || '');
    const description = String(job.copy.description || '');
    results.push(check('youtube-title', 'YouTube 标题 1–100 字符', title.length >= 1 && title.length <= 100 ? 'pass' : 'fail', `${title.length}/100`));
    results.push(check('youtube-description', 'YouTube 说明不超过 5000 字符', description.length <= 5000 ? 'pass' : 'fail', `${description.length}/5000`));
    results.push(check('made-for-kids', '是否面向儿童（默认否，可改）', typeof job.copy.made_for_kids === 'boolean' ? 'pass' : 'fail', job.copy.made_for_kids === true ? '是' : job.copy.made_for_kids === false ? '否' : '未设置'));
    results.push(check('privacy', '可见性固定为私密', job.copy.privacy_status === 'private' ? 'pass' : 'fail'));
    const verticalOrSquare = spec.width <= spec.height;
    results.push(check('youtube-duration', '竖屏或方形视频不超过 180 秒', !verticalOrSquare || spec.duration <= 180 ? 'pass' : 'fail', `${spec.duration ?? '–'} 秒`));
  }
  if (browserJob) {
    const browserHealth = facebookBrowserJob ? facebookBrowserHealth(db, job.account_id) : null;
    results.push(check('browser-driver', facebookBrowserJob ? 'Facebook 任务选择浏览器上传' : '账号使用 browser 驱动',
      facebookBrowserJob || job.driver === 'browser' ? 'pass' : 'fail'));
    results.push(check('browser-login', '账号体检已登录',
      (facebookBrowserJob ? browserHealth.status : job.account_status) === 'configured' ? 'pass' : 'fail',
      facebookBrowserJob ? browserHealth.status : job.account_status));
    results.push(check('identity-bound', '账号身份已绑定', job.remote_id ? 'pass' : 'fail'));
    if (facebookBrowserJob) {
      results.push(check('browser-identity', '浏览器主页 ID 与 API 绑定一致',
        browserHealth.identity?.id && String(browserHealth.identity.id) === String(job.remote_id) ? 'pass' : 'fail',
        browserHealth.identity?.id || '未读取'));
      results.push(check('facebook-body', 'Facebook 正文 1–63206 字符',
        String(job.copy.body || '').length >= 1 && String(job.copy.body || '').length <= 63206 ? 'pass' : 'fail',
        `${String(job.copy.body || '').length}/63206`));
    }
    results.push(check('faststart', '视频 faststart 必须为真', spec.faststart === 1 || spec.faststart === true ? 'pass' : 'fail'));
    let covers = {};
    try { covers = JSON.parse(job.cover_set || '{}') || {}; } catch { /* 由下面的比例检查报错 */ }
    // 任务可按三件套「封面」行指定要传哪些比例（copy.cover_ratios），否则用平台默认
    const requestedCovers = Array.isArray(job.copy.cover_ratios) ? job.copy.cover_ratios : (REQUIRED_COVERS[job.platform] || []);
    const requiredCovers = job.platform === 'bilibili' ? [bilibiliCoverRatio(covers, requestedCovers)] : requestedCovers;
    for (const ratio of requiredCovers) {
      const found = covers[ratio] || covers[ratio.replace('x', ':')];
      results.push(check(`cover-${ratio}`, `封面比例 ${ratio.replace('x', ':')}`, found ? 'pass' : 'fail'));
    }
    if (VENDOR_BROWSER_PLATFORMS.has(job.platform)) {
      const platformCopy = { ...browserPlatformCopy(job.platform, job.copy), covers: requiredCovers };
      if (job.platform === 'bilibili') {
        results.push(check('bilibili-partition', '分区需人工确认', 'warn', job.copy.category_hint || '请在投稿页选择分区'));
      }
      if (job.platform === 'youtube') {
        results.push(check('made-for-kids', '是否面向儿童（默认否，可改）', 'pass', job.copy.madeForKids === true ? '是' : '否（默认）'));
        results.push(check('youtube-visibility', 'YouTube 可见性有效', ['private', 'unlisted', 'public'].includes(job.copy.visibility || 'private') ? 'pass' : 'fail'));
      }
      if (job.platform === 'x') {
        const weight = xWeight(job.copy.text || '');
        results.push(check('x-weight', 'X 加权字数不超过 280', weight <= 280 ? 'pass' : 'fail', `${weight}/280`));
      }
      const bundle = {
        version: 1,
        video: 'video.mp4',
        durationSec: Number(spec.duration || 0),
        covers: Object.fromEntries(Object.keys(covers).map((key) => [key.replace(':', 'x'), `cover-${key}.jpg`])),
        platforms: { [job.platform]: platformCopy },
      };
      const validation = validateVendorBundle(bundle, null);
      for (const [index, message] of validation.errors.entries()) results.push(check(`vendor-field-${index}`, `${PLATFORMS[job.platform].name}字段规则`, 'fail', message));
      if (!validation.errors.length) results.push(check('vendor-fields', `${PLATFORMS[job.platform].name}字段规则`, 'pass'));
      for (const [index, message] of validation.warnings.entries()) results.push(check(`vendor-warning-${index}`, `${PLATFORMS[job.platform].name}字段提醒`, 'warn', message));
    } else {
      const validation = validatePlatformCopy(job.platform, job.copy, options.platformRuleOptions || {});
      for (const [index, message] of validation.errors.entries()) results.push(check(`platform-field-${index}`, `${validation.name}字段规则`, 'fail', message));
      if (!validation.errors.length) results.push(check('platform-fields', `${validation.name}字段规则`, 'pass'));
    }
  }
  results.push(check('content-id', '内容 ID 格式正确', CONTENT_ID.test(job.project_id) ? 'pass' : 'fail', job.project_id));
  const duplicate = db.prepare("SELECT id FROM jobs WHERE asset_id = ? AND account_id = ? AND state <> 'failed' AND id <> ?").get(job.asset_id, job.account_id, jobId);
  results.push(check('job-duplicate', '同素材×账号无重复任务', duplicate ? 'fail' : 'pass'));

  try {
    if (!browserJob && !facebookApiJob && META_PLATFORMS.has(job.platform)) {
      const source = options.metaRecords || readTradeMetaRecords(options.metaRecordsDirectory);
      results.push(check('publisher-duplicate', 'Meta 发布器本地记录无重复', metaDuplicate(source.records || [], job.project_id, job.sha256) ? 'fail' : 'pass'));
    } else if (!browserJob && job.platform === 'youtube') {
      const source = options.youtubeRows || readYoutubeRows(options.youtubeDatabasePath);
      results.push(check('publisher-duplicate', 'YouTube 发布器本地记录无重复', youtubeDuplicate(source.rows || [], job.project_id, job.sha256) ? 'fail' : 'pass'));
    }
  } catch (error) {
    results.push(check('publisher-duplicate', '发布器本地记录查重', 'warn', error.message));
  }
  // 预检不再要求额外的人工勾选（已人工审核、英文审核、中英对照、已知晓警告等）；
  // 发布包以定稿状态把关，预检警告仅作提示，不再阻断批准。
  addAiCopyChecks(db, job, results);
  if (fileExists && actual === job.sha256 && results[0].status === 'pass') {
    const before = approvalHashForJob(db, jobId);
    try {
      const result = await checkLocalVideo(job);
      if (result) {
        if (before !== approvalHashForJob(db, jobId) || jobDetail(db, jobId).copy_json !== job.copy_json)
          throw new Error('预检期间文案或素材有变更，请重新检查');
        results.push(result);
      }
    } catch (e) { results.push(check('xhs-check', '专项预检未完成', 'fail', e.message)); }
  }
  for (const [index, condition] of (Array.isArray(job.copy.conditions) ? job.copy.conditions : []).entries()) {
    results.push(check(
      `condition-${index}`,
      `条件句：${condition.text || '未标注'}（${condition.rule || '需人工确认'}）`,
      'warn',
    ));
  }
  if (!browserJob && !facebookApiJob && !spec.faststart) results.push(check('faststart', '视频 faststart', 'warn', '当前文件未确认 faststart'));

  const failed = results.some((item) => item.status === 'fail');
  const warning = results.some((item) => item.status === 'warn');
  const warningsAcknowledged = job.copy.warnings_acknowledged === true;
  const ready = !failed;
  const preflightHash = approvalHashForJob(db, jobId);
  db.prepare('UPDATE jobs SET checks_json = ?, preflight_hash = ?, state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(JSON.stringify(results), preflightHash, ready ? 'ready' : 'draft', jobId);
  db.prepare(`INSERT INTO logs (business_id, project_id, action, detail) VALUES (?, ?, 'job.preflight', ?)`)
    .run(job.business_id, job.project_id, JSON.stringify({ jobId, ready, failed, warning, warningsAcknowledged }));
  return { jobId, ready, canApprove: ready, checks: results };
}

export function approveJob(db, jobId, { note = '' } = {}) {
  const job = jobDetail(db, jobId);
  if (db.prepare('SELECT 1 FROM posts WHERE job_id = ?').get(jobId)) throw new Error('该任务已有发布记录，不能再次批准');
  if (job.state !== 'ready') throw new Error('只有预检全过的任务可以批准');
  if (!job.checks.length) throw new Error('缺少有效预检结果，请重新预检');
  const hash = approvalHashForJob(db, jobId);
  if (!job.preflight_hash) throw new Error('缺少本版本的预检记录（升级前的预检不再有效），请重新预检');
  if (job.preflight_hash !== hash) throw new Error('预检后任务内容已改变，请重新预检');
  const failed = job.checks.some((item) => item.status === 'fail');
  const warnings = job.checks.some((item) => item.status === 'warn');
  if (failed) throw new Error('预检尚未满足批准条件');
  const approvedAt = new Date().toISOString();
  withTransaction(db, () => {
    db.prepare(`UPDATE jobs SET state = 'approved', approval_hash = ?, approved_at = ?, approved_by_note = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(hash, approvedAt, note, jobId);
    db.prepare('INSERT INTO approvals (job_id, actor, approval_hash, approved_at, demo) VALUES (?, ?, ?, ?, 0)')
      .run(jobId, note || 'local-user', hash, approvedAt);
    db.prepare(`INSERT INTO logs (business_id, project_id, action, actor, detail) VALUES (?, ?, 'job.approved', 'local-user', ?)`)
      .run(job.business_id, job.project_id, JSON.stringify({ jobId, approvalHash: hash }));
  });
  return jobDetail(db, jobId);
}

export function listQueue(db, businessId = 'all') {
  const params = [];
  let where = 'j.demo = 0';
  if (businessId && businessId !== 'all') { where += ' AND pr.business_id = ?'; params.push(businessId); }
  return db.prepare(`
    SELECT j.id, j.project_id, pr.title, pr.business_id, j.account_id, ac.platform, ac.handle,
      ac.remote_id, ac.driver, COALESCE(j.scheduled_at, pr.planned_at) AS planned_at,
      j.state, j.checks_json, j.copy_json, j.approval_hash, j.approved_at, j.handoff_dir, j.external_ref,
      j.unknown_review_note, j.failure_reason, j.upload_session_id, j.upload_video_id,
      j.upload_offset, j.upload_size, j.upload_warning, ast.path AS asset_path, ast.sha256,
      av.cover_set
    FROM jobs j JOIN projects pr ON pr.id = j.project_id JOIN accounts ac ON ac.id = j.account_id
    JOIN assets ast ON ast.id = j.asset_id
    LEFT JOIN asset_versions av ON av.id = j.asset_version_id
    WHERE ${where} ORDER BY COALESCE(j.scheduled_at, pr.planned_at), j.id
  `).all(...params).map((row) => {
    const checks = JSON.parse(row.checks_json || '[]');
    const copy = JSON.parse(row.copy_json || '{}');
    const copyHash = createHash('sha256').update(normalizeCopy(copy)).digest('hex');
    let covers = {};
    try { covers = JSON.parse(row.cover_set || '{}') || {}; } catch { /* 无封面预览 */ }
    const coverItem = covers['16x9'] || covers['16:9'];
    const coverValue = typeof coverItem === 'string' ? coverItem : coverItem?.path;
    return {
      ...row, copy: undefined, copy_json: undefined, cover_set: undefined, copyHash,
      uploadMethod: row.account_id === 'ai-facebook-main' && row.platform === 'facebook' ? facebookUploadMethod(copy) : null,
      bodyPreview: String(copy.body || '').slice(0, 200),
      cover16x9: Array.isArray(copy.cover_ratios) && copy.cover_ratios.includes('16x9') && coverValue ? basename(coverValue) : null,
      pinnedComment: copy.pinned_comment || null,
      checks, checksPassed: checks.filter((item) => item.status === 'pass').length, checksTotal: checks.length,
    };
  });
}

export function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function writeSecure(path, content, mode = 0o600) {
  writeFileSync(path, content, { encoding: 'utf8', mode });
  chmodSync(path, mode);
}

export function generateHandoff(db, jobId, options = {}) {
  const job = assertApprovalCurrent(db, jobId);
  const currentHash = job.approval_hash;
  if (job.handoff_hash || job.handoff_dir) throw new Error('同一批准版本只能生成一次发布包');
  // Meta 发布器一份预览只能 publish 一次：IG 与 FB 必须在同一个发布包里一起发出，否则先发的会把另一个标为 skipped，后者永远无法再发。
  let metaSibling = null;
  if (META_PLATFORMS.has(job.platform)) {
    const other = job.platform === 'facebook' ? 'instagram' : 'facebook';
    const row = db.prepare(`
      SELECT j.id FROM jobs j JOIN accounts ac ON ac.id = j.account_id
      WHERE j.project_id = ? AND j.asset_id = ? AND ac.platform = ? AND j.id <> ? AND j.state NOT IN ('failed')
      ORDER BY j.id LIMIT 1
    `).get(job.project_id, job.asset_id, other, jobId);
    if (row) {
      metaSibling = jobDetail(db, row.id);
      if (metaSibling.handoff_dir || metaSibling.handoff_hash) throw new Error('同项目的另一个 Meta 平台已生成发布包，Meta 发布器不能再单独补发');
      if (metaSibling.state !== 'approved') {
        throw new Error(`请先批准同项目的 ${other === 'facebook' ? 'Facebook' : 'Instagram'} 任务：Meta 发布器只能一次同时发出两个平台（或把该任务标为失败后单独发）`);
      }
      assertApprovalCurrent(db, metaSibling.id);
      if (String(metaSibling.copy.caption || '') !== String(job.copy.caption || '')) throw new Error('Instagram 与 Facebook 文案必须一致（Meta 发布器只接受一份文案）');
    }
  }
  const root = resolve(options.handoffRoot || DEFAULT_HANDOFF_ROOT);
  const directory = resolve(root, String(jobId));
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(directory, { recursive: false, mode: 0o700 });
  chmodSync(directory, 0o700);
  let commandText;
  if (META_PLATFORMS.has(job.platform)) {
    const captionPath = resolve(directory, 'caption.txt');
    writeSecure(captionPath, String(job.copy.caption || ''));
    const only = metaSibling ? '' : (job.platform === 'facebook' ? ' --only facebook' : ' --only instagram');
    const preview = `cd ${shellQuote(options.metaWorkdir || META_WORKDIR)} && uv run python ${shellQuote(options.metaPublisher || META_PUBLISHER)} preview ${shellQuote(job.asset_path)} --caption ${shellQuote(captionPath)} --content-id ${shellQuote(job.project_id)}`;
    const publish = `uv run python ${shellQuote(options.metaPublisher || META_PUBLISHER)} publish '<填入64位审核码>' --reviewed${only}`;
    const sync = `uv run python ${shellQuote(options.metaPublisher || META_PUBLISHER)} sync '<填入64位审核码>'`;
    commandText = `#!/bin/sh\nset -eu\n\n${preview}\n\n# 先运行 preview，核对输出的审核码与哈希后，把审核码填入下一行再运行\n# ${publish}\n\n# 发布器完成后运行同步命令，再回到工作台点击“同步结果”\n# ${sync}\n`;
  } else if (job.platform === 'youtube') {
    const metadataPath = resolve(directory, 'metadata.json');
    const metadata = {
      content_id: job.project_id,
      content_type: 'trade',
      channel_id: job.remote_id,
      title: job.copy.title,
      description: job.copy.description || '',
      privacy_status: 'private',
      english_reviewed: true,
      human_approved: true,
      made_for_kids: job.copy.made_for_kids,
    };
    writeSecure(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
    commandText = `#!/bin/sh\nset -eu\n\npython3 ${shellQuote(options.youtubeUploader || YOUTUBE_UPLOADER)} ${shellQuote(job.asset_path)} ${shellQuote(metadataPath)}\n`;
  } else {
    throw new Error('该平台本期未接入发布包');
  }
  const commandPath = resolve(directory, 'commands.sh');
  writeSecure(commandPath, commandText, 0o600);
  const readme = [
    `发布任务：${job.id}`,
    `内容 ID：${job.project_id}`,
    `账号：${job.handle}（${job.remote_id}）`,
    `平台：${job.platform}`,
    `素材：${basename(job.asset_path)}`,
    `素材 sha256：${job.sha256}`,
    `批准哈希：${job.approval_hash}`,
    `批准时间：${job.approved_at}`,
    '',
    '终端会要求输入 PUBLISH/UPLOAD，输入前再核对一遍。',
    'commands.sh 仅供人工复制或在终端中明确运行，工作台不会执行它。',
  ].join('\n');
  writeSecure(resolve(directory, 'README.txt'), `${readme}\n`);
  db.prepare('UPDATE jobs SET handoff_dir = ?, handoff_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(directory, currentHash, jobId);
  if (metaSibling) {
    db.prepare('UPDATE jobs SET handoff_dir = ?, handoff_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(directory, metaSibling.approval_hash, metaSibling.id);
  }
  db.prepare(`INSERT INTO logs (business_id, project_id, action, detail) VALUES (?, ?, 'handoff.generated', ?)`)
    .run(job.business_id, job.project_id, JSON.stringify({ jobId, directory, approvalHash: currentHash }));
  return { jobId, siblingJobId: metaSibling?.id ?? null, directory, commands: commandText };
}

export function revealHandoff(db, jobId, opener = spawnSync) {
  const job = jobDetail(db, jobId);
  if (!job.handoff_dir || !existsSync(job.handoff_dir)) throw new Error('发布包目录不存在');
  const result = opener('/usr/bin/open', ['-R', job.handoff_dir], { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('无法在 Finder 中显示发布包');
  return { revealed: true };
}

export function setExternalRef(db, jobId, externalRef) {
  const job = jobDetail(db, jobId);
  if (META_PLATFORMS.has(job.platform) && !/^[a-f0-9]{64}$/i.test(String(externalRef || ''))) throw new Error('Meta 审核码必须是 64 位十六进制');
  db.prepare('UPDATE jobs SET external_ref = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(String(externalRef), jobId);
  // 合并的 Meta 发布包（IG+FB）共用一个审核码
  if (job.handoff_dir && META_PLATFORMS.has(job.platform)) {
    db.prepare("UPDATE jobs SET external_ref = ?, updated_at = CURRENT_TIMESTAMP WHERE handoff_dir = ? AND id <> ?").run(String(externalRef), job.handoff_dir, jobId);
  }
  return jobDetail(db, jobId);
}

function metaPlatformRecords(record) {
  const source = record.platforms || record.results || record.publish_results || {};
  if (Array.isArray(source)) return source;
  const entries = Object.entries(source);
  if (entries.length) return entries.map(([platform, value]) => ({ platform, ...(value && typeof value === 'object' ? value : { status: value }) }));
  return ['facebook', 'instagram'].filter((platform) => record[platform]).map((platform) => ({ platform, ...record[platform] }));
}

function stateFromExternal(record) {
  if (record.error) return 'unknown';
  const value = String(record.status || record.state || '').toLowerCase();
  if (value === 'processing' || value === 'submitted' || value === 'uploaded' || value === 'complete' || value === 'completed') return 'submitted';
  if (value === 'published') return 'published';
  if (value === 'failed') return 'failed';
  return 'unknown';
}

function upsertPost(db, job, external, state) {
  const remoteId = external.remote_id || external.media_id || external.video_id || external.remote?.id || external.id || null;
  const permalink = external.permalink || external.remote?.permalink || null;
  const publishedAt = external.timestamp || external.published_at || external.remote?.timestamp || null;
  const titleSnapshot = platformPostTitle(job.platform, job.copy, job.project_title);
  const existing = db.prepare('SELECT id FROM posts WHERE job_id = ?').get(job.id);
  if (existing) {
    db.prepare('UPDATE posts SET remote_id = ?, permalink = ?, published_at = ?, state = ?, title_snapshot = ? WHERE id = ?')
      .run(remoteId, permalink, publishedAt, state, titleSnapshot, existing.id);
    return existing.id;
  }
  return Number(db.prepare(`
    INSERT INTO posts (job_id, project_id, account_id, platform, remote_id, permalink, published_at, state, title_snapshot, external_key, demo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `).run(job.id, job.project_id, job.account_id, job.platform, remoteId, permalink, publishedAt, state,
    titleSnapshot, `job:${job.id}`).lastInsertRowid);
}

export function syncJobResult(db, jobId, options = {}) {
  const job = jobDetail(db, jobId);
  if (!['approved', 'submitted', 'published', 'failed', 'unknown'].includes(job.state)) throw new Error('当前状态不能同步结果');
  let candidates = [];
  let selected;
  if (META_PLATFORMS.has(job.platform)) {
    const source = options.metaRecords || readTradeMetaRecords(options.metaRecordsDirectory);
    candidates = (source.records || []).filter(({ filename, data }) => {
      if (job.external_ref) return basename(filename, '.json') === job.external_ref;
      const preview = recordPreview(data);
      return (preview.content_id || preview.contentId || preview.id) === job.project_id
        && (preview.sha256 || preview.digest || preview.video_sha256) === job.sha256;
    });
    if (options.selection) candidates = candidates.filter(({ filename }) => basename(filename, '.json') === options.selection);
    if (candidates.length > 1) return { needsSelection: true, candidates: candidates.map(({ filename }) => basename(filename, '.json')) };
    if (!candidates.length) throw new Error('未找到匹配的 Meta 发布器记录');
    const data = candidates[0].data;
    selected = metaPlatformRecords(data).find((item) => String(item.platform).toLowerCase() === job.platform) || { status: data.status, error: data.error };
    if (!job.external_ref) db.prepare('UPDATE jobs SET external_ref = ? WHERE id = ?').run(basename(candidates[0].filename, '.json'), jobId);
  } else if (job.platform === 'youtube') {
    const source = options.youtubeRows || readYoutubeRows(options.youtubeDatabasePath);
    candidates = (source.rows || []).filter((row) => String(row.content_id) === job.project_id || String(row.digest) === job.sha256);
    if (options.selection) candidates = candidates.filter((row) => String(row.video_id || row.content_id) === options.selection);
    if (candidates.length > 1) return { needsSelection: true, candidates: candidates.map((row) => String(row.video_id || row.content_id)) };
    if (!candidates.length) throw new Error('未找到匹配的 YouTube 上传记录');
    selected = candidates[0];
    if (!job.external_ref) db.prepare('UPDATE jobs SET external_ref = ? WHERE id = ?').run(String(selected.content_id), jobId);
  } else {
    throw new Error('该平台本期未接入同步');
  }
  const state = stateFromExternal(selected);
  withTransaction(db, () => {
    db.prepare('UPDATE jobs SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(state, jobId);
    upsertPost(db, job, selected, state);
    db.prepare(`INSERT INTO logs (business_id, project_id, action, detail) VALUES (?, ?, 'job.sync', ?)`)
      .run(job.business_id, job.project_id, JSON.stringify({ jobId, state, externalRef: job.external_ref }));
  });
  if (state === 'published' && job.business_id === 'ai_media') void recordLocalVideo(db,jobId);
  return { jobId, state, externalRef: jobDetail(db, jobId).external_ref };
}

export function markUnknownReviewed(db, jobId, note) {
  const job = jobDetail(db, jobId);
  if (job.state !== 'unknown') throw new Error('只有结果待核实任务可以标记人工核查');
  if (!String(note || '').trim()) throw new Error('请填写人工核查说明');
  const reviewedAt = new Date().toISOString();
  db.prepare('UPDATE jobs SET unknown_review_note = ?, unknown_reviewed_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(String(note).trim(), reviewedAt, jobId);
  db.prepare(`INSERT INTO logs (business_id, project_id, action, actor, detail) VALUES (?, ?, 'job.unknown-reviewed', 'local-user', ?)`)
    .run(job.business_id, job.project_id, JSON.stringify({ jobId, note: String(note).trim() }));
  return { jobId, state: 'unknown', reviewedAt, note: String(note).trim() };
}
