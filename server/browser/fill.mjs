import { recordLocalVideo } from '../xhs-local.mjs';
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { sha256File } from '../assets.mjs';
import { assertApprovalCurrent, bilibiliCoverRatio, normalizePlannedAt } from '../publishing.mjs';
import { openAccountSession, PLATFORM_TIMEZONE } from './chrome.mjs';
import { loadAdapter, loadBjTime } from './adapters.mjs';
import { assertBoundIdentity, identityUrl, LOGIN_URLS, readIdentity, stageIdentity } from './identity.mjs';
import { fillBilibiliOptions } from './adapters/bilibili-options.mjs';
import { fillBilibiliCover, fillBilibiliTags } from './adapters/bilibili-fields.mjs';
import { acquireAccountLock, releaseAccountLock, resetAccountLocksForTests } from './account-lock.mjs';
import { assertBusinessId } from '../businesses.mjs';
import { facebookBrowserHealth, facebookBrowserAccountAction } from './facebook-account.mjs';
import { platformPostTitle } from '../post-titles.mjs';

const filledTabs = new Map();

function writeLog(db, job, action, detail, actor = 'system') {
  db.prepare(`INSERT INTO logs (business_id, project_id, asset_id, action, actor, detail)
    VALUES (?, ?, ?, ?, ?, ?)`).run(job.business_id, job.project_id, job.asset_id, action, actor,
    typeof detail === 'string' ? detail : JSON.stringify(detail));
}

function detail(db, jobId) {
  const row = db.prepare(`SELECT j.*, p.business_id, p.title AS project_title, p.planned_at,
      a.path AS asset_path, a.sha256, a.faststart, a.width, a.height,
      ac.platform, ac.handle, ac.remote_id, ac.identity_candidate, ac.identity_candidate_name,
      ac.driver, ac.chrome_profile, ac.cdp_port,
      av.cover_set
    FROM jobs j JOIN projects p ON p.id = j.project_id JOIN assets a ON a.id = j.asset_id
    JOIN accounts ac ON ac.id = j.account_id LEFT JOIN asset_versions av ON av.id = j.asset_version_id
    WHERE j.id = ?`).get(jobId);
  if (!row) throw new Error('发布任务不存在');
  return { ...row, copy: JSON.parse(row.copy_json || row.copy_snapshot || '{}') };
}

function coverMap(job) {
  try {
    const value = JSON.parse(job.cover_set || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}

export function resolveCover(job, ratio) {
  const covers = coverMap(job);
  // 任务指定了 cover_ratios（来自三件套「封面」行）时，只给适配器这些比例；例如抖音「用视频第一帧」就不传封面
  const requested = job.copy?.cover_ratios;
  const allowed = job.platform === 'bilibili' ? [bilibiliCoverRatio(covers, requested)] : requested;
  if (Array.isArray(allowed) && !allowed.some(value => value.replace(':', 'x') === ratio.replace(':', 'x'))) return null;
  const item = covers[ratio] ?? covers[ratio.replace('x', ':')] ?? covers[ratio.replace(':', 'x')];
  const path = typeof item === 'string' ? item : item?.path;
  if (!path) return null;
  return isAbsolute(path) ? path : resolve(job.asset_path, '..', path);
}

function adapterCopy(platform, copy) {
  if (platform !== 'instagram') return copy;
  const hashtags = (copy.hashtags || []).map((item) => `#${String(item).replace(/^#/, '')}`);
  return { ...copy, caption: [copy.caption, hashtags.join(' ')].filter(Boolean).join('\n\n') };
}

async function waitExpression(session, tabId, expression, options = {}) {
  const timeoutMs = options.timeoutMs ?? 20000;
  const intervalMs = options.intervalMs ?? 500;
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try { if (await session.evaluate(tabId, expression)) return true; } catch { /* 页面仍在加载 */ }
    await (options.sleep || ((ms) => new Promise((done) => setTimeout(done, ms))))(intervalMs);
  }
  return false;
}

// 小红书创作页实测：原创声明是独立的 custom-switch-card，先定位文案再检查复选框。
export async function enableXhsOriginal(session, tabId, options = {}) {
  const selector = `(()=>{const cards=[...document.querySelectorAll('.custom-switch-card')].filter(c=>[...c.querySelectorAll('.custom-switch-text-content span')].some(s=>s.textContent.trim()==='原创声明')&&c.getBoundingClientRect().width>0);if(cards.length!==1)return null;return cards[0]})()`;
  const state = await session.evaluate(tabId, `(()=>{const c=${selector};const input=c?.querySelector('input[type="checkbox"]');return input?{checked:input.checked}:null})()`);
  if (!state) throw new Error('找不到唯一可见的小红书原创声明开关，请人工检查');
  if (!state.checked) {
    const point = await session.evaluate(tabId, `(()=>{const c=${selector};const s=c?.querySelector('.custom-switch-switch .d-switch');if(!s)return null;s.scrollIntoView({block:'center'});const r=s.getBoundingClientRect();return r.width&&r.height?{x:r.x+r.width/2,y:r.y+r.height/2}:null})()`);
    if (!point) throw new Error('小红书原创声明开关不可操作，请人工检查');
    await session.focus(tabId);
    for (const type of ['mousePressed', 'mouseReleased']) await session.client.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    const checked = await waitExpression(session, tabId, `(()=>{const c=${selector};return !!c?.querySelector('input[type="checkbox"]')?.checked})()`, { ...options, timeoutMs: options.originalTimeoutMs ?? 3000 });
    if (!checked) throw new Error('小红书原创声明未生效或需要额外确认，请人工检查');
  }
}

const accountChecks = new Map();

export function healthCheckAccount(db, accountId, options = {}) {
  const key = `${accountId}:${options.login ? 'login' : 'check'}`;
  if (accountChecks.has(key)) return accountChecks.get(key);
  const operation = runHealthCheckAccount(db, accountId, options);
  accountChecks.set(key, operation);
  operation.finally(() => { if (accountChecks.get(key) === operation) accountChecks.delete(key); }).catch(() => {});
  return operation;
}

async function runHealthCheckAccount(db, accountId, options = {}) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account || account.driver !== 'browser') throw new Error('浏览器账号不存在');
  acquireAccountLock(db, accountId);
  let session = null;
  const openedTabs = [];
  try {
    const adapter = await (options.loadAdapter || loadAdapter)(account.platform);
    session = await (options.sessionFactory || openAccountSession)(account, options.chromeOptions);
    // 体检可用专门的登录判断页（如公众号后台首页），没有则用上传页。
    const tabId = await session.open(options.login ? LOGIN_URLS[account.platform] : (adapter.healthUrl || adapter.upload || adapter.url), Boolean(options.login));
    openedTabs.push(tabId);
    if (options.login) return { accountId, tabId, status: 'login_opened' };
    const ready = await waitExpression(session, tabId, adapter.healthReady || adapter.ready, options);
    let identity = null;
    if (ready) {
      const identityTab = await session.open(identityUrl(account.platform), false);
      openedTabs.push(identityTab);
      identity = await (options.readIdentity || readIdentity)(session, account.platform, identityTab);
    }
    if (account.platform === 'csdn' && !identity?.id) {
      const homeTab = await session.open(LOGIN_URLS.csdn, false);
      openedTabs.push(homeTab);
      identity = await (options.readIdentity || readIdentity)(session, 'csdn', homeTab);
      if (identity?.id) return { accountId, tabId, ready, ...stageIdentity(db, accountId, identity) };
      const page = await session.evaluate(homeTab, `(()=>({url:location.href,login:!!document.querySelector('a[href*="passport.csdn.net"],button[data-title*="登录"]')}))()`).catch(() => null);
      const loginRequired = /passport\.csdn\.net|\/login(?:[/?#]|$)/i.test(String(page?.url || '')) || page?.login === true;
      if (!loginRequired) return { accountId, tabId, ready, status: 'identity_unrecognized', identity: null, message: '编辑器和首页均未提供可核对的 CSDN 用户名，账号绑定尚未完成' };
    }
    const result = stageIdentity(db, accountId, identity);
    return { accountId, tabId, ready, ...result };
  } finally {
    try {
      if (!options.login) for (const tabId of openedTabs.reverse()) await session?.closeTab?.(tabId).catch(() => {});
      session?.close?.();
    } finally { releaseAccountLock(accountId); }
  }
}

function acquireAccount(db, job) {
  acquireAccountLock(db, job.account_id);
}

function releaseAccount(accountId) {
  releaseAccountLock(accountId);
}

function isFacebookBrowserJob(job) {
  return job.account_id === 'ai-facebook-main' && job.business_id === 'ai_media'
    && job.platform === 'facebook' && job.driver === 'api' && job.copy?.upload_method === 'browser';
}

export async function fillApprovedJob(db, jobId, options = {}) {
  const job = detail(db, jobId);
  if (job.driver !== 'browser' && !isFacebookBrowserJob(job)) throw new Error('只有浏览器任务可以填写');
  if (job.state === 'filled') throw new Error('已经 filled 的任务不允许再次填写');
  if (job.state !== 'approved') throw new Error('只处理 approved 状态的任务');
  assertApprovalCurrent(db, jobId);
  acquireAccount(db, job);
  let started = false;
  let session = null;
  let identityTab = null;
  let managerTab = null;
  try {
    const actualHash = await (options.sha256File || sha256File)(job.asset_path);
    if (actualHash !== job.sha256) throw new Error('素材哈希变了');
    const adapter = await (options.loadAdapter || loadAdapter)(job.platform);
    session = await (options.sessionFactory || openAccountSession)(job, options.chromeOptions);

    // 2026-11-26 视频号实测：后台页是微前端，网速慢时 15 秒内渲染不出身份 → 「无法确认」。放到前台并最多等 45 秒。
    identityTab = await session.open(identityUrl(job.platform), true);
    const identity = await (options.readIdentity || readIdentity)(session, job.platform, identityTab, { timeoutMs: options.identityTimeoutMs ?? 45_000 });
    if (!identity?.id) {
      // 2026-11-26 视频号实测：登录过期时身份页会跳到 login.html，此时应明确提示重新扫码，而不是「无法确认」
      let tabUrl = '';
      try { tabUrl = String(await session.evaluate(identityTab, 'location.href') || ''); } catch { tabUrl = ''; }
      if (/login|passport|signin|accounts\.google/i.test(tabUrl)) {
        db.prepare("UPDATE accounts SET status = 'needs_login', login_required = 1, checked_at = ? WHERE id = ?").run(new Date().toISOString(), job.account_id);
        throw new Error('账号登录已失效，请到账号页点「去登录」重新扫码后再开始填写');
      }
      throw new Error('无法确认账号身份（页面未显示账号信息，可能网络较慢），请稍后重试或先体检');
    }
    assertBoundIdentity(job, identity);

    const listWorks = adapter.listWorks || adapter.links;
    if (listWorks?.url) {
      managerTab = await session.open(listWorks.url, false);
      await waitExpression(session, managerTab, listWorks.ready, options);
      const duplicate = await session.run(() => listWorks.collect(managerTab, adapterCopy(job.platform, job.copy), { schedule: job.scheduled_at || job.planned_at || null }));
      if (duplicate) throw new Error('平台已有同名作品');
    }

    db.prepare("UPDATE jobs SET state = 'uploading', failure_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(jobId);
    started = true;
    const tabId = await session.open(adapter.upload || adapter.url, false);
    if (!await waitExpression(session, tabId, adapter.ready, options)) throw new Error('账号未登录或上传页未就绪');
    if (job.scheduled_at || job.planned_at) {
      // 定时发布：平台按浏览器时区解读时间选择框，浏览器必须是北京时区，否则会差几个小时
      const zone = await session.evaluate(tabId, 'Intl.DateTimeFormat().resolvedOptions().timeZone').catch(() => null);
      if (typeof zone === 'string' && zone !== PLATFORM_TIMEZONE) throw new Error(`该账号 Chrome 当前时区是 ${zone}，定时发布需要北京时间：请关闭这个 Chrome 窗口后重新开始填写（工作台会用北京时区重新打开）`);
    }
    const failures = [];
    const bjTime = await (options.loadBjTime || loadBjTime)();
    const schedule = normalizePlannedAt(job.scheduled_at || job.planned_at);
    const ctx = {
      tabId,
      p: adapterCopy(job.platform, job.copy),
      video: job.asset_path,
      cover: (ratio) => resolveCover(job, ratio),
      schedule: schedule ? bjTime(schedule) : null,
      remoteId: job.remote_id,
      log: (message) => writeLog(db, job, 'browser.fill.log', message),
      note: (message) => writeLog(db, job, 'browser.fill.note', message),
      fail: (message) => { failures.push(message); writeLog(db, job, 'browser.fill.failure', message); },
      withFocus: (action) => session.focus(tabId).then(action),
    };
    if (job.platform === 'bilibili') {
      ctx.fillBilibiliOptions = () => fillBilibiliOptions(session, ctx);
      ctx.fillBilibiliCover = () => fillBilibiliCover(ctx);
      ctx.fillBilibiliTags = () => fillBilibiliTags(ctx);
    }
    await session.run(() => adapter.fill(ctx));
    if (failures.length) throw new Error(failures.join('；'));
    if (adapter.uploadDone) {
      const done = await waitExpression(session, tabId, adapter.uploadDone, {
        ...options, timeoutMs: options.uploadTimeoutMs ?? 4 * 60 * 60 * 1000, intervalMs: options.uploadPollMs ?? 20000,
      });
      if (!done) throw new Error('等待上传完成超时');
    }
    if (adapter.afterUpload) await session.run(() => adapter.afterUpload(ctx));
    if (failures.length) throw new Error(failures.join('；'));
    if (job.platform === 'xhs') {
      await enableXhsOriginal(session, tabId, options);
      writeLog(db, job, 'browser.fill.log', '原创声明：已开启');
    }
    db.prepare("UPDATE jobs SET state = 'filled', failure_reason = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(jobId);
    writeLog(db, job, 'browser.fill.completed', { jobId, tabId, result: '待你点发布' });
    filledTabs.set(jobId, { account: job, tabId, targetId: session.getTargetId?.(tabId) || null, url: adapter.upload || adapter.url });
    return { jobId, state: 'filled', tabId, message: '待你点发布' };
  } catch (error) {
    db.prepare("UPDATE jobs SET state = 'failed', failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(error.message, jobId);
    writeLog(db, job, 'browser.fill.failed', { jobId, started, error: error.message });
    throw error;
  } finally {
    // 上传页无论成败都保留：失败时平台上可能已有半截上传或已填内容，需要人到 Chrome 里查看、补填或用只读脚本校准
    for (const tabId of [identityTab, managerTab]) if (tabId != null) await session?.closeTab?.(tabId).catch(() => {});
    session?.close?.();
    releaseAccount(job.account_id);
  }
}

export async function focusFilledJob(jobId, options = {}) {
  const target = filledTabs.get(Number(jobId));
  if (!target) throw new Error('本进程没有保留该填写页，请到对应账号 Chrome 中检查');
  const session = await (options.sessionFactory || openAccountSession)(target.account, options.chromeOptions);
  try {
    let tabId = target.tabId;
    if (session.tabs) {
      const expected = new URL(target.url);
      const candidates = await session.tabs();
      let matched = target.targetId && candidates.find(tab => tab.targetId === target.targetId);
      if (!target.targetId || !candidates.some(tab => 'targetId' in tab)) matched = candidates.find((tab) => {
        try { return new URL(tab.url).hostname === expected.hostname; } catch { return false; }
      });
      if (!matched) throw new Error('没有找到保留的填写页，请到对应账号 Chrome 中检查');
      tabId = matched.id;
    }
    await session.focus(tabId);
    return { jobId: Number(jobId), tabId };
  } finally {
    session.close?.();
  }
}

const DOMAINS = {
  douyin: ['douyin.com'], bilibili: ['bilibili.com'], xhs: ['xiaohongshu.com'], channels: [],
  tiktok: ['tiktok.com'], linkedin: ['linkedin.com'], threads: ['threads.net'], pinterest: ['pinterest.com'],
  wechat_mp: ['mp.weixin.qq.com'], zhihu: ['zhihu.com'],
  youtube: ['youtube.com', 'youtu.be'], x: ['x.com'], facebook: ['facebook.com'], instagram: ['instagram.com'],
};

export function validateManualPermalink(platform, value) {
  if (platform === 'channels' && !value) return '';
  let url;
  try { url = new URL(value); } catch { throw new Error('作品链接格式无效'); }
  if (url.protocol !== 'https:' || !(DOMAINS[platform] || []).some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) {
    throw new Error('作品链接域名与平台不符');
  }
  return url.href;
}

// 平台网页按浏览器所在时区显示时间（跨时区环境下平台列表会按浏览器时区渲染）。
// 从平台页读到的时间交给同一个浏览器换算；手工填写的时间仍按北京时间理解。
function naiveRemoteTime(value) {
  if (value == null || value === '' || typeof value === 'number') return null;
  const text = String(value).replace(/年|\//g, '-').replace(/月/g, '-').replace(/日/g, '').replace(/\s+/g, ' ').trim();
  if (/(?:Z|[+-]\d\d:\d\d)$/.test(text)) return null;
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?: (\d{1,2}):(\d{2}))?$/.exec(text);
  if (!match) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${match[1]}-${pad(match[2])}-${pad(match[3])}T${pad(match[4] || 0)}:${match[5] || '00'}:00`;
}

function normalizeRemoteTime(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return new Date(value).toISOString();
  const naive = naiveRemoteTime(value);
  const text = String(value).replace(/年|\//g, '-').replace(/月/g, '-').replace(/日/g, '').trim();
  const parsed = Date.parse(naive ? `${naive}+08:00` : text);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

async function browserLocalTime(session, tabId, value) {
  const naive = naiveRemoteTime(value);
  if (!naive || !session?.evaluate) return normalizeRemoteTime(value);
  try {
    const iso = await session.evaluate(tabId, `new Date(${JSON.stringify(naive)}).toISOString()`);
    return typeof iso === 'string' && Number.isFinite(Date.parse(iso)) ? iso : normalizeRemoteTime(value);
  } catch { return normalizeRemoteTime(value); }
}

function remoteIdFromPermalink(platform, permalink) {
  if (!permalink) return null;
  const patterns = {
    youtube: /(?:youtu\.be\/|[?&]v=)([^/?&#]+)/,
    x: /\/status\/(\d+)/,
    instagram: /\/reel\/([^/?#]+)/,
    facebook: /\/(?:posts|reel|videos)\/([^/?#]+)/,
  };
  return (permalink.match(patterns[platform] || /(?:video|explore)\/([^/?#]+)/) || [])[1] || null;
}

export async function syncPublishedJob(db, jobId, input = {}, options = {}) {
  const job = detail(db, jobId);
  const manualFailed = job.state === 'failed' && job.driver === 'browser' && input.manualConfirmed === true && typeof input.permalink === 'string' && !input.scheduled;
  if (job.state !== 'filled' && !manualFailed) throw new Error('只有待发布任务或人工确认已发布的失败浏览器任务可以记录发布结果');
  let found = null;
  let platformTime = null;
  if (input.permalink != null) {
    found = { status: input.scheduled ? '定时' : '已发布', url: manualFailed && !input.permalink.trim() ? '' : validateManualPermalink(job.platform, input.permalink), time: input.platformTime || null, id: input.remoteId || null };
  } else {
    const adapter = await (options.loadAdapter || loadAdapter)(job.platform);
    const session = await (options.sessionFactory || openAccountSession)(job, options.chromeOptions);
    let tabId = null;
    try {
      const listWorks = adapter.listWorks || adapter.links;
      tabId = await session.open(listWorks.url, false);
      await waitExpression(session, tabId, listWorks.ready, options);
      found = await session.run(() => listWorks.collect(tabId, job.copy, { schedule: job.scheduled_at || job.planned_at || null }));
      if (found) platformTime = await browserLocalTime(session, tabId, found.time);
    } finally {
      if (tabId != null) await session.closeTab?.(tabId).catch(() => {});
      session.close?.();
    }
  }
  if (!found) return { jobId, state: 'filled', found: false, message: '平台列表里暂未找到，可稍后再同步或手动粘贴链接' };
  const scheduled = /定时/.test(found.status || '');
  const state = scheduled ? 'scheduled' : 'published';
  platformTime ??= normalizeRemoteTime(found.time);
  const permalink = found.url ? validateManualPermalink(job.platform, found.url) : '';
  const remoteId = found.id || remoteIdFromPermalink(job.platform, permalink);
  const titleSnapshot = platformPostTitle(job.platform, job.copy, job.project_title);
  const existing = db.prepare('SELECT id FROM posts WHERE job_id = ?').get(jobId);
  if (existing) {
    db.prepare(`UPDATE posts SET remote_id = ?, permalink = ?, published_at = ?, scheduled_at = ?, state = ?, title_snapshot = ? WHERE id = ?`)
      .run(remoteId, permalink || null, scheduled ? null : platformTime, scheduled ? platformTime : null, state, titleSnapshot, existing.id);
  } else {
    db.prepare(`INSERT INTO posts (job_id, project_id, account_id, platform, remote_id, permalink, published_at, scheduled_at, state, title_snapshot, demo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(jobId, job.project_id, job.account_id, job.platform, remoteId,
      permalink || null, scheduled ? null : platformTime, scheduled ? platformTime : null, state, titleSnapshot);
  }
  db.prepare('UPDATE jobs SET state = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(state, jobId);
  if (job.platform === 'channels' && scheduled && platformTime && (job.scheduled_at || job.planned_at)) {
    const delta = Math.abs(Date.parse(platformTime) - Date.parse(normalizePlannedAt(job.scheduled_at || job.planned_at)));
    if (delta > 60000) writeLog(db, job, 'browser.schedule.warning', `⚠️ 视频号平台定时与计划不一致：计划 ${job.scheduled_at || job.planned_at}，平台 ${platformTime}`);
  }
  writeLog(db, job, manualFailed ? 'browser.publish.manual_confirmed' : 'browser.publish.synced', { state, permalink, platformTime });
  if (state === 'published' && job.business_id === 'ai_media') await recordLocalVideo(db,jobId);
  return { jobId, state, found: true, permalink, platformTime };
}

// 工作台重启时，上次进程里还在「上传中」的任务一定已被中断：平台上可能已有半截上传或草稿，
// 因此不回到 approved、不自动重试，改为 unknown（待核实），由人到对应 Chrome 检查后处理。
export function recoverInterruptedFills(db) {
  const rows = db.prepare(`SELECT j.id, j.project_id, j.asset_id, p.business_id FROM jobs j
    JOIN projects p ON p.id = j.project_id JOIN accounts a ON a.id = j.account_id
    WHERE j.state = 'uploading' AND (a.driver = 'browser' OR (a.id = 'ai-facebook-main'
      AND COALESCE(json_extract(j.copy_json,'$.upload_method'),'api') = 'browser'))`).all();
  for (const job of rows) {
    db.prepare("UPDATE jobs SET state = 'unknown', failure_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?")
      .run('填写过程中工作台被关闭，请到该账号 Chrome 检查平台上是否已有上传或草稿', job.id);
    writeLog(db, job, 'browser.fill.interrupted', { jobId: job.id });
  }
  return rows.length;
}

export function resetBrowserLocksForTests() {
  resetAccountLocksForTests();
  filledTabs.clear();
}

function groupAccounts(db, businessId, options) {
  assertBusinessId(businessId);
  let accounts = db.prepare("SELECT * FROM accounts WHERE business_id=? AND (driver='browser' OR id='ai-facebook-main') ORDER BY id").all(businessId);
  if (Array.isArray(options.accountIds) && options.accountIds.length) {
    if (options.accountIds.some(id => !accounts.some(a => a.id === id))) throw new Error('账号不属于该业务线或不是浏览器账号');
    accounts = accounts.filter(a => options.accountIds.includes(a.id));
  }
  return accounts;
}
export async function openGroupLoginTabs(db, businessId, options = {}) {
  let accounts = groupAccounts(db, businessId, options);
  if (!options.accountIds?.length) accounts = accounts.filter(a => a.id === 'ai-facebook-main' ? facebookBrowserHealth(db, a.id).status !== 'configured' : a.status !== 'configured' || !a.remote_id || a.login_required);
  if (!accounts.length) return { businessId, opened: [], skipped: [], message: '当前业务线没有待登录的浏览器账号' };
  const opened = [], failed = [];
  for (const a of accounts) { try { const result = a.id === 'ai-facebook-main' ? await facebookBrowserAccountAction(db, a.id, { ...options, login: true }) : await healthCheckAccount(db, a.id, { ...options, login: true }); opened.push({ accountId: a.id, platform: a.platform, ...result }); } catch (e) { failed.push({ accountId: a.id, platform: a.platform, message: e.message }); } }
  return { businessId, opened, failed, total: accounts.length };
}
export async function batchCheckGroupAccounts(db, businessId, options = {}) {
  const results = [];
  for (const a of groupAccounts(db, businessId, options)) { try { const result = a.id === 'ai-facebook-main' ? await facebookBrowserAccountAction(db, a.id, { ...options, login: false }) : await healthCheckAccount(db, a.id, { ...options, login: false }); results.push({ accountId: a.id, platform: a.platform, handle: a.handle, ok: true, ...result }); } catch (e) { results.push({ accountId: a.id, platform: a.platform, handle: a.handle, ok: false, status: 'failed', identity: null, message: e.message }); } }
  return { businessId, results, checked: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length };
}
