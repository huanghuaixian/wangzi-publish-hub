import { durationBucket, timeSlot } from './analysis.mjs';

const METRICS = ['views', 'likes', 'comments', 'shares', 'saves'];
const INTERACTIONS = ['likes', 'comments', 'shares', 'saves'];

export function localDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function localMidnight(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  if (!match) throw new Error('周起始日期无效');
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
}

export function weekStartFor(value = new Date(), offset = 0) {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7) + offset * 7);
  return localDate(date);
}

export function weekBounds(weekStart) {
  const start = localMidnight(weekStart);
  if (start.getDay() !== 1) throw new Error('周起始日期必须是周一');
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  return { start, end, startIso: start.toISOString(), endIso: end.toISOString() };
}

// 每周自动采集在周界之后才运行（默认周一 10:00），所以「截至某个周界」的数据取周界后 48 小时内
// 第一次完成的每周采集；48 小时内没有就取周界 + 48 小时；任何情况下都不超过当前时间。
// 本周末与上周末用同一规则，相邻两周的差值首尾相接。
export function sampleCutoff(db, boundary, demo, now = new Date()) {
  const limit = new Date(boundary.getTime() + 48 * 3600 * 1000);
  const run = db.prepare(`
    SELECT finished_at FROM collect_runs
    WHERE trigger IN ('weekly', 'demo') AND demo = ? AND status IN ('completed', 'partial') AND finished_at IS NOT NULL
      AND datetime(finished_at) >= datetime(?) AND datetime(finished_at) <= datetime(?)
    ORDER BY datetime(finished_at) LIMIT 1
  `).get(demo ? 1 : 0, boundary.toISOString(), limit.toISOString());
  let cutoff = run ? new Date(new Date(run.finished_at).getTime() + 1000) : limit;
  if (cutoff > now) cutoff = new Date(now);
  return cutoff.toISOString();
}

function previousWeek(weekStart) {
  const date = localMidnight(weekStart);
  date.setDate(date.getDate() - 7);
  return localDate(date);
}

function parseTopics(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rate(row) {
  if (row.views == null || row.views === 0) return null;
  return INTERACTIONS.reduce((sum, key) => sum + (row[key] ?? 0), 0) / row.views;
}

function sumNullable(current, value) {
  return value == null ? current : (current ?? 0) + value;
}

function latestMetric(db, postId, cutoff, demo) {
  return db.prepare(`
    SELECT * FROM metric_samples
    WHERE post_id = ? AND demo = ? AND datetime(ts) < datetime(?)
    ORDER BY datetime(ts) DESC, id DESC LIMIT 1
  `).get(postId, demo ? 1 : 0, cutoff);
}

function latestFollower(db, accountId, cutoff, demo, lowerBound = null) {
  const lowerSql = lowerBound ? 'AND datetime(ts) >= datetime(?)' : '';
  const params = lowerBound ? [accountId, demo ? 1 : 0, lowerBound, cutoff] : [accountId, demo ? 1 : 0, cutoff];
  return db.prepare(`
    SELECT * FROM account_snapshots
    WHERE account_id = ? AND demo = ? ${lowerSql} AND datetime(ts) < datetime(?)
    ORDER BY datetime(ts) DESC, id DESC LIMIT 1
  `).get(...params);
}

function postRows(db, businessId, demo, endIso) {
  const params = [demo ? 1 : 0, endIso];
  let businessSql = '';
  if (businessId !== 'all') { businessSql = 'AND pr.business_id = ?'; params.push(businessId); }
  return db.prepare(`
    SELECT po.*, pr.title, pr.business_id, ast.duration, ac.handle,
      pt.title_type, pt.hook, pt.topics
    FROM posts po
    JOIN projects pr ON pr.id = po.project_id
    LEFT JOIN assets ast ON ast.id = pr.asset_id
    LEFT JOIN accounts ac ON ac.id = po.account_id
    LEFT JOIN project_tags pt ON pt.project_id = pr.id
    WHERE po.demo = ? AND po.published_at IS NOT NULL
      AND datetime(po.published_at) < datetime(?) ${businessSql}
    ORDER BY datetime(po.published_at), po.id
  `).all(...params);
}

// 周报差值口径：周末前最新点减周初前最新点；本周新发基线为 0；旧帖缺周初点时整条记缺数据。
// 单个指标为 NULL 时保留缺失，既不补点也不按 0 计算；平台修正产生的负数原样保留。
function calculateDeltas(db, posts, bounds, demo) {
  const totals = Object.fromEntries(METRICS.map((key) => [key, null]));
  const detail = [];
  let missingPosts = 0;
  let measuredPosts = 0;
  let negativePosts = 0;
  let dataCutoff = null;
  for (const post of posts) {
    const current = latestMetric(db, post.id, bounds.endSampleIso, demo);
    const isNew = new Date(post.published_at) >= bounds.start;
    const previous = isNew ? null : latestMetric(db, post.id, bounds.startSampleIso, demo);
    if (!current || (!isNew && !previous)) {
      missingPosts += 1;
      detail.push({ post_id: post.id, project_id: post.project_id, missing: true, reason: !current ? '缺本周采集点' : '缺上周采集点' });
      continue;
    }
    measuredPosts += 1;
    if (!dataCutoff || current.ts > dataCutoff) dataCutoff = current.ts;
    const deltas = {};
    let negative = false;
    for (const key of METRICS) {
      const currentValue = current[key];
      const previousValue = isNew ? 0 : previous[key];
      deltas[key] = currentValue == null || previousValue == null ? null : currentValue - previousValue;
      if (deltas[key] < 0) negative = true;
      totals[key] = sumNullable(totals[key], deltas[key]);
    }
    if (negative) negativePosts += 1;
    detail.push({ post_id: post.id, project_id: post.project_id, missing: false, is_new: isNew, ...deltas, negative });
  }
  const interactions = INTERACTIONS.reduce((sum, key) => sumNullable(sum, totals[key]), null);
  return {
    ...totals,
    interactions,
    interaction_rate: totals.views == null || totals.views === 0 || interactions == null ? null : interactions / totals.views,
    post_count: posts.length,
    measured_posts: measuredPosts,
    missing_posts: missingPosts,
    missing_ratio: posts.length ? missingPosts / posts.length : 0,
    negative_posts: negativePosts,
    data_cutoff: dataCutoff,
    detail,
  };
}

function followerData(db, businessId, demo, bounds) {
  const params = [];
  let where = demo
    ? 'EXISTS (SELECT 1 FROM account_snapshots sx WHERE sx.account_id = accounts.id AND sx.demo = 1)'
    : 'accounts.demo = 0';
  if (businessId !== 'all') { where += ' AND business_id = ?'; params.push(businessId); }
  const accounts = db.prepare(`SELECT id, business_id, platform, handle FROM accounts WHERE ${where} ORDER BY business_id, platform, handle`).all(...params);
  let net = null;
  let missing = 0;
  let dataCutoff = null;
  const rows = [];
  for (const account of accounts) {
    const current = latestFollower(db, account.id, bounds.endSampleIso, demo);
    const previous = latestFollower(db, account.id, bounds.startSampleIso, demo);
    const change = current?.followers == null || previous?.followers == null ? null : current.followers - previous.followers;
    if (change == null) missing += 1;
    else net = (net ?? 0) + change;
    if (current?.ts && (!dataCutoff || current.ts > dataCutoff)) dataCutoff = current.ts;
    rows.push({ ...account, current: current?.followers ?? null, previous: previous?.followers ?? null, change });
  }
  const series = accounts.map((account) => {
    const points = [];
    for (let index = -7; index <= 0; index += 1) {
      const pointStart = new Date(bounds.start);
      pointStart.setDate(pointStart.getDate() + index * 7);
      const pointEnd = new Date(pointStart);
      pointEnd.setDate(pointEnd.getDate() + 7);
      const snapshot = latestFollower(db, account.id, sampleCutoff(db, pointEnd, demo, bounds.now), demo, sampleCutoff(db, pointStart, demo, bounds.now));
      points.push({ week_start: localDate(pointStart), followers: snapshot?.followers ?? null, ts: snapshot?.ts ?? null });
    }
    return { ...account, points };
  });
  return { net, missing_accounts: missing, account_count: accounts.length, rows, series, data_cutoff: dataCutoff };
}

function aggregatePublishedVideos(db, posts, bounds, demo) {
  const published = posts.filter((post) => new Date(post.published_at) >= bounds.start);
  const groups = new Map();
  for (const post of published) {
    const current = latestMetric(db, post.id, bounds.endSampleIso, demo);
    const item = groups.get(post.project_id) || {
      project_id: post.project_id, title: post.title, business_id: post.business_id,
      published_at: post.published_at, platforms: [], views: null, likes: null,
      comments: null, shares: null, saves: null, title_type: post.title_type,
      hook: post.hook, topics: parseTopics(post.topics), duration_bucket: durationBucket(post.duration),
      time_slot: timeSlot(post.published_at), permalink: post.permalink || null, collected_at: null,
    };
    if (!item.platforms.includes(post.platform)) item.platforms.push(post.platform);
    if (new Date(post.published_at) < new Date(item.published_at)) item.published_at = post.published_at;
    if (!item.permalink && post.permalink) item.permalink = post.permalink;
    if (current) {
      for (const key of METRICS) item[key] = sumNullable(item[key], current[key]);
      if (!item.collected_at || current.ts > item.collected_at) item.collected_at = current.ts;
    }
    groups.set(post.project_id, item);
  }
  for (const item of groups.values()) {
    item.interaction_rate = rate(item);
    // 天数按数据截止时间算（周结束后那次每周采集），与指标取点一致。
    item.age_days = Math.max(0, Math.floor((new Date(bounds.endSampleIso).getTime() - new Date(item.published_at).getTime()) / 86_400_000));
    item.review = db.prepare('SELECT 1 FROM reviews WHERE project_id = ?').get(item.project_id) ? 'written' : 'pending';
    item.peer = peerComparison(db, item, demo, bounds.endSampleIso);
  }
  return [...groups.values()].sort((left, right) => (right.interaction_rate ?? -1) - (left.interaction_rate ?? -1) || (right.views ?? -1) - (left.views ?? -1));
}

function peerComparison(db, video, demo, cutoff) {
  const peer = db.prepare(`
    SELECT pr.id, pr.title, MAX(po.published_at) AS published_at
    FROM projects pr JOIN posts po ON po.project_id = pr.id
    WHERE pr.business_id = ? AND pr.id <> ? AND po.demo = ?
      AND datetime(po.published_at) < datetime(?)
    GROUP BY pr.id ORDER BY datetime(MAX(po.published_at)) DESC LIMIT 1
  `).get(video.business_id, video.project_id, demo ? 1 : 0, video.published_at);
  if (!peer) return { label: '首条，无对比', views_change: null };
  const peerPosts = db.prepare('SELECT id, published_at FROM posts WHERE project_id = ? AND demo = ?').all(peer.id, demo ? 1 : 0);
  let peerViews = null;
  const actualDays = [];
  for (const post of peerPosts) {
    const samples = db.prepare(`SELECT * FROM metric_samples WHERE post_id = ? AND demo = ? AND datetime(ts) < datetime(?)`).all(post.id, demo ? 1 : 0, cutoff);
    if (!samples.length) continue;
    const selected = samples.map((sample) => ({ ...sample, age_days: Math.max(0, Math.round((new Date(sample.ts) - new Date(post.published_at)) / 86_400_000)) }))
      .sort((left, right) => Math.abs(left.age_days - video.age_days) - Math.abs(right.age_days - video.age_days) || left.age_days - right.age_days)[0];
    peerViews = sumNullable(peerViews, selected.views);
    actualDays.push(selected.age_days);
  }
  const change = video.views == null || peerViews == null || peerViews === 0 ? null : (video.views - peerViews) / peerViews;
  return { project_id: peer.id, title: peer.title, views: peerViews, views_change: change, actual_days: actualDays };
}

function groupFindingRows(videos, dimension) {
  const groups = new Map();
  for (const video of videos) {
    const values = dimension === 'topic' ? (video.topics.length ? video.topics : ['未标注']) : [video[dimension] || '未标注'];
    for (const value of values) {
      const group = groups.get(value) || { key: value, videos: new Set(), views: [], rates: [] };
      group.videos.add(video.project_id);
      if (video.views != null) group.views.push(video.views);
      if (video.interaction_rate != null) group.rates.push(video.interaction_rate);
      groups.set(value, group);
    }
  }
  return [...groups.values()].map((group) => ({
    key: group.key,
    count: group.videos.size,
    views: group.views.length ? group.views.reduce((sum, value) => sum + value, 0) / group.views.length : null,
    rate: group.rates.length ? group.rates.reduce((sum, value) => sum + value, 0) / group.rates.length : null,
  })).filter((group) => group.count >= 2);
}

function truncateFinding(text) {
  return [...text].slice(0, 80).join('');
}

export function generateFindings(db, { videos, businessId, demo, bounds }) {
  const findings = [];
  const names = { title_type: '标题类型', hook: '开头钩子', time_slot: '发布时段' };
  for (const dimension of ['title_type', 'hook', 'time_slot']) {
    const groups = groupFindingRows(videos, dimension);
    let best = null;
    for (let leftIndex = 0; leftIndex < groups.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < groups.length; rightIndex += 1) {
        const left = groups[leftIndex];
        const right = groups[rightIndex];
        for (const metric of ['rate', 'views']) {
          if (left[metric] == null || right[metric] == null) continue;
          const high = left[metric] >= right[metric] ? left : right;
          const low = high === left ? right : left;
          const difference = low[metric] === 0 ? (high[metric] > 0 ? Infinity : 0) : (high[metric] - low[metric]) / Math.abs(low[metric]);
          if (difference >= 0.3 && (!best || difference > best.difference)) best = { high, low, metric, difference };
        }
      }
    }
    if (best) {
      const metricName = best.metric === 'rate' ? '平均互动率' : '平均浏览';
      const suffix = best.high.count < 3 || best.low.count < 3 ? '，样本少，仅供参考' : '';
      findings.push(truncateFinding(`${names[dimension]}“${best.high.key}”${metricName}高于“${best.low.key}”至少30%（${best.high.count}条对${best.low.count}条）${suffix}`));
    }
  }
  const businessParams = businessId === 'all' ? [] : [businessId];
  const businessSql = businessId === 'all' ? '' : 'AND business_id = ?';
  const warnings = db.prepare(`
    SELECT COUNT(*) AS count FROM logs
    WHERE action = 'browser.schedule.warning' AND demo = ?
      AND datetime(created_at) >= datetime(?) AND datetime(created_at) < datetime(?) ${businessSql}
  `).get(demo ? 1 : 0, bounds.startIso, bounds.endIso, ...businessParams).count;
  if (warnings) findings.push(truncateFinding(`本周有 ${warnings} 条平台定时与计划时间不一致，请核对实际发布时间`));
  const pending = db.prepare(`
    SELECT COUNT(DISTINCT pr.id) AS count
    FROM projects pr JOIN posts po ON po.project_id = pr.id
    LEFT JOIN reviews r ON r.project_id = pr.id
    WHERE po.demo = ? AND r.project_id IS NULL ${businessId === 'all' ? '' : 'AND pr.business_id = ?'}
      AND datetime(po.published_at) >= datetime(?, '-14 days')
      AND datetime(po.published_at) < datetime(?, '-3 days')
  `).get(demo ? 1 : 0, ...(businessId === 'all' ? [] : [businessId]), bounds.startIso, bounds.endIso).count;
  if (pending) findings.push(truncateFinding(`${pending} 条视频发布已满 3 天，仍待写复盘`));
  return findings.slice(0, 6);
}

function needsAttention(db, businessId, demo, bounds) {
  const params = [demo ? 1 : 0, bounds.startIso, bounds.endIso];
  let businessSql = '';
  if (businessId !== 'all') { businessSql = 'AND pr.business_id = ?'; params.push(businessId); }
  const items = db.prepare(`
    SELECT 'job' AS source, j.id, j.state, pr.title, pr.business_id, ac.platform
    FROM jobs j JOIN projects pr ON pr.id = j.project_id JOIN accounts ac ON ac.id = j.account_id
    WHERE j.demo = ? AND j.state IN ('failed','unknown')
      AND datetime(j.updated_at) >= datetime(?) AND datetime(j.updated_at) < datetime(?) ${businessSql}
  `).all(...params).map((item) => ({ ...item, text: `${item.title} · ${item.platform} · ${item.state === 'failed' ? '失败' : '结果待核实'}` }));
  const postItems = db.prepare(`
    SELECT 'post' AS source, po.id, po.state, pr.title, pr.business_id, po.platform
    FROM posts po JOIN projects pr ON pr.id = po.project_id
    WHERE po.demo = ? AND po.state IN ('failed','unknown')
      AND datetime(po.created_at) >= datetime(?) AND datetime(po.created_at) < datetime(?) ${businessSql}
  `).all(...params).map((item) => ({ ...item, text: `${item.title} · ${item.platform} · ${item.state === 'failed' ? '失败' : '结果待核实'}` }));
  const accountParams = [bounds.endIso, ...(businessId === 'all' ? [] : [businessId])];
  const accounts = db.prepare(`SELECT id, business_id, platform, handle, status, login_required, credential_expires_at FROM accounts
    WHERE (status IN ('needs_login','needs_reauth','not_connected') OR login_required = 1
      OR (credential_expires_at IS NOT NULL AND datetime(credential_expires_at) < datetime(?, '+14 days')))
      ${businessId === 'all' ? '' : 'AND business_id = ?'}`).all(...accountParams)
    .map((item) => ({ source: 'account', ...item, text: `${item.handle} · ${item.status === 'needs_reauth' ? '需重新授权' : item.status === 'not_connected' ? '平台未接入，内容数据为空' : item.login_required || item.status === 'needs_login' ? '需登录' : `授权将到期（${localDate(item.credential_expires_at)}）`}` }));
  const runs = db.prepare(`SELECT * FROM collect_runs WHERE demo = ? AND datetime(started_at) >= datetime(?) AND datetime(started_at) < datetime(?)`).all(demo ? 1 : 0, bounds.startSampleIso, bounds.endSampleIso);
  const runItems = [];
  for (const run of runs) {
    for (const result of JSON.parse(run.results_json || '[]')) {
      if (!['failed', 'skipped', 'unavailable'].includes(result.status)) continue;
      runItems.push({ source: 'collect', id: `${run.id}:${result.accountId || result.platform}`, text: `${result.platform || '账号'} · ${result.message || result.status}` });
    }
  }
  return [...items, ...postItems, ...accounts, ...runItems];
}

function publishedCounts(posts, bounds) {
  const current = posts.filter((post) => new Date(post.published_at) >= bounds.start);
  return { videos: new Set(current.map((post) => post.project_id)).size, platform_posts: current.length };
}

function comparisonWithPrevious(db, weekStart, businessId, demo, metrics, followers) {
  const previous = db.prepare('SELECT payload FROM weekly_reports WHERE week_start = ? AND business_id = ? AND demo = ?').get(previousWeek(weekStart), businessId, demo ? 1 : 0);
  if (!previous) return null;
  const payload = JSON.parse(previous.payload);
  if ((payload.metrics?.missing_ratio ?? 1) > 0.3 || metrics.missing_ratio > 0.3) return null;
  const change = (current, before) => current == null || before == null || before === 0 ? null : (current - before) / Math.abs(before);
  return {
    views: change(metrics.views, payload.metrics?.views),
    interactions: change(metrics.interactions, payload.metrics?.interactions),
    interaction_rate_points: metrics.interaction_rate == null || payload.metrics?.interaction_rate == null ? null : metrics.interaction_rate - payload.metrics.interaction_rate,
    followers: change(followers.net, payload.followers?.net),
  };
}

export function buildWeeklyPayload(db, { weekStart, businessId = 'all', demo = false, now = new Date() }) {
  const bounds = weekBounds(weekStart);
  bounds.now = now;
  bounds.endSampleIso = sampleCutoff(db, bounds.end, demo, now);
  bounds.startSampleIso = sampleCutoff(db, bounds.start, demo, now);
  const posts = postRows(db, businessId, demo, bounds.endIso);
  const metrics = calculateDeltas(db, posts, bounds, demo);
  const followers = followerData(db, businessId, demo, bounds);
  const videos = aggregatePublishedVideos(db, posts, bounds, demo);
  const published = publishedCounts(posts, bounds);
  const businessRows = businessId === 'all'
    ? db.prepare('SELECT id, name, color FROM businesses ORDER BY id').all()
    : db.prepare('SELECT id, name, color FROM businesses WHERE id = ?').all(businessId);
  const businesses = businessRows.map((business) => {
      const childPosts = posts.filter((post) => post.business_id === business.id);
      const childMetrics = calculateDeltas(db, childPosts, bounds, demo);
      const childFollowers = followerData(db, business.id, demo, bounds);
      return { ...business, published: publishedCounts(childPosts, bounds), metrics: childMetrics, followers: childFollowers };
    });
  const autoFindings = generateFindings(db, { videos, businessId, demo, bounds });
  const cutoffCandidates = [metrics.data_cutoff, followers.data_cutoff].filter(Boolean).sort();
  return {
    week_start: weekStart,
    week_end: localDate(new Date(bounds.end.getTime() - 1)),
    business_id: businessId,
    demo: demo ? 1 : 0,
    published,
    metrics,
    followers,
    videos,
    businesses,
    auto_findings: autoFindings,
    needs_attention: needsAttention(db, businessId, demo, bounds),
    comparison: comparisonWithPrevious(db, weekStart, businessId, demo, metrics, followers),
    data_cutoff: cutoffCandidates.at(-1) || null,
    methodology: '本周发布按本机时区自然周计算；新增指标取「周结束后那次每周采集」的最新点减「上周结束后那次每周采集」的最新点（48 小时内无每周采集则取周界 + 48 小时），缺点不补，NULL 不作 0。',
  };
}

export function generateWeeklyReport(db, { weekStart, businessId = 'all', demo = false, trigger = 'manual', now = new Date() }) {
  if (!['weekly', 'manual'].includes(trigger)) throw new Error('周报触发类型无效');
  if (businessId !== 'all' && !db.prepare('SELECT 1 FROM businesses WHERE id = ?').get(businessId)) throw new Error('业务线不存在');
  const payload = buildWeeklyPayload(db, { weekStart, businessId, demo, now });
  db.prepare(`
    INSERT INTO weekly_reports (week_start, business_id, data_cutoff, generated_at, trigger, payload, demo)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(week_start, business_id, demo) DO UPDATE SET
      data_cutoff = excluded.data_cutoff, generated_at = excluded.generated_at,
      trigger = excluded.trigger, payload = excluded.payload
  `).run(weekStart, businessId, payload.data_cutoff, now.toISOString(), trigger, JSON.stringify(payload), demo ? 1 : 0);
  return getWeeklyReport(db, db.prepare('SELECT id FROM weekly_reports WHERE week_start = ? AND business_id = ? AND demo = ?').get(weekStart, businessId, demo ? 1 : 0).id);
}

export function generatePreviousWeekReports(db, now = new Date(), { demo = false } = {}) {
  const weekStart = weekStartFor(now, -1);
  const businessIds = ['all', ...db.prepare('SELECT id FROM businesses ORDER BY id').all().map((row) => row.id)];
  return businessIds.map((businessId) => generateWeeklyReport(db, { weekStart, businessId, demo, trigger: 'weekly', now }));
}

function decodeReport(row) {
  if (!row) return null;
  const payload = JSON.parse(row.payload);
  return {
    ...row,
    payload,
    findings: row.findings_text == null ? payload.auto_findings : String(row.findings_text).split('\n').map((item) => item.trim()).filter(Boolean),
    findings_edited: row.findings_text != null,
  };
}

export function getWeeklyReport(db, id) {
  const report = decodeReport(db.prepare('SELECT * FROM weekly_reports WHERE id = ?').get(id));
  if (!report) throw new Error('周报不存在');
  return report;
}

export function listWeeklyReports(db, { businessId = 'all', demo = false, weekStart = null } = {}) {
  const params = [businessId, demo ? 1 : 0];
  let weekSql = '';
  if (weekStart) { weekSql = 'AND week_start = ?'; params.push(weekStart); }
  return db.prepare(`SELECT * FROM weekly_reports WHERE business_id = ? AND demo = ? ${weekSql} ORDER BY week_start DESC`).all(...params).map(decodeReport);
}

export function availableWeeklyWeeks(db, { businessId = 'all', demo = false } = {}) {
  const params = [demo ? 1 : 0];
  let businessSql = '';
  if (businessId !== 'all') { businessSql = 'AND pr.business_id = ?'; params.push(businessId); }
  const rows = db.prepare(`
    SELECT po.published_at AS ts
    FROM posts po JOIN projects pr ON pr.id = po.project_id
    WHERE po.demo = ? AND po.published_at IS NOT NULL ${businessSql}
  `).all(...params);
  return [...new Set(rows.map((row) => weekStartFor(new Date(row.ts))))].sort().reverse();
}

export function editWeeklyFindings(db, id, { findingsText, restoreAuto = false }, now = new Date()) {
  getWeeklyReport(db, id);
  const value = restoreAuto ? null : String(findingsText ?? '').trim();
  db.prepare('UPDATE weekly_reports SET findings_text = ?, generated_at = generated_at WHERE id = ?').run(value, id);
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(`weekly_report_edited:${id}`, restoreAuto ? 'false' : 'true', now.toISOString());
  return getWeeklyReport(db, id);
}

export function markWeeklyReportRead(db, id, now = new Date()) {
  getWeeklyReport(db, id);
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, 'true', ?)
    ON CONFLICT(key) DO UPDATE SET value = 'true', updated_at = excluded.updated_at`)
    .run(`weekly_report_read:${id}`, now.toISOString());
  return { id, read: true };
}

export function unreadPreviousWeekReport(db, now = new Date(), demo = false) {
  const row = db.prepare(`
    SELECT wr.* FROM weekly_reports wr
    LEFT JOIN settings s ON s.key = 'weekly_report_read:' || wr.id
    WHERE wr.week_start = ? AND wr.business_id = 'all' AND wr.demo = ?
      AND COALESCE(s.value, 'false') <> 'true'
    LIMIT 1
  `).get(weekStartFor(now, -1), demo ? 1 : 0);
  return row ? decodeReport(row) : null;
}

function csvValue(value) {
  if (value == null) return '';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function weeklyReportCsv(report) {
  const headers = ['内容ID', '标题', '业务线', '平台', '浏览', '点赞', '评论', '转发', '收藏', '互动率', '实际天数', '同龄对比', '复盘', 'permalink', 'collected_at'];
  const lines = report.payload.videos.map((video) => [
    video.project_id, video.title, video.business_id, video.platforms.join('|'), video.views,
    video.likes, video.comments, video.shares, video.saves,
    video.interaction_rate == null ? null : `${(video.interaction_rate * 100).toFixed(2)}%`,
    video.age_days, video.peer?.label || (video.peer?.views_change == null ? '' : `${(video.peer.views_change * 100).toFixed(2)}%`),
    video.review === 'written' ? '已写' : '待写', video.permalink, video.collected_at,
  ].map(csvValue).join(','));
  return `\uFEFF${headers.join(',')}\n${lines.join('\n')}\n`;
}

function markdownValue(value) {
  return value == null ? '–' : String(value);
}

function markdownNumber(value) {
  return value == null ? '–' : Number(value).toLocaleString('zh-CN');
}

export function weeklyReportMarkdown(report) {
  const payload = report.payload;
  const lines = [
    `# 周报 ${payload.week_start} 至 ${payload.week_end}`,
    '',
    `> 口径说明：${payload.methodology}`,
    '',
    '## 核心指标',
    '',
    `- 本周发布：${payload.published.videos} 条，${payload.published.platform_posts} 平台次`,
    `- 新增浏览：${markdownNumber(payload.metrics.views)}，缺数据 ${payload.metrics.missing_posts} 条`,
    `- 新增互动：${markdownNumber(payload.metrics.interactions)}`,
    `- 互动率：${payload.metrics.interaction_rate == null ? '–' : `${(payload.metrics.interaction_rate * 100).toFixed(1)}%`}`,
    `- 粉丝净增：${markdownNumber(payload.followers.net)}，${payload.followers.missing_accounts} 个账号缺快照`,
    '',
    '## 各业务线',
    '',
    ...payload.businesses.flatMap((item) => [`- ${item.name}：发布 ${item.published.videos} 条，新增浏览 ${markdownNumber(item.metrics.views)}，粉丝净增 ${markdownNumber(item.followers.net)}`]),
    '',
    '## 本周发布的视频',
    '',
    '| 视频 | 平台 | 浏览 | 互动率 | 同龄对比 | 复盘 |',
    '|---|---|---:|---:|---|---|',
    ...payload.videos.map((video) => `| ${video.title} | ${video.platforms.join('/')} | ${markdownNumber(video.views)} | ${video.interaction_rate == null ? '–' : `${(video.interaction_rate * 100).toFixed(1)}%`} | ${video.peer?.label || (video.peer?.views_change == null ? '–' : `${video.peer.views_change >= 0 ? '+' : ''}${(video.peer.views_change * 100).toFixed(1)}%`)} | ${video.review === 'written' ? '已写' : '待写'} |`),
    '',
    '## 粉丝变化',
    '',
    ...payload.followers.rows.map((item) => `- ${item.handle}：${markdownValue(item.previous)} → ${markdownValue(item.current)}（${item.change == null ? '–' : `${item.change >= 0 ? '+' : ''}${item.change}`}）`),
    '',
    '## 本周发现',
    '',
    ...(report.findings.length ? report.findings.map((item) => `- ${item}`) : ['- 暂无规则发现']),
    '',
    '## 需要处理',
    '',
    ...(payload.needs_attention.length ? payload.needs_attention.map((item) => `- ${item.text}`) : ['- 暂无待处理项']),
    '',
  ];
  return lines.join('\n');
}
