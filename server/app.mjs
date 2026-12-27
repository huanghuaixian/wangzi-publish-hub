import * as short from './short-posts.mjs';
import { SHORT_POST_PLATFORMS, runShortPostBatch } from './short-post-batch.mjs';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.mjs';
import { getOrCreateLocalKey, isAuthorized } from './auth.mjs';
import { syncAccounts } from './businesses.mjs';
import { calendarItems } from './calendar.mjs';
import { applyBrowserProfiles, getBrowserMode, setBrowserMode, summarizeBrowserGroups, isSharedProfilePath } from './browser/profiles.mjs';
import { confirmIdentityBinding } from './browser/identity.mjs';
import { fillApprovedJob, focusFilledJob, healthCheckAccount, openGroupLoginTabs, batchCheckGroupAccounts, recoverInterruptedFills, syncPublishedJob } from './browser/fill.mjs';
import { facebookBrowserAccountAction, facebookBrowserHealth } from './browser/facebook-account.mjs';
import {
  closestAgeSample,
  collectPreview,
  createCollectRun,
  groupMetricRows,
  interactionRate,
  mergeCalendarRows,
  rankMetricRows,
  runWeeklyTick,
  updateWeeklySettings,
  weeklySettings,
} from './metrics.mjs';
import { runMockCollector } from './collectors/mock.mjs';
import { executeCollectRun, runRegisteredCollectors } from './collectors/index.mjs';
import {
  getProjectReview,
  getProjectTags,
  listBusinessNotes,
  markBusinessNoteDone,
  putProjectReview,
  putProjectTags,
  durationBucket,
  timeSlot,
} from './analysis.mjs';
import {
  availableWeeklyWeeks,
  editWeeklyFindings,
  generatePreviousWeekReports,
  generateWeeklyReport,
  getWeeklyReport,
  listWeeklyReports,
  markWeeklyReportRead,
  unreadPreviousWeekReport,
  weeklyReportCsv,
  weeklyReportMarkdown,
  weekStartFor,
} from './weekly-reports.mjs';
import {
  buildWeeklyFeishuCard,
  configureWeeklyNotification,
  sendWeeklyReportToFeishu,
  weeklyNotificationSettings,
} from './weekly-notifications.mjs';
import {
  approveJob,
  createProject,
  generateHandoff,
  getProjectEditor,
  listEditorData,
  listQueue,
  markUnknownReviewed,
  revealHandoff,
  runPreflight,
  setExternalRef,
  syncJobResult,
  reopenForPreflight,
  updateJobDraft,
} from './publishing.mjs';
import {
  aiCopySettings,
  copyRuleState,
  discoverVideoCopy,
  generatePlatformCopy,
  updateAiCopySettings,
} from './ai/copy.mjs';
import { startCsdnArticleFill } from './csdn-article.mjs';
import { runArticleBatch, ARTICLE_BATCH_PLATFORMS } from './article-batch.mjs';
import {
  ARTICLE_ACCOUNT_ID,
  ZHIHU_ARTICLE_ACCOUNT_ID,
  articlePreflight,
  articleSourceDir,
  ensureArticleDefaults,
  findArticle,
  getArticlePublishDefaults,
  latestArticleFillTask,
  listArticles,
  publicArticle,
  readZhihuPreview,
  readArticleCover,
  readArticlePreview,
  recoverInterruptedArticleFills,
  startArticleFill,
  startZhihuArticleFill,
  zhihuArticlePreflight,
  confirmArticlePost,
  allowArticleRefill,
  clearUnknownArticleTask,
  updateZhihuPublishDefaults,
  updateArticlePublishDefaults,
} from './articles.mjs';
import {
  importReleasePackage,
  listReleasePackages,
  readReleasePackageCover,
  releasePackageDetail,
  releasePackageSettings,
  updateReleasePackageSettings,
} from './release-package.mjs';
import {
  AI_FACEBOOK_ACCOUNT_ID,
  FACEBOOK_MANUAL_PERMISSION,
  checkFacebookAccount,
  facebookCover,
  recoverInterruptedApiUploads,
  syncFacebookUpload,
  uploadFacebookJob,
} from './api-upload/facebook.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DIST = resolve(ROOT, 'dist');
export const HOST = '127.0.0.1';
export const PORT = Number(process.env.PUBHUB_PORT) || 3300;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function send(response, status, body, headers = {}) {
  const payload = Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  response.end(payload);
}

function json(response, body, status = 200) {
  send(response, status, body, { 'Content-Type': 'application/json; charset=utf-8' });
}

async function readJson(request) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > 1_000_000) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

function demoEnabled(url) {
  return url.searchParams.get('demo') === '1';
}

function businessFilter(url, alias = 'p', column = 'business_id') {
  const business = url.searchParams.get('business');
  return business && business !== 'all' ? { sql: ` AND ${alias}.${column} = ?`, params: [business] } : { sql: '', params: [] };
}

export function summary(db, url) {
  const demo = demoEnabled(url);
  const filter = businessFilter(url, 'b', 'id');
  const businesses = db.prepare(`
    SELECT b.id, b.name, b.color,
      (SELECT COUNT(*) FROM assets a WHERE a.business_id = b.id AND ${demo ? '1=1' : 'a.demo = 0'}) AS video_count,
      (SELECT COUNT(*) FROM posts p JOIN projects pr ON pr.id = p.project_id
       WHERE pr.business_id = b.id
       AND datetime(COALESCE(p.published_at, p.created_at)) >= datetime('now', '-7 days')
       AND ${demo ? '1=1' : 'p.demo = 0'}) AS posts_7d,
      (SELECT MAX(ms.ts) FROM metric_samples ms JOIN posts p ON p.id = ms.post_id JOIN projects pr ON pr.id = p.project_id
       WHERE pr.business_id = b.id AND ${demo ? '1=1' : 'ms.demo = 0'}) AS last_collected_at,
      (SELECT COUNT(*) FROM accounts ac WHERE ac.business_id = b.id
       AND NULLIF(TRIM(ac.remote_id), '') IS NOT NULL
       AND (ac.login_required = 1 OR ac.status = 'needs_login')) AS needs_login,
      (SELECT SUM(s.followers) FROM account_snapshots s
       WHERE s.id IN (SELECT s2.id FROM account_snapshots s2 JOIN accounts ac2 ON ac2.id = s2.account_id
         WHERE ac2.business_id = b.id AND ${demo ? '1=1' : 's2.demo = 0'}
         AND s2.id = (SELECT s3.id FROM account_snapshots s3 WHERE s3.account_id = s2.account_id AND ${demo ? '1=1' : 's3.demo = 0'} ORDER BY s3.ts DESC LIMIT 1))) AS followers
    FROM businesses b WHERE 1=1 ${filter.sql} ORDER BY b.id
  `).all(...filter.params);
  const metricFilter = businessFilter(url, 'pr');
  const recentRows = db.prepare(`
    SELECT po.id AS post_id, po.project_id, pr.title, pr.business_id, po.platform,
      ms.views, ms.likes, ms.comments, ms.shares, ms.saves, ms.ts AS collected_at
    FROM posts po JOIN projects pr ON pr.id = po.project_id
    LEFT JOIN metric_samples ms ON ms.id = (
      SELECT m2.id FROM metric_samples m2 WHERE m2.post_id = po.id AND ${demo ? '1=1' : 'm2.demo = 0'} ORDER BY m2.ts DESC LIMIT 1
    )
    -- created_at 是同步发布结果写入本地的时间，只在平台发布时间缺失时用于近 7 天归属。
    WHERE datetime(COALESCE(po.published_at, po.created_at)) >= datetime('now', '-7 days')
      AND ${demo ? '1=1' : 'po.demo = 0'} ${metricFilter.sql}
  `).all(...metricFilter.params).map((row) => ({ ...row, interaction_rate: interactionRate(row) }));
  const businessMetrics = new Map();
  for (const row of recentRows) {
    const item = businessMetrics.get(row.business_id) || { views: 0, interactions: 0, measured: false };
    if (row.views != null) { item.views += row.views; item.measured = true; }
    for (const key of ['likes', 'comments', 'shares', 'saves']) if (row[key] != null) item.interactions += row[key];
    businessMetrics.set(row.business_id, item);
  }
  for (const item of businesses) {
    const metrics = businessMetrics.get(item.id);
    item.views_7d = metrics?.measured ? metrics.views : null;
    item.interactions_7d = metrics?.measured ? metrics.interactions : null;
    item.interaction_rate = metrics?.views ? metrics.interactions / metrics.views : null;
    item.platforms = db.prepare(`SELECT DISTINCT po.platform FROM posts po JOIN projects pr ON pr.id = po.project_id WHERE pr.business_id = ? AND ${demo ? '1=1' : 'po.demo = 0'} ORDER BY po.platform`).all(item.id).map((row) => row.platform);
  }
  const actionRows = db.prepare(`
    SELECT pr.id AS project_id, pr.title, pr.business_id, COALESCE(j.scheduled_at, pr.planned_at) AS planned_at,
      j.state, a.platform, a.handle, 'job' AS source
    FROM jobs j JOIN projects pr ON pr.id = j.project_id JOIN accounts a ON a.id = j.account_id
    WHERE j.state IN ('filled', 'ready', 'unknown') AND ${demo ? '1=1' : 'j.demo = 0'} ${businessFilter(url, 'pr').sql}
    UNION ALL
    SELECT pr.id, pr.title, pr.business_id, COALESCE(po.scheduled_at, po.published_at, pr.planned_at),
      po.state, po.platform, a.handle, 'post'
    FROM posts po JOIN projects pr ON pr.id = po.project_id LEFT JOIN accounts a ON a.id = po.account_id
    WHERE po.state IN ('filled', 'ready', 'unknown') AND ${demo ? '1=1' : 'po.demo = 0'} ${businessFilter(url, 'pr').sql}
  `).all(...businessFilter(url, 'pr').params, ...businessFilter(url, 'pr').params);
  const actions = mergeCalendarRows(actionRows).map((item) => ({ ...item, kind: 'content', action_page: 'queue', action_tab: item.state }));
  const jobActionRows = (state, extra = '') => db.prepare(`
    SELECT pr.id AS project_id, pr.title, pr.business_id, COALESCE(j.scheduled_at,pr.planned_at) AS planned_at,
      j.state,a.platform,a.handle AS account
    FROM jobs j JOIN projects pr ON pr.id=j.project_id JOIN accounts a ON a.id=j.account_id
    WHERE j.state=? ${extra} AND ${demo ? '1=1' : 'j.demo=0'} ${businessFilter(url, 'pr').sql}
    ORDER BY pr.id,j.id
  `).all(state, ...businessFilter(url, 'pr').params);
  const failedActions = mergeCalendarRows(jobActionRows('failed', 'AND j.failure_reason IS NOT NULL'))
    .map((item) => ({ ...item, kind: 'failed_job', action_page: 'queue', action_tab: 'failed' }));
  const draftActions = mergeCalendarRows(jobActionRows('draft'))
    .map((item) => ({ ...item, kind: 'draft_project', action_page: 'queue', action_tab: 'draft' }));
  const articleFilter = businessFilter(url, 'ac');
  const articleActions = db.prepare(`
    SELECT aft.id,aft.article_id,aft.title,'ai_media' AS business_id,aft.updated_at AS planned_at,
      aft.state,aft.platform,ac.handle AS account
    FROM article_fill_tasks aft JOIN accounts ac ON ac.id=aft.account_id
    WHERE aft.state='filled' AND aft.id=(SELECT MAX(x.id) FROM article_fill_tasks x WHERE x.article_id=aft.article_id AND x.platform=aft.platform)
      AND NOT EXISTS (SELECT 1 FROM article_posts ap WHERE ap.article_id=aft.article_id AND ap.platform=aft.platform AND ap.state='published')
      ${articleFilter.sql}
    ORDER BY aft.updated_at DESC
  `).all(...articleFilter.params).map((item) => ({
    ...item, project_id: `article-${item.article_id}-${item.platform}`, platforms: [item.platform], targets: [],
    kind: 'article', action_page: 'articles', action_platform: item.platform,
  }));
  const shortActions = db.prepare(`SELECT t.id,t.short_post_id,p.title,p.business_id,t.updated_at AS planned_at,t.state,t.platform,a.handle AS account FROM short_post_fill_tasks t JOIN short_posts p ON p.id=t.short_post_id JOIN accounts a ON a.id=t.account_id WHERE t.state='filled' AND t.id=(SELECT MAX(x.id) FROM short_post_fill_tasks x WHERE x.short_post_id=t.short_post_id AND x.platform=t.platform) AND NOT EXISTS(SELECT 1 FROM short_post_posts pp WHERE pp.short_post_id=t.short_post_id AND pp.platform=t.platform AND pp.state='published') ${demo ? '' : 'AND p.demo=0'} ${businessFilter(url,'p').sql}`).all(...businessFilter(url,'p').params).map(item=>({...item,project_id:`short-${item.short_post_id}`,platforms:[item.platform],targets:[],kind:'short_post',action_page:'publish',action_tab:'short'}));
  const accountFilter = businessFilter(url, 'a');
  const dropped = db.prepare(`
    SELECT a.id, a.business_id, a.platform, a.handle, a.status
    FROM accounts a WHERE NULLIF(TRIM(a.remote_id), '') IS NOT NULL
      AND (a.status = 'needs_login' OR a.login_required = 1) ${accountFilter.sql}
    ORDER BY a.business_id, a.platform
  `).all(...accountFilter.params).map((account) => ({ ...account, kind: 'account' }));
  const weekStart = new Date();
  weekStart.setHours(0, 0, 0, 0);
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7));
  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);
  const localDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  const schedule = calendarItems(db, {
    demo, from: localDate(weekStart), to: localDate(weekEnd), business: url.searchParams.get('business') || 'all',
  });
  const topMap = new Map();
  for (const row of recentRows) {
    const current = topMap.get(row.project_id) || { project_id: row.project_id, title: row.title, business_id: row.business_id, platforms: [], views: null, likes: null, comments: null, shares: null, saves: null };
    if (!current.platforms.includes(row.platform)) current.platforms.push(row.platform);
    for (const key of ['views', 'likes', 'comments', 'shares', 'saves']) if (row[key] != null) current[key] = (current[key] ?? 0) + row[key];
    topMap.set(row.project_id, current);
  }
  const topVideos = [...topMap.values()].map((row) => ({ ...row, interaction_rate: interactionRate(row) })).sort((left, right) => (right.views ?? -1) - (left.views ?? -1)).slice(0, 10);
  const recentMeasured = recentRows.some((row) => row.views != null);
  const totals = businesses.reduce((result, item) => ({
      videoCount: result.videoCount + item.video_count,
      posts7d: result.posts7d + item.posts_7d,
      needsLogin: result.needsLogin + item.needs_login,
      followers: item.followers == null && result.followers == null ? null : (result.followers ?? 0) + (item.followers ?? 0),
      lastCollectedAt: !result.lastCollectedAt || item.last_collected_at > result.lastCollectedAt ? item.last_collected_at : result.lastCollectedAt,
    }), { videoCount: 0, posts7d: 0, needsLogin: 0, followers: null, lastCollectedAt: null });
  totals.views7d = recentMeasured ? recentRows.reduce((sum, row) => sum + (row.views ?? 0), 0) : null;
  totals.interactions7d = recentMeasured ? recentRows.reduce((sum, row) => sum + ['likes', 'comments', 'shares', 'saves'].reduce((count, key) => count + (row[key] ?? 0), 0), 0) : null;
  const unreadReport = unreadPreviousWeekReport(db, new Date(), demo);
  if (unreadReport) actions.unshift({
    kind: 'weekly_report', id: unreadReport.id, project_id: `weekly-${unreadReport.id}`,
    title: '上周周报已生成', business_id: 'all', platforms: [],
    planned_at: unreadReport.generated_at, state: 'ready',
  });
  return {
    businesses,
    totals,
    actions: [...actions, ...failedActions, ...draftActions, ...articleActions, ...shortActions, ...dropped],
    schedule,
    topVideos,
  };
}

export function calendar(db, url) {
  return calendarItems(db, {
    demo: demoEnabled(url),
    from: url.searchParams.get('from') || '1970-01-01',
    to: url.searchParams.get('to') || '2999-12-31',
    business: url.searchParams.get('business') || 'all',
  });
}

function assets(db, url) {
  const demo = demoEnabled(url);
  const filter = businessFilter(url, 'a');
  const search = url.searchParams.get('q');
  const platform = url.searchParams.get('platform');
  const params = [...filter.params];
  let where = `${demo ? '1=1' : 'a.demo = 0'} ${filter.sql}`;
  if (search) {
    where += ' AND (a.title LIKE ? OR a.sha256 LIKE ? OR a.tags LIKE ? OR EXISTS (SELECT 1 FROM projects px WHERE px.asset_id = a.id AND px.id LIKE ?))';
    const value = `%${search}%`;
    params.push(value, value, value, value);
  }
  if (platform) {
    where += ' AND EXISTS (SELECT 1 FROM projects pp JOIN posts po ON po.project_id = pp.id WHERE pp.asset_id = a.id AND po.platform = ?)';
    params.push(platform);
  }
  return db.prepare(`
    SELECT a.*,
      (SELECT GROUP_CONCAT(DISTINCT po.platform) FROM projects pp JOIN posts po ON po.project_id = pp.id WHERE pp.asset_id = a.id AND ${demo ? '1=1' : 'po.demo = 0'}) AS platforms,
      (SELECT SUM(latest.views) FROM projects pp JOIN posts po ON po.project_id = pp.id
       JOIN metric_samples latest ON latest.id = (SELECT m2.id FROM metric_samples m2 WHERE m2.post_id = po.id AND ${demo ? '1=1' : 'm2.demo = 0'} ORDER BY m2.ts DESC LIMIT 1)
       WHERE pp.asset_id = a.id) AS total_views,
      (SELECT id FROM projects pp WHERE pp.asset_id = a.id ORDER BY pp.created_at LIMIT 1) AS project_id
    FROM assets a WHERE ${where} ORDER BY a.created_at DESC, a.id DESC
  `).all(...params);
}

function assetDetail(db, id, demo) {
  const asset = db.prepare(`SELECT * FROM assets WHERE id = ? AND ${demo ? '1=1' : 'demo = 0'}`).get(id);
  if (!asset) return null;
  const versions = db.prepare(`SELECT * FROM asset_versions WHERE asset_id = ? AND ${demo ? '1=1' : 'demo = 0'} ORDER BY version`).all(id);
  const projects = db.prepare(`SELECT * FROM projects WHERE asset_id = ? AND ${demo ? '1=1' : 'demo = 0'} ORDER BY created_at DESC`).all(id);
  const projectIds = projects.map((item) => item.id);
  if (!projectIds.length) return { asset, versions, projects, posts: [], logs: [] };
  const placeholders = projectIds.map(() => '?').join(',');
  const posts = db.prepare(`
    SELECT po.*, a.handle,
      ms.ts AS metric_ts, ms.views, ms.likes, ms.comments, ms.shares, ms.saves
    FROM posts po LEFT JOIN accounts a ON a.id = po.account_id
    LEFT JOIN metric_samples ms ON ms.id = (
      SELECT m2.id FROM metric_samples m2 WHERE m2.post_id = po.id AND ${demo ? '1=1' : 'm2.demo = 0'} ORDER BY m2.ts DESC LIMIT 1
    )
    WHERE po.project_id IN (${placeholders}) AND ${demo ? '1=1' : 'po.demo = 0'}
    ORDER BY po.published_at DESC
  `).all(...projectIds).map((row) => ({ ...row, interaction_rate: interactionRate(row) }));
  const logs = db.prepare(`SELECT * FROM logs WHERE (asset_id = ? OR project_id IN (${placeholders})) AND ${demo ? '1=1' : 'demo = 0'} ORDER BY created_at DESC`).all(id, ...projectIds);
  return { asset, versions, projects, posts, logs };
}

export function metricRows(db, url) {
  const demo = demoEnabled(url);
  const business = url.searchParams.get('business');
  const platform = url.searchParams.get('platform');
  const account = url.searchParams.get('account');
  const project = url.searchParams.get('project');
  const days = Number(url.searchParams.get('days') || 0);
  const requestedAge = url.searchParams.get('age_days');
  const includeImpressions = url.searchParams.get('include_impressions') === '1';
  const ageDays = requestedAge == null || requestedAge === '' ? null : Number(requestedAge);
  if (ageDays != null && ![1, 3, 7, 30].includes(ageDays)) throw new Error('同龄天数只支持 1、3、7、30');
  const params = ageDays == null ? [] : [ageDays];
  let where = `${demo ? '1=1' : 'po.demo = 0'} AND ${demo ? '1=1' : 'pr.demo = 0'}`;
  if (business && business !== 'all') { where += ' AND pr.business_id = ?'; params.push(business); }
  if (platform && platform !== 'all') { where += ' AND po.platform = ?'; params.push(platform); }
  if (account && account !== 'all') { where += ' AND po.account_id = ?'; params.push(account); }
  if (project) { where += ' AND po.project_id = ?'; params.push(project); }
  // created_at 是同步发布结果写入本地的时间，只在平台发布时间缺失时用于时间范围筛选。
  if (days > 0) { where += " AND datetime(COALESCE(po.published_at, po.created_at)) >= datetime('now', ?)"; params.push(`-${days} days`); }
  const rows = db.prepare(`
    SELECT po.id AS post_id, po.project_id, pr.title, pr.business_id, po.platform,
      po.account_id, ac.handle, po.published_at, po.permalink, ast.duration,
      pt.title_type, pt.hook, pt.topics,
      ms.ts AS collected_at, ms.views, ms.likes, ms.comments, ms.shares, ms.saves, ms.raw,
      prev.ts AS previous_collected_at,
      prev.views AS previous_views, prev.likes AS previous_likes, prev.comments AS previous_comments,
      prev.shares AS previous_shares, prev.saves AS previous_saves
    FROM posts po JOIN projects pr ON pr.id = po.project_id
    LEFT JOIN accounts ac ON ac.id = po.account_id
    LEFT JOIN assets ast ON ast.id = pr.asset_id
    LEFT JOIN project_tags pt ON pt.project_id = pr.id
    LEFT JOIN metric_samples ms ON ms.id = (
      SELECT m2.id FROM metric_samples m2 WHERE m2.post_id = po.id AND ${demo ? '1=1' : 'm2.demo = 0'}
      ORDER BY ${ageDays == null ? 'm2.ts DESC' : 'ABS(julianday(m2.ts) - julianday(po.published_at) - ?) ASC, m2.ts ASC'} LIMIT 1
    )
    LEFT JOIN metric_samples prev ON prev.id = (
      SELECT m3.id FROM metric_samples m3 WHERE m3.post_id = po.id AND ${demo ? '1=1' : 'm3.demo = 0'} ORDER BY m3.ts DESC LIMIT 1 OFFSET 1
    )
    WHERE ${where} ORDER BY COALESCE(ms.views, -1) DESC, pr.title
  `).all(...params).map((row) => ({
    ...row,
    metric_kind: (() => { try { return JSON.parse(row.raw || '{}').metric_kind === 'impressions' ? 'impressions' : 'views'; } catch { return 'views'; } })(),
    topics_list: (() => { try { return JSON.parse(row.topics || '[]'); } catch { return []; } })(),
    duration_bucket: durationBucket(row.duration),
    time_slot: timeSlot(row.published_at),
    age_days: row.collected_at && row.published_at ? Math.max(0, Math.round((new Date(row.collected_at) - new Date(row.published_at)) / 86_400_000)) : null,
    interaction_rate: interactionRate(row),
    previous_interaction_rate: interactionRate({
      views: row.previous_views,
      likes: row.previous_likes,
      comments: row.previous_comments,
      shares: row.previous_shares,
      saves: row.previous_saves,
    }),
  }));
  const history = project ? db.prepare(`
    SELECT ms.*, po.platform FROM metric_samples ms JOIN posts po ON po.id = ms.post_id
    WHERE po.project_id = ? AND ${demo ? '1=1' : 'ms.demo = 0'} ORDER BY ms.ts, po.platform
  `).all(project).map((row) => ({
    ...row,
    metric_kind: (() => { try { return JSON.parse(row.raw || '{}').metric_kind === 'impressions' ? 'impressions' : 'views'; } catch { return 'views'; } })(),
  })) : [];
  const rankings = rankMetricRows(rows);
  const viewTotal = rows.reduce((sum, row) => sum + (row.views ?? 0), 0);
  const platformMap = new Map();
  for (const row of rows) if (row.views != null) platformMap.set(row.platform, (platformMap.get(row.platform) || 0) + row.views);
  const platformShare = [...platformMap.entries()].map(([id, views]) => ({ id, views, share: viewTotal ? views / viewTotal : null,
    metric_kind: rows.some((row) => row.platform === id && row.metric_kind === 'impressions') ? 'impressions' : 'views',
  })).sort((left, right) => right.views - left.views);
  const groupingRows = includeImpressions ? rows : rows.filter((row) => row.metric_kind !== 'impressions');
  return {
    rows,
    history,
    rankings,
    platformShare,
    groupings: {
      time: groupMetricRows(groupingRows, 'time'),
      duration: groupMetricRows(groupingRows, 'duration'),
      platform: groupMetricRows(groupingRows, 'platform'),
      account: groupMetricRows(groupingRows, 'account'),
      title_type: groupMetricRows(groupingRows, 'title_type'),
      hook: groupMetricRows(groupingRows, 'hook'),
      topic: groupMetricRows(groupingRows, 'topic'),
    },
    grouping_includes_impressions: includeImpressions,
    age_mode: ageDays,
    age_distribution: ageDays == null ? null : (() => {
      const values = rows.map((row) => row.age_days).filter((value) => value != null);
      return values.length ? { min: Math.min(...values), max: Math.max(...values) } : null;
    })(),
    comparison: project ? videoComparison(db, project, demo) : null,
  };
}

function projectCycles(db, projectId, demo) {
  const project = db.prepare(`
    SELECT pr.id, pr.title, pr.business_id, MIN(po.published_at) AS published_at
    FROM projects pr JOIN posts po ON po.project_id = pr.id
    WHERE pr.id = ? AND ${demo ? '1=1' : 'po.demo = 0'} GROUP BY pr.id
  `).get(projectId);
  if (!project?.published_at) return { project, samples: [] };
  const samples = db.prepare(`
    SELECT ms.ts, SUM(ms.views) AS views, SUM(ms.likes) AS likes, SUM(ms.comments) AS comments,
      SUM(ms.shares) AS shares, SUM(ms.saves) AS saves
    FROM metric_samples ms JOIN posts po ON po.id = ms.post_id
    WHERE po.project_id = ? AND ${demo ? '1=1' : 'ms.demo = 0'} GROUP BY ms.ts ORDER BY ms.ts
  `).all(projectId).map((row) => ({
    ...row,
    age_days: Math.max(0, Math.round((new Date(row.ts) - new Date(project.published_at)) / 86_400_000)),
    interaction_rate: interactionRate(row),
  }));
  return { project, samples };
}

function videoComparison(db, projectId, demo) {
  const current = projectCycles(db, projectId, demo);
  if (!current.project || !current.samples.length) return null;
  const latest = current.samples[current.samples.length - 1];
  const peer = db.prepare(`
    SELECT pr.id
    FROM projects pr JOIN posts po ON po.project_id = pr.id
    WHERE pr.business_id = ? AND pr.id <> ? AND datetime(po.published_at) < datetime(?)
      AND ${demo ? '1=1' : 'po.demo = 0'}
    GROUP BY pr.id ORDER BY MAX(po.published_at) DESC LIMIT 1
  `).get(current.project.business_id, projectId, current.project.published_at);
  if (!peer) return { target_day: latest.age_days, current: latest, peer: null, peer_project: null };
  const previous = projectCycles(db, peer.id, demo);
  return {
    target_day: latest.age_days,
    current: latest,
    peer: closestAgeSample(previous.samples, latest.age_days),
    peer_project: previous.project,
  };
}

function csvValue(value) {
  if (value == null) return '';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function metricsCsv(db, url) {
  const { rows } = metricRows(db, url);
  const headers = ['内容ID', '标题', '业务线', '平台', '账号', '浏览', '点赞', '评论', '转发', '收藏', '互动率', 'title_type', 'hook', 'topics', 'duration_bucket', 'time_slot', 'age_days', 'collected_at', 'permalink'];
  const lines = rows.map((row) => [row.project_id, row.title, row.business_id, row.platform, row.handle,
    row.views, row.likes, row.comments, row.shares, row.saves,
    row.interaction_rate == null ? null : `${(row.interaction_rate * 100).toFixed(2)}%`,
    row.title_type, row.hook, row.topics_list.join('|'), row.duration_bucket, row.time_slot,
    row.age_days, row.collected_at, row.permalink].map(csvValue).join(','));
  return `\uFEFF${headers.join(',')}\n${lines.join('\n')}\n`;
}

function collectRuns(db, url) {
  const demo = demoEnabled(url);
  return db.prepare(`SELECT * FROM collect_runs WHERE ${demo ? '1=1' : 'demo = 0'} ORDER BY started_at DESC, id DESC`).all()
    .map((row) => ({ ...row, scope_label: collectScopeLabel(db, row), results: JSON.parse(row.results_json || '[]') }));
}

function collectScopeLabel(db, run) {
  if (run.scope_type === 'all') return '全部';
  if (run.scope_type === 'business') return `业务线 · ${db.prepare('SELECT name FROM businesses WHERE id = ?').get(run.scope_value)?.name || run.scope_value}`;
  if (run.scope_type === 'account') return `账号 · ${db.prepare('SELECT handle FROM accounts WHERE id = ?').get(run.scope_value)?.handle || run.scope_value}`;
  if (run.scope_type === 'platform') return `平台 · ${run.scope_value}`;
  const project = db.prepare('SELECT title FROM projects WHERE id = ?').get(run.scope_value)
    || db.prepare('SELECT pr.title FROM posts po JOIN projects pr ON pr.id = po.project_id WHERE po.id = ?').get(run.scope_value);
  return `单条 · ${project?.title || run.scope_value}`;
}

function collectOptions(db, url) {
  const demo = demoEnabled(url);
  const type = url.searchParams.get('type') || 'all';
  if (type === 'business') return db.prepare('SELECT id AS value, name AS label FROM businesses ORDER BY id').all();
  if (type === 'platform') return db.prepare('SELECT DISTINCT platform AS value, platform AS label FROM accounts ORDER BY platform').all();
  if (type === 'account') return db.prepare('SELECT id AS value, handle AS label, platform, business_id FROM accounts ORDER BY business_id, platform, handle').all();
  if (type === 'post') return db.prepare(`
    SELECT DISTINCT pr.id AS value, pr.title AS label, pr.business_id
    FROM projects pr JOIN posts po ON po.project_id = pr.id
    WHERE ${demo ? '1=1' : 'po.demo = 0'} ORDER BY pr.title
  `).all();
  return [];
}

function accounts(db, url) {
  const demo = demoEnabled(url);
  const business = url.searchParams.get('business');
  const params = [];
  let where = '1=1';
  if (business && business !== 'all') { where += ' AND a.business_id = ?'; params.push(business); }
  const rows = db.prepare(`
    SELECT a.id, a.business_id, a.platform, a.handle, a.remote_id, a.driver, a.credential_ref,
      a.chrome_profile, a.cdp_port, a.browser_group, a.status, a.login_required, a.identity_candidate,
      a.identity_candidate_name, a.checked_at AS health_checked_at, a.credential_expires_at, a.status_message,
      (SELECT s.followers FROM account_snapshots s WHERE s.account_id = a.id AND ${demo ? '1=1' : 's.demo = 0'} ORDER BY s.ts DESC LIMIT 1) AS followers,
      (SELECT s.ts FROM account_snapshots s WHERE s.account_id = a.id AND ${demo ? '1=1' : 's.demo = 0'} ORDER BY s.ts DESC LIMIT 1) AS collected_at
    FROM accounts a WHERE ${where} ORDER BY a.business_id, a.platform, a.handle
  `).all(...params);
  const latestByAccount = new Map();
  for (const run of db.prepare(`SELECT started_at, results_json FROM collect_runs WHERE ${demo ? '1=1' : 'demo = 0'} ORDER BY started_at DESC, id DESC`).all()) {
    for (const result of JSON.parse(run.results_json || '[]')) {
      if (result.accountId && !latestByAccount.has(result.accountId)) latestByAccount.set(result.accountId, { ...result, at: run.started_at });
    }
  }
  return rows.map((row) => ({
    ...row,
    browser_shared: isSharedProfilePath(row.chrome_profile),
    browser_mode: getBrowserMode(db),
    browser_health: row.id === AI_FACEBOOK_ACCOUNT_ID ? facebookBrowserHealth(db, row.id) : null,
    last_collect_result: latestByAccount.get(row.id) || null,
  }));
}

async function api(request, response, db, key, url, context) {
  if (!isAuthorized(request.url, request.headers, key)) {
    json(response, { error: '需要本地访问口令' }, 401);
    return;
  }
  try {
    if (request.method === 'GET' && url.pathname === '/api/release-packages') {
      const business = url.searchParams.get('business') || 'ai_media';
      if (business !== 'ai_media') throw new Error('发布包导入只支持 AI 自媒体业务线');
      return json(response, await listReleasePackages(db, context.releasePackageOptions || {}));
    }
    const releasePackageMatch = /^\/api\/release-packages\/([a-f0-9]{64})(?:\/cover\/(3x4|16x9|4x3))?$/.exec(url.pathname);
    if (request.method === 'GET' && releasePackageMatch) {
      const id = releasePackageMatch[1];
      const ratio = releasePackageMatch[2];
      if (!ratio) return json(response, await releasePackageDetail(db, id, context.releasePackageOptions || {}));
      const cover = await readReleasePackageCover(db, id, ratio, context.releasePackageOptions || {});
      return send(response, 200, cover.body, {
        'Content-Type': cover.extension === '.png' ? 'image/png' : 'image/jpeg',
        'X-Content-Type-Options': 'nosniff',
      });
    }
    if (request.method === 'POST' && url.pathname === '/api/release-packages/import') {
      return json(response, await importReleasePackage(db, await readJson(request), context.releasePackageOptions || {}), 201);
    }
    if (request.method === 'GET' && url.pathname === '/api/settings/release-packages') return json(response, releasePackageSettings(db));
    if (request.method === 'PUT' && url.pathname === '/api/settings/release-packages') {
      return json(response, updateReleasePackageSettings(db, await readJson(request)));
    }
    const shortOptions = context.shortPostOptions || {};
    if (url.pathname === '/api/short-post-platforms' && request.method === 'GET') return json(response, SHORT_POST_PLATFORMS);
    if (url.pathname === '/api/short-posts/import' && request.method === 'POST') { const input=await readJson(request); return json(response,short.parseImport(input.text,input.name)); }
    if (url.pathname === '/api/short-posts') {
      if(request.method === 'GET') return json(response,short.listShortPosts(db,demoEnabled(url)));
      if(request.method === 'POST') return json(response,short.createShortPost(db,await readJson(request)),201);
    }
    const shortMatch=/^\/api\/short-posts\/([a-f0-9]{32})(?:\/(.*))?$/.exec(url.pathname);
    if(shortMatch) {
      const id=shortMatch[1], action=shortMatch[2] || '';
      if(!action) {
        if(request.method==='GET') return json(response,short.getShortPost(db,id));
        if(request.method==='PUT') return json(response,short.updateShortPost(db,id,await readJson(request)));
        if(request.method==='DELETE') return json(response,short.deleteShortPost(db,id,shortOptions));
      }
      if(action==='images' && request.method==='POST') {
        const chunks=[]; let size=0; for await(const chunk of request) { size+=chunk.length; if(size>20*1024*1024) throw new Error('图片超过 20MB'); chunks.push(chunk); }
        let name; try { name=decodeURIComponent(String(request.headers['x-file-name'] || '')); } catch { const e=new Error('图片文件名编码无效'); e.status=400; throw e; }
        return json(response,short.addImage(db,id,name,Buffer.concat(chunks),shortOptions),201);
      }
      if(action.startsWith('images/') && request.method==='GET') {
        const name=decodeURIComponent(action.slice(7)); const post=short.getShortPost(db,id);
        if(!post.images.includes(name)) throw new Error('图片不存在');
        const path=short.imagePath(id,name,shortOptions); const mime={'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp'}[extname(path).toLowerCase()];
        return send(response,200,readFileSync(path),{'Content-Type':mime,'X-Content-Type-Options':'nosniff','Cache-Control':'no-store'});
      }
      if(action==='images/order' && request.method==='PUT') return json(response,short.orderImages(db,id,(await readJson(request)).images));
      if(action.startsWith('images/') && request.method==='DELETE') return json(response,short.removeImage(db,id,decodeURIComponent(action.slice(7)),shortOptions));
      if(action==='preflight' && request.method==='POST') return json(response,short.preflight(short.getShortPost(db,id),{...shortOptions,checkFiles:true}));
      if(action==='batch-fill' && request.method==='POST') return json(response,await runShortPostBatch(db,id,(await readJson(request)).targets,shortOptions));
      if(action==='posts' && request.method==='POST') return json(response,short.confirmPost(db,id,await readJson(request)),201);
      if(action==='clear-unknown' && request.method==='POST') return json(response,short.clearUnknown(db,id,await readJson(request)));
    }
    if (request.method === 'GET' && url.pathname === '/api/articles') {
      const accountId = url.searchParams.get('account') || ARTICLE_ACCOUNT_ID;
      if (![ARTICLE_ACCOUNT_ID, ZHIHU_ARTICLE_ACCOUNT_ID].includes(accountId)) throw new Error('文章账号不匹配');
      const sourceDir = articleSourceDir(db, context.articleOptions || {});
      return json(response, listArticles({ sourceDir }).map((article) => publicArticle(article, db)));
    }
    if (request.method === 'GET' && url.pathname === '/api/article-platforms') return json(response, ARTICLE_BATCH_PLATFORMS);
    const clearArticleUnknownMatch = /^\/api\/articles\/([a-f0-9]{64})\/clear-unknown$/.exec(url.pathname);
    if (request.method === 'POST' && clearArticleUnknownMatch) {
      const input = await readJson(request);
      if (input.confirmed !== true) throw new Error('请先核实平台草稿');
      findArticle(clearArticleUnknownMatch[1], { sourceDir: articleSourceDir(db, context.articleOptions || {}) });
      return json(response, clearUnknownArticleTask(db, clearArticleUnknownMatch[1], input.platform));
    }
    const allowArticleRefillMatch = /^\/api\/articles\/([a-f0-9]{64})\/allow-refill$/.exec(url.pathname);
    if (request.method === 'POST' && allowArticleRefillMatch) {
      const input = await readJson(request);
      if (input.confirmed !== true) throw new Error('请先确认重新填写');
      const article = findArticle(allowArticleRefillMatch[1], { sourceDir: articleSourceDir(db, context.articleOptions || {}) });
      return json(response, allowArticleRefill(db, article, input.platform));
    }
    const articleBatchMatch = /^\/api\/articles\/([a-f0-9]{64})\/batch-fill$/.exec(url.pathname);
    if (request.method === 'POST' && articleBatchMatch) {
      const articleId = articleBatchMatch[1]; const input = await readJson(request);
      findArticle(articleId, { sourceDir: articleSourceDir(db, context.articleOptions || {}) });
      return json(response, await runArticleBatch({ articleId, targets: input.targets,
        getStatus: (platform, accountId) => {
          const post = db.prepare('SELECT state FROM article_posts WHERE article_id=? AND platform=? AND account_id=?').get(articleId, platform, accountId);
          if (post?.state) return post.state;
          return db.prepare('SELECT state FROM article_fill_tasks WHERE article_id=? AND platform=? AND account_id=? ORDER BY id DESC LIMIT 1').get(articleId, platform, accountId)?.state || null;
        },
        run: (platform, fields) => platform === 'csdn'
          ? startCsdnArticleFill(db, articleId, fields, context.articleOptions || {})
          : platform === 'wechat_mp'
          ? startArticleFill(db, articleId, fields, context.articleOptions || {})
          : startZhihuArticleFill(db, articleId, fields, context.articleOptions || {}),
      }));
    }
    const zhihuArticleMatch = /^\/api\/articles\/([a-f0-9]{64})\/zhihu(?:-(preview)|\/(preflight|fill))$/.exec(url.pathname);
    if (zhihuArticleMatch) {
      const articleId = zhihuArticleMatch[1]; const action = zhihuArticleMatch[2] ? 'preview' : zhihuArticleMatch[3];
      const article = findArticle(articleId, { sourceDir: articleSourceDir(db, context.articleOptions || {}) });
      if (request.method === 'GET' && action === 'preview') return send(response, 200, readZhihuPreview(article).html, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': 'sandbox', 'X-Content-Type-Options': 'nosniff' });
      if (request.method === 'POST' && action === 'preflight') return json(response, zhihuArticlePreflight(article, await readJson(request), db.prepare('SELECT * FROM accounts WHERE id=?').get(ZHIHU_ARTICLE_ACCOUNT_ID), getArticlePublishDefaults(db, ZHIHU_ARTICLE_ACCOUNT_ID)));
      if (request.method === 'POST' && action === 'fill') return json(response, await startZhihuArticleFill(db, articleId, await readJson(request), context.articleOptions || {}));
    }
    const articlePostMatch = /^\/api\/articles\/([a-f0-9]{64})\/posts$/.exec(url.pathname);
    if (request.method === 'POST' && articlePostMatch) return json(response, confirmArticlePost(db, articlePostMatch[1], await readJson(request)), 201);
    const articleActionMatch = /^\/api\/articles\/([a-f0-9]{64})\/(preview|cover|preflight|fill)$/.exec(url.pathname);
    if (articleActionMatch) {
      const articleId = articleActionMatch[1];
      const action = articleActionMatch[2];
      const sourceDir = articleSourceDir(db, context.articleOptions || {});
      const article = findArticle(articleId, { sourceDir });
      if (request.method === 'GET' && action === 'preview') return send(response, 200, readArticlePreview(article), {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': 'sandbox',
        'X-Content-Type-Options': 'nosniff',
      });
      if (request.method === 'GET' && action === 'cover') {
        const cover = readArticleCover(article);
        const contentType = cover.extension === '.png' ? 'image/png' : 'image/jpeg';
        return send(response, 200, cover.body, { 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff' });
      }
      if (request.method === 'POST' && action === 'preflight') {
        const account = db.prepare('SELECT * FROM accounts WHERE id=?').get(ARTICLE_ACCOUNT_ID);
        return json(response, articlePreflight(article, await readJson(request), account));
      }
      if (request.method === 'POST' && action === 'fill') {
        return json(response, await startArticleFill(db, articleId, await readJson(request), context.articleOptions || {}));
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/article-fill-task') {
      const accountId = url.searchParams.get('account') || ARTICLE_ACCOUNT_ID;
      if (![ARTICLE_ACCOUNT_ID, ZHIHU_ARTICLE_ACCOUNT_ID].includes(accountId)) throw new Error('文章账号不匹配');
      return json(response, latestArticleFillTask(db, accountId));
    }
    if (request.method === 'GET' && url.pathname === '/api/settings/wechat-article') return json(response, getArticlePublishDefaults(db));
    if (request.method === 'PUT' && url.pathname === '/api/settings/wechat-article') return json(response, updateArticlePublishDefaults(db, await readJson(request)));
    if (request.method === 'GET' && url.pathname === '/api/settings/zhihu-article') return json(response, getArticlePublishDefaults(db, ZHIHU_ARTICLE_ACCOUNT_ID));
    if (request.method === 'PUT' && url.pathname === '/api/settings/zhihu-article') return json(response, updateZhihuPublishDefaults(db, await readJson(request)));
    if (request.method === 'GET' && url.pathname === '/api/summary') return json(response, summary(db, url));
    if (request.method === 'GET' && url.pathname === '/api/calendar') return json(response, calendar(db, url));
    if (request.method === 'GET' && url.pathname === '/api/assets') return json(response, assets(db, url));
    const assetMatch = /^\/api\/assets\/(\d+)$/.exec(url.pathname);
    if (request.method === 'GET' && assetMatch) {
      const detail = assetDetail(db, Number(assetMatch[1]), demoEnabled(url));
      return detail ? json(response, detail) : json(response, { error: '档案不存在' }, 404);
    }
    const assetCopyMatch = /^\/api\/assets\/(\d+)\/video-copy$/.exec(url.pathname);
    if (request.method === 'GET' && assetCopyMatch) {
      const asset = db.prepare('SELECT path FROM assets WHERE id = ?').get(Number(assetCopyMatch[1]));
      if (!asset) return json(response, { error: '档案不存在' }, 404);
      return json(response, discoverVideoCopy(asset.path));
    }
    if (request.method === 'GET' && url.pathname === '/api/metrics') return json(response, metricRows(db, url));
    if (request.method === 'GET' && url.pathname === '/api/metrics/export.csv') {
      return send(response, 200, metricsCsv(db, url), {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="publish-hub-metrics.csv"',
      });
    }
    const projectTagsMatch = /^\/api\/projects\/([^/]+)\/tags$/.exec(url.pathname);
    if (projectTagsMatch) {
      const projectId = decodeURIComponent(projectTagsMatch[1]);
      if (request.method === 'GET') return json(response, getProjectTags(db, projectId));
      if (request.method === 'PUT') return json(response, putProjectTags(db, projectId, await readJson(request)));
    }
    const projectReviewMatch = /^\/api\/projects\/([^/]+)\/review$/.exec(url.pathname);
    if (projectReviewMatch) {
      const projectId = decodeURIComponent(projectReviewMatch[1]);
      if (request.method === 'GET') return json(response, getProjectReview(db, projectId));
      if (request.method === 'PUT') return json(response, putProjectReview(db, projectId, await readJson(request)));
    }
    if (request.method === 'GET' && url.pathname === '/api/business-notes') {
      return json(response, listBusinessNotes(db, url.searchParams.get('business')));
    }
    const businessNoteMatch = /^\/api\/business-notes\/(\d+)\/done$/.exec(url.pathname);
    if (request.method === 'POST' && businessNoteMatch) return json(response, markBusinessNoteDone(db, Number(businessNoteMatch[1])));

    if (request.method === 'GET' && url.pathname === '/api/weekly-reports') {
      return json(response, listWeeklyReports(db, {
        businessId: url.searchParams.get('business') || 'all',
        demo: demoEnabled(url),
        weekStart: url.searchParams.get('week_start'),
      }));
    }
    if (request.method === 'GET' && url.pathname === '/api/weekly-report-weeks') {
      return json(response, availableWeeklyWeeks(db, { businessId: url.searchParams.get('business') || 'all', demo: demoEnabled(url) }));
    }
    if (request.method === 'POST' && url.pathname === '/api/weekly-reports/generate') {
      const body = await readJson(request);
      return json(response, generateWeeklyReport(db, {
        weekStart: body.week_start || weekStartFor(new Date(), -1),
        businessId: body.business_id || 'all', demo: Boolean(body.demo), trigger: 'manual',
      }), 201);
    }
    const weeklyExportMatch = /^\/api\/weekly-reports\/(\d+)\/export\.(md|csv)$/.exec(url.pathname);
    if (request.method === 'GET' && weeklyExportMatch) {
      const report = getWeeklyReport(db, Number(weeklyExportMatch[1]));
      const format = weeklyExportMatch[2];
      const body = format === 'md' ? weeklyReportMarkdown(report) : weeklyReportCsv(report);
      return send(response, 200, body, {
        'Content-Type': format === 'md' ? 'text/markdown; charset=utf-8' : 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="weekly-${report.week_start}.${format}"`,
      });
    }
    const weeklyActionMatch = /^\/api\/weekly-reports\/(\d+)(?:\/(findings|read|feishu-preview|send-feishu))?$/.exec(url.pathname);
    if (weeklyActionMatch) {
      const reportId = Number(weeklyActionMatch[1]);
      const action = weeklyActionMatch[2];
      if (request.method === 'GET' && !action) return json(response, getWeeklyReport(db, reportId));
      if (request.method === 'PUT' && action === 'findings') return json(response, editWeeklyFindings(db, reportId, await readJson(request)));
      if (request.method === 'POST' && action === 'read') return json(response, markWeeklyReportRead(db, reportId));
      if (request.method === 'POST' && action === 'feishu-preview') return json(response, buildWeeklyFeishuCard(getWeeklyReport(db, reportId), { localUrl: context.localUrl }));
      if (request.method === 'POST' && action === 'send-feishu') {
        const body = await readJson(request);
        if (body.confirmed !== true) throw new Error('请先预览并确认飞书卡片');
        return json(response, await sendWeeklyReportToFeishu(db, getWeeklyReport(db, reportId), {
          ...(context.notificationOptions || {}), localUrl: context.localUrl,
        }));
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/collect') {
      const body = await readJson(request);
      const scope = body.scope || { type: 'all' };
      const result = createCollectRun(db, scope, {
        trigger: 'manual', demo: Boolean(body.demo), force: Boolean(body.force),
      });
      if (!result.duplicate && body.demo) result.mockResults = runMockCollector(db, scope);
      if (!result.duplicate && !body.demo) {
        const executed = await executeCollectRun(db, result.runId, scope, { ...(context.collectorOptions || {}), trigger: 'manual' });
        Object.assign(result, executed);
      }
      return json(response, result, result.duplicate ? 409 : 201);
    }
    if (request.method === 'GET' && url.pathname === '/api/collect-options') return json(response, collectOptions(db, url));
    if (request.method === 'GET' && url.pathname === '/api/collect-preview') {
      const scope = { type: url.searchParams.get('type') || 'all', value: url.searchParams.get('value') || null };
      return json(response, collectPreview(db, scope, demoEnabled(url)));
    }
    if (request.method === 'GET' && url.pathname === '/api/collect-runs') return json(response, collectRuns(db, url));
    if (request.method === 'GET' && url.pathname === '/api/accounts') return json(response, accounts(db, url));
    if (request.method === 'GET' && url.pathname === '/api/settings/browser-mode') return json(response, { mode: getBrowserMode(db), groups: summarizeBrowserGroups(db) });
    if (request.method === 'PUT' && url.pathname === '/api/settings/browser-mode') { const body = await readJson(request); return json(response, setBrowserMode(db, body.mode, { root: context.profileRoot || ROOT })); }
    if (request.method === 'POST' && url.pathname === '/api/accounts/group-login') { const body = await readJson(request); return json(response, await openGroupLoginTabs(db, body.businessId, { ...(context.browserOptions || {}), accountIds: body.accountIds })); }
    if (request.method === 'POST' && url.pathname === '/api/accounts/group-check') { const body = await readJson(request); return json(response, await batchCheckGroupAccounts(db, body.businessId, { ...(context.browserOptions || {}), accountIds: body.accountIds })); }

    if (request.method === 'GET' && url.pathname === '/api/editor-options') {
      return json(response, listEditorData(db, url.searchParams.get('business') || 'trade'));
    }
    const editorProjectMatch = /^\/api\/editor-project\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && editorProjectMatch) return json(response, getProjectEditor(db, decodeURIComponent(editorProjectMatch[1])));
    if (request.method === 'POST' && url.pathname === '/api/projects') return json(response, createProject(db, await readJson(request)), 201);
    if (request.method === 'GET' && url.pathname === '/api/queue') return json(response, listQueue(db, url.searchParams.get('business') || 'all'));
    const jobMatch = /^\/api\/jobs\/(\d+)(?:\/(reopen|preflight|approve|handoff|reveal|external-ref|sync|unknown-reviewed|fill|focus|published|api-upload|api-upload-cover))?$/.exec(url.pathname);
    if (jobMatch) {
      const jobId = Number(jobMatch[1]);
      const action = jobMatch[2];
      if (request.method === 'POST' && action === 'reopen') return json(response, reopenForPreflight(db, jobId, (await readJson(request)).state));
      if (request.method === 'PUT' && !action) return json(response, updateJobDraft(db, jobId, await readJson(request)));
      if (request.method === 'POST' && action === 'preflight') return json(response, await runPreflight(db, jobId, context.preflightOptions || {}));
      if (request.method === 'POST' && action === 'approve') {
        const body = await readJson(request);
        const result = approveJob(db, jobId, body);
        return json(response, result);
      }
      if (request.method === 'POST' && action === 'handoff') return json(response, generateHandoff(db, jobId, context.handoffOptions || {}), 201);
      if (request.method === 'POST' && action === 'reveal') return json(response, revealHandoff(db, jobId, context.openRunner));
      if (request.method === 'POST' && action === 'external-ref') return json(response, setExternalRef(db, jobId, (await readJson(request)).externalRef));
      if (request.method === 'POST' && action === 'sync') {
        const apiAccount = db.prepare('SELECT account_id FROM jobs WHERE id = ?').get(jobId)?.account_id;
        if (apiAccount === AI_FACEBOOK_ACCOUNT_ID) return json(response, await syncFacebookUpload(db, jobId, context.facebookOptions || {}));
        return json(response, syncJobResult(db, jobId, { ...(context.syncOptions || {}), ...(await readJson(request)) }));
      }
      if (request.method === 'POST' && action === 'unknown-reviewed') return json(response, markUnknownReviewed(db, jobId, (await readJson(request)).note));
      if (request.method === 'POST' && action === 'fill') return json(response, await fillApprovedJob(db, jobId, context.browserOptions || {}));
      if (request.method === 'POST' && action === 'focus') return json(response, await focusFilledJob(jobId, context.browserOptions || {}));
      if (request.method === 'POST' && action === 'published') return json(response, await syncPublishedJob(db, jobId, await readJson(request), context.browserOptions || {}));
      if (request.method === 'POST' && action === 'api-upload') return json(response, await uploadFacebookJob(db, jobId, await readJson(request), context.facebookOptions || {}));
      if (request.method === 'GET' && action === 'api-upload-cover') {
        const cover = facebookCover(db, jobId);
        return send(response, 200, cover.body, { 'Content-Type': cover.contentType, 'X-Content-Type-Options': 'nosniff' });
      }
    }
    const accountActionMatch = /^\/api\/accounts\/([^/]+)\/(check|login|bind|browser-check|browser-login)$/.exec(url.pathname);
    if (request.method === 'POST' && accountActionMatch) {
      const accountId = decodeURIComponent(accountActionMatch[1]);
      const action = accountActionMatch[2];
      const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
      if (!account) throw new Error('账号不存在');
      if (account.id === AI_FACEBOOK_ACCOUNT_ID && action === 'browser-check') {
        return json(response, await facebookBrowserAccountAction(db, accountId, context.browserOptions || {}));
      }
      if (account.id === AI_FACEBOOK_ACCOUNT_ID && action === 'browser-login') {
        return json(response, await facebookBrowserAccountAction(db, accountId, { ...(context.browserOptions || {}), login: true }));
      }
      if (account.id === AI_FACEBOOK_ACCOUNT_ID && account.driver === 'api') {
        if (action === 'bind') {
          const input = await readJson(request);
          const manual = account.status === 'needs_reauth' && String(account.status_message || '').includes('Meta 不提供主页 tasks 字段');
          if (manual && input.confirmCreateContent !== true) throw new Error('请先人工确认该主页具有 CREATE_CONTENT 权限');
          if (!manual && account.status !== 'configured') throw new Error('Facebook 发布权限未确认，不能绑定');
          const result = confirmIdentityBinding(db, accountId, input.remoteId);
          if (manual) {
            db.prepare('UPDATE accounts SET status_message = ? WHERE id = ?').run(FACEBOOK_MANUAL_PERMISSION, accountId);
            db.prepare("INSERT INTO logs (business_id,action,actor,detail) VALUES ('ai_media','facebook.permission.confirmed','local-user',?)").run(JSON.stringify({ accountId, pageId: input.remoteId, permission: 'CREATE_CONTENT', source: '用户核对 me/accounts' }));
          }
          return json(response, result);
        }
        if (action !== 'check') throw new Error('Facebook API 账号不使用浏览器登录');
        return json(response, await checkFacebookAccount(db, accountId, context.facebookOptions || {}));
      }
      if (account.driver === 'browser') {
        if (action === 'bind') return json(response, confirmIdentityBinding(db, accountId, (await readJson(request)).remoteId));
        return json(response, await healthCheckAccount(db, accountId, { ...(context.browserOptions || {}), login: action === 'login' }));
      }
      if (action !== 'check') throw new Error('该账号不使用浏览器登录');
      const result = await runRegisteredCollectors(db, { type: 'account', value: accountId }, {
        ...(context.collectorOptions || {}), accountOnly: true, trigger: 'manual',
      });
      return json(response, result);
    }
    if (request.method === 'GET' && url.pathname === '/api/settings/weekly-collect') return json(response, weeklySettings(db));
    if (request.method === 'PUT' && url.pathname === '/api/settings/weekly-collect') return json(response, updateWeeklySettings(db, await readJson(request)));
    if (request.method === 'GET' && url.pathname === '/api/settings/weekly-notification') return json(response, weeklyNotificationSettings(db));
    if (request.method === 'PUT' && url.pathname === '/api/settings/weekly-notification') {
      return json(response, configureWeeklyNotification(db, await readJson(request), context.notificationOptions || {}));
    }
    if (request.method === 'GET' && url.pathname === '/api/settings/ai-copy') {
      return json(response, {
        ...aiCopySettings(db),
        rules: Object.fromEntries(['ai_media', 'trade', 'drama'].map((id) => {
          const state = copyRuleState(id, context.aiOptions || {});
          return [id, { status: state.status, enabled: state.enabled, message: state.message }];
        })),
      });
    }
    if (request.method === 'PUT' && url.pathname === '/api/settings/ai-copy') {
      return json(response, await updateAiCopySettings(db, await readJson(request), context.aiOptions || {}));
    }
    if (request.method === 'POST' && url.pathname === '/api/ai/copy') {
      return json(response, await generatePlatformCopy(db, await readJson(request), context.aiOptions || {}));
    }
    return json(response, { error: '接口不存在' }, 404);
  } catch (error) {
    return json(response, { error: error.message }, error.status || (/共享浏览器正忙|已有填写任务进行中|当前有浏览器任务正在进行/.test(error.message) ? 409 : 400));
  }
}

function staticFile(request, response, url, dist = DIST) {
  if (!existsSync(dist)) return send(response, 503, '前端尚未构建，请先运行 npm run build');
  const requested = url.pathname === '/' ? 'index.html' : normalize(decodeURIComponent(url.pathname)).replace(/^[/\\]+/, '');
  let path = resolve(dist, requested);
  if (!path.startsWith(`${resolve(dist)}/`)) return send(response, 403, '禁止访问');
  if (!existsSync(path) || !statSync(path).isFile()) path = join(dist, 'index.html');
  const content = readFileSync(path);
  send(response, 200, content, {
    'Content-Type': CONTENT_TYPES[extname(path)] || 'application/octet-stream',
    'Cache-Control': extname(path) === '.html' ? 'no-store' : 'public, max-age=31536000, immutable',
    // 默认仅允许同源嵌入（可通过 PUBHUB_FRAME_ANCESTORS 按需放行本地父应用）；页面地址带口令，不外传来源地址。
    'Content-Security-Policy': FRAME_ANCESTORS,
    'Referrer-Policy': 'no-referrer',
  });
}
export const FRAME_ANCESTORS = process.env.PUBHUB_FRAME_ANCESTORS || "frame-ancestors 'self'";

export function createPublishHubServer({ db = openDatabase(), key = getOrCreateLocalKey(), dist = DIST, ...options } = {}) {
  syncAccounts(db, options.accountsPath);
  applyBrowserProfiles(db, { root: options.profileRoot || ROOT });
  ensureArticleDefaults(db);
  recoverInterruptedFills(db);
  db.prepare("UPDATE short_post_fill_tasks SET state='unknown',failure_reason='服务中断，请核实平台状态',updated_at=CURRENT_TIMESTAMP WHERE state='uploading'").run();
  recoverInterruptedApiUploads(db);
  recoverInterruptedArticleFills(db);
  const context = { ...options };
  const scheduler = context.schedulerOptions || {};
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, `http://${HOST}:${PORT}`);
    if (url.pathname.startsWith('/api/')) return api(request, response, db, key, url, context);
    return staticFile(request, response, url, dist);
  });
  server.on('close', () => {
    if (server.weeklyTimer) (scheduler.clearInterval || clearInterval)(server.weeklyTimer);
  });
  server.runWeeklySchedulerTick = () => {
    const tickNow = (scheduler.now || (() => new Date()))();
    try {
      const run = (scheduler.runWeeklyTick || runWeeklyTick)(db, tickNow);
      if (run && !run.duplicate) Promise.resolve((scheduler.executeCollectRun || executeCollectRun)(
        db, run.runId, { type: 'all', value: null }, { ...(context.collectorOptions || {}), trigger: 'weekly' },
      ))
        .catch((error) => console.error('每周采集执行失败：', error.message))
        // 采集部分或全部失败也重新生成，周报会如实标出缺数据。
        .then(() => (scheduler.generatePreviousWeekReports || generatePreviousWeekReports)(db, (scheduler.now || (() => new Date()))()))
        .catch((error) => console.error('周报生成失败：', error.message));
      return run;
    } catch (error) {
      console.error('每周采集调度失败：', error.message);
      return null;
    }
  };
  server.startWeeklyScheduler = () => {
    if (server.weeklyTimer) return;
    server.runWeeklySchedulerTick();
    server.weeklyTimer = (scheduler.setInterval || setInterval)(server.runWeeklySchedulerTick, 60_000);
    server.weeklyTimer.unref?.();
  };
  return server;
}

export function listen({ port = PORT, ...serverOptions } = {}) {
  const server = createPublishHubServer(serverOptions);
  server.listen(port, HOST, () => {
    server.startWeeklyScheduler();
    console.log(`统一发布工作台已启动：http://${HOST}:${port}/?key=<data/config.local.json 中的 localKey>`);
  });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) listen();
