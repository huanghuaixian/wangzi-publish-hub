import { recordLocalVideo } from '../xhs-local.mjs';
import { readKeychainCredential, redactSecrets } from '../credentials.mjs';
import { collectFacebook } from './facebook.mjs';
import { collectInstagram } from './instagram.mjs';
import { collectYoutube } from './youtube.mjs';
import { collectDouyin } from './douyin.mjs';
import { collectBilibili } from './bilibili.mjs';
import { collectXhs } from './xhs.mjs';
import { collectChannels } from './channels.mjs';
import { collectTiktok } from './tiktok.mjs';
import { collectLinkedin } from './linkedin.mjs';
import { collectThreads } from './threads.mjs';
import { collectPinterest } from './pinterest.mjs';
import { collectWechatMp } from './wechat_mp.mjs';
import { collectZhihu } from './zhihu.mjs';
import { collectYoutubeBrowser } from './youtube-browser.mjs';
import { collectXBrowser } from './x.mjs';
import { collectFacebookBrowser } from './facebook-browser.mjs';
import { collectInstagramBrowser } from './instagram-browser.mjs';
import { acquireAccountLock, releaseAccountLock } from '../browser/account-lock.mjs';
import { openAccountSession } from '../browser/chrome.mjs';
import { platformTitleCandidates } from '../post-titles.mjs';

export const collectorRegistry = new Map([
  ['instagram', collectInstagram],
  ['facebook', collectFacebook],
  ['youtube', collectYoutube],
  ['douyin', collectDouyin],
  ['bilibili', collectBilibili],
  ['xhs', collectXhs],
  ['channels', collectChannels],
  ['tiktok', collectTiktok],
  ['linkedin', collectLinkedin],
  ['threads', collectThreads],
  ['pinterest', collectPinterest],
  ['wechat_mp', collectWechatMp],
  ['zhihu', collectZhihu],
  ['x', collectXBrowser],
]);

export const browserCollectorRegistry = new Map([
  ...collectorRegistry,
  ['youtube', collectYoutubeBrowser],
  ['x', collectXBrowser],
  ['facebook', collectFacebookBrowser],
  ['instagram', collectInstagramBrowser],
]);

function accountWhere(scope) {
  if (scope.type === 'account') return { sql: 'a.id = ?', params: [scope.value] };
  if (scope.type === 'platform') return { sql: 'a.platform = ?', params: [scope.value] };
  if (scope.type === 'business') return { sql: 'a.business_id = ?', params: [scope.value] };
  if (scope.type === 'post') {
    return {
      sql: `EXISTS (SELECT 1 FROM posts px WHERE px.account_id = a.id
        AND px.demo = 0
        AND (px.project_id = ? OR CAST(px.id AS TEXT) = ?))`,
      params: [scope.value, scope.value],
    };
  }
  return { sql: '1=1', params: [] };
}

function postsForAccount(db, accountId, scope) {
  const params = [accountId];
  let extra = '';
  if (scope.type === 'post') {
    extra = ' AND (po.project_id = ? OR CAST(po.id AS TEXT) = ?)';
    params.push(scope.value, scope.value);
  } else {
    extra = " AND datetime(COALESCE(po.published_at, po.created_at)) >= datetime('now', '-90 days')";
  }
  return db.prepare(`
    SELECT po.id, po.remote_id, po.project_id, po.title_snapshot, po.platform, j.copy_json
    FROM posts po LEFT JOIN jobs j ON j.id = po.job_id
    WHERE po.account_id = ? AND po.demo = 0 ${extra}
    ORDER BY po.created_at DESC
  `).all(...params).map((post) => {
    let copy = {};
    try { copy = JSON.parse(post.copy_json || '{}'); } catch { /* 坏快照只使用 title_snapshot */ }
    return { ...post, title_candidates: platformTitleCandidates(post.platform, copy, post.title_snapshot) };
  }).filter((post) => post.remote_id || post.title_candidates.length).slice(0, 50);
}

function saveResult(db, account, result, trigger, now) {
  db.prepare(`
    INSERT OR IGNORE INTO account_snapshots (account_id, ts, followers, trigger, demo)
    VALUES (?, ?, ?, ?, 0)
  `).run(account.id, now, result.followers ?? null, trigger);
  for (const sample of result.samples || []) {
    db.prepare(`
      INSERT OR IGNORE INTO metric_samples
        (post_id, ts, views, likes, comments, shares, saves, raw, trigger, demo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(sample.postId, now, sample.views ?? null, sample.likes ?? null, sample.comments ?? null,
      sample.shares ?? null, sample.saves ?? null, sample.raw ?? null, trigger);
    db.prepare(`UPDATE posts SET permalink = COALESCE(?, permalink), published_at = COALESCE(?, published_at) WHERE id = ?`)
      .run(sample.permalink ?? null, sample.publishedAt ?? null, sample.postId);
  }
  db.prepare("UPDATE accounts SET status = 'configured', login_required = 0 WHERE id = ?").run(account.id);
}

export async function runRegisteredCollectors(db, scope, options = {}) {
  const trigger = options.trigger || 'manual';
  const filter = accountWhere(scope);
  const accounts = db.prepare(`
    SELECT a.id, a.business_id, a.platform, a.handle, a.remote_id,
      a.identity_candidate, a.identity_candidate_name, a.credential_ref,
      a.driver, a.chrome_profile, a.cdp_port, a.status
    FROM accounts a
    WHERE a.demo = 0 AND a.platform IN ('instagram','facebook','youtube','x','douyin','bilibili','xhs','channels','tiktok','linkedin','threads','pinterest','wechat_mp','zhihu') AND ${filter.sql}
    ORDER BY a.platform, a.id
  `).all(...filter.params);
  const results = [];
  for (const account of accounts) {
    const collector = options.registry?.get(account.platform)
      || (account.driver === 'browser' ? browserCollectorRegistry : collectorRegistry).get(account.platform);
    if (!collector) continue;
    if (account.status === 'not_connected') {
      results.push({ accountId: account.id, platform: account.platform, status: 'skipped', message: '未接入' });
      continue;
    }
    if (account.driver === 'browser' && !String(account.remote_id || '').trim()) {
      results.push({ accountId: account.id, platform: account.platform, status: 'skipped', message: '未接入（身份未绑定），未启动浏览器' });
      continue;
    }
    let credential = null;
    let session = null;
    let locked = false;
    if (account.driver === 'api') {
      try {
        credential = await (options.readCredential || readKeychainCredential)(account.credential_ref);
      } catch {
        db.prepare("UPDATE accounts SET status = 'needs_reauth' WHERE id = ?").run(account.id);
        results.push({ accountId: account.id, platform: account.platform, status: 'skipped', message: '需重新授权' });
        continue;
      }
    } else if (account.driver === 'browser') {
      try {
        acquireAccountLock(db, account.id, { action: 'collect' });
        locked = true;
        session = await (options.browserSessionFactory || openAccountSession)(account, options.chromeOptions);
      } catch (error) {
        if (locked) releaseAccountLock(account.id);
        if (/共享浏览器正忙|已有填写任务进行中/.test(error.message)) { results.push({ accountId: account.id, platform: account.platform, status: 'skipped', message: error.message }); continue; }
        db.prepare("UPDATE accounts SET status = 'needs_login', login_required = 1 WHERE id = ?").run(account.id);
        results.push({ accountId: account.id, platform: account.platform, status: 'skipped', message: '需登录' });
        continue;
      }
    }
    try {
      // 没有平台 ID 的作品只交给网页采集器按标题匹配；API 采集器按 ID 请求，缺 ID 会请求到 /null
      const posts = options.accountOnly ? [] : postsForAccount(db, account.id, scope)
        .filter((post) => account.driver === 'browser' || post.remote_id);
      const collected = await collector({
        account,
        posts,
        credential,
        fetchImpl: options.fetchImpl,
        session,
        sleep: options.sleep,
        random: options.random,
      });
      if (collected.loginRequired) {
        db.prepare("UPDATE accounts SET status = 'needs_login', login_required = 1 WHERE id = ?").run(account.id);
        results.push({ accountId: account.id, platform: account.platform, status: 'skipped', message: '需登录' });
        continue;
      }
      const now = (options.now || new Date()).toISOString();
      saveResult(db, account, collected, trigger, now);
      if (account.business_id === 'ai_media') {
        for (const s of collected.samples || []) await recordLocalVideo(db,null,s.postId,{
          at:now,views:s.views,likes:s.likes,collects:s.saves,comments:s.comments,shares:s.shares
        });
      }
      const issues = collected.issues || [];
      results.push({
        accountId: account.id, platform: account.platform, status: 'completed',
        success: collected.samples?.length || 0, failed: 0, skipped: issues.length,
        ...(issues.length ? { issues, message: issues.map((item) => item.message).join('；') } : {}),
      });
    } catch (error) {
      const message = redactSecrets(error.message || '采集失败', [credential]);
      if (/重新授权|401|403/.test(message)) db.prepare("UPDATE accounts SET status = 'needs_reauth' WHERE id = ?").run(account.id);
      results.push({ accountId: account.id, platform: account.platform, status: 'failed', message });
    } finally {
      session?.close?.();
      if (locked) releaseAccountLock(account.id);
    }
  }
  return results;
}

export async function executeCollectRun(db, runId, scope, options = {}) {
  db.prepare("UPDATE collect_runs SET status = 'running', finished_at = NULL WHERE id = ?").run(runId);
  const results = await runRegisteredCollectors(db, scope, options);
  const failed = results.filter((item) => item.status === 'failed').length;
  const completed = results.filter((item) => item.status === 'completed').length;
  const status = failed && completed ? 'partial' : failed ? 'failed' : 'completed';
  db.prepare('UPDATE collect_runs SET status = ?, finished_at = ?, results_json = ? WHERE id = ?')
    .run(status, new Date().toISOString(), JSON.stringify(results), runId);
  return { runId, status, results };
}
