import { durationBucket, timeSlot } from './analysis.mjs';
import { generatePreviousWeekReports } from './weekly-reports.mjs';

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const STATE_PRIORITY = ['filled', 'unknown', 'ready', 'failed', 'uploading', 'approved', 'scheduled', 'submitted', 'draft', 'published'];
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

export function interactionRate(row) {
  if (row.views == null || row.views === 0) return null;
  const total = [row.likes, row.comments, row.shares, row.saves]
    .reduce((sum, value) => sum + (value ?? 0), 0);
  return total / row.views;
}

export function rankMetricRows(rows, limit = 10) {
  const eligible = rows
    .filter((row) => row.views >= 1000 && row.interaction_rate != null)
    .sort((left, right) => right.interaction_rate - left.interaction_rate || right.views - left.views);
  return {
    top: eligible.slice(0, limit),
    bottom: [...eligible].sort((left, right) => left.interaction_rate - right.interaction_rate || right.views - left.views).slice(0, limit),
  };
}

function median(values) {
  if (!values.length) return null;
  const ordered = [...values].sort((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function topicsFor(row) {
  try {
    const parsed = JSON.parse(row.topics || '[]');
    return Array.isArray(parsed) && parsed.length ? parsed : ['未标注'];
  } catch {
    return ['未标注'];
  }
}

export function groupMetricRows(rows, mode = 'time') {
  const groups = new Map();
  for (const row of rows) {
    const keys = mode === 'topic' ? topicsFor(row) : [mode === 'duration' ? durationBucket(row.duration)
      : mode === 'platform' ? (row.platform || '未知平台')
        : mode === 'account' ? (row.handle || row.account_id || '未知账号')
          : mode === 'title_type' ? (row.title_type || '未标注')
            : mode === 'hook' ? (row.hook || '未标注')
              : timeSlot(row.published_at)];
    for (const key of keys) {
      const current = groups.get(key) || { key, projectIds: new Set(), views: [], rates: [] };
      current.projectIds.add(row.project_id || row.post_id);
      if (row.views != null) current.views.push(row.views);
      if (row.interaction_rate != null) current.rates.push(row.interaction_rate);
      groups.set(key, current);
    }
  }
  return [...groups.values()].map((group) => ({
    key: group.key,
    video_count: group.projectIds.size,
    average_views: group.views.length ? group.views.reduce((sum, value) => sum + value, 0) / group.views.length : null,
    median_views: median(group.views),
    average_interaction_rate: group.rates.length ? group.rates.reduce((sum, value) => sum + value, 0) / group.rates.length : null,
    sample_small: group.projectIds.size < 3,
  })).sort((left, right) => right.video_count - left.video_count || String(left.key).localeCompare(String(right.key), 'zh-CN'));
}

export function mergeCalendarRows(rows) {
  const groups = new Map();
  for (const row of rows) {
    const day = row.calendar_date || String(row.planned_at || '').slice(0, 10);
    const key = `${row.project_id}:${day}`;
    const current = groups.get(key) || {
      project_id: row.project_id,
      title: row.title,
      business_id: row.business_id,
      planned_at: row.planned_at,
      calendar_date: day,
      platforms: [],
      targets: [],
      state: row.state || 'draft',
      kind: row.kind || 'video',
      article_id: row.article_id || null,
      action_page: row.action_page || null,
      action_platform: row.action_platform || row.platform || null,
    };
    if (row.platform && !current.platforms.includes(row.platform)) current.platforms.push(row.platform);
    current.targets.push({ platform: row.platform, account: row.account, state: row.state || 'draft' });
    const currentRank = STATE_PRIORITY.indexOf(current.state);
    const candidateRank = STATE_PRIORITY.indexOf(row.state);
    if (candidateRank !== -1 && (currentRank === -1 || candidateRank < currentRank)) current.state = row.state;
    groups.set(key, current);
  }
  return [...groups.values()].sort((left, right) => String(left.planned_at).localeCompare(String(right.planned_at)) || left.title.localeCompare(right.title));
}

export function closestAgeSample(samples, targetDay) {
  if (!samples.length) return null;
  return [...samples].sort((left, right) => {
    const distance = Math.abs(left.age_days - targetDay) - Math.abs(right.age_days - targetDay);
    return distance || left.age_days - right.age_days;
  })[0];
}

export function nextWeeklyRun(settings, now = new Date()) {
  if (!settings?.enabled) return null;
  const weekday = Number(settings.weekday);
  const match = /^(\d{2}):(\d{2})$/.exec(settings.time || '');
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6 || !match
      || Number(match[1]) > 23 || Number(match[2]) > 59) throw new Error('每周采集设置无效');
  const beijingNow = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const candidate = new Date(Date.UTC(
    beijingNow.getUTCFullYear(), beijingNow.getUTCMonth(), beijingNow.getUTCDate(),
    Number(match[1]), Number(match[2]), 0, 0,
  ) - BEIJING_OFFSET_MS);
  let days = (weekday - beijingNow.getUTCDay() + 7) % 7;
  if (days === 0 && candidate <= now) days = 7;
  return new Date(candidate.getTime() + days * 86_400_000);
}

export function latestWeeklyDue(settings, now = new Date()) {
  if (!settings?.enabled) return null;
  const next = nextWeeklyRun(settings, new Date(now.getTime() - 7 * 86_400_000));
  return next > now ? new Date(next.getTime() - 7 * 86_400_000) : next;
}

export function weeklySettings(db, now = new Date()) {
  const row = db.prepare("SELECT value, updated_at FROM settings WHERE key = 'weekly_collect'").get();
  const settings = row ? JSON.parse(row.value) : { enabled: true, weekday: 1, time: '10:00' };
  const next = nextWeeklyRun(settings, now);
  return {
    ...settings,
    weekdayLabel: WEEKDAYS[settings.weekday] ?? '',
    nextRun: next?.toISOString() ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

export function updateWeeklySettings(db, input, now = new Date()) {
  const value = {
    enabled: Boolean(input.enabled),
    weekday: Number(input.weekday),
    time: String(input.time),
  };
  nextWeeklyRun({ ...value, enabled: true }, now);
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES ('weekly_collect', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(JSON.stringify(value), now.toISOString());
  return weeklySettings(db, now);
}

export function normalizeScope(scope) {
  if (!scope || typeof scope !== 'object') throw new Error('采集范围不能为空');
  const type = scope.type || 'all';
  if (!['post', 'account', 'platform', 'business', 'all'].includes(type)) throw new Error('采集范围无效');
  const value = type === 'all' ? null : String(scope.value || '');
  if (type !== 'all' && !value) throw new Error('请选择采集范围');
  return { type, value };
}

export function collectPreview(db, scope, demo = false) {
  const normalized = normalizeScope(scope);
  const demoSql = demo ? '1=1' : 'po.demo = 0';
  const params = [];
  let accountWhere = '1=1';
  let postWhere = demoSql;
  if (normalized.type === 'account') { accountWhere = 'a.id = ?'; params.push(normalized.value); }
  if (normalized.type === 'platform') { accountWhere = 'a.platform = ?'; params.push(normalized.value); }
  if (normalized.type === 'business') { accountWhere = 'a.business_id = ?'; params.push(normalized.value); }
  if (normalized.type === 'post') {
    accountWhere = `EXISTS (
      SELECT 1 FROM posts px WHERE px.account_id = a.id
      AND ${demo ? '1=1' : 'px.demo = 0'}
      AND (px.project_id = ? OR CAST(px.id AS TEXT) = ?)
    )`;
    params.push(normalized.value, normalized.value);
    postWhere += ' AND (po.project_id = ? OR CAST(po.id AS TEXT) = ?)';
    params.push(normalized.value, normalized.value);
  } else {
    postWhere += " AND datetime(COALESCE(po.published_at, po.created_at)) >= datetime('now', '-90 days')";
  }
  return db.prepare(`
    SELECT a.id AS account_id, a.business_id, a.platform, a.handle, a.remote_id, a.driver, a.status, a.login_required,
      COUNT(po.id) AS post_count
    FROM accounts a
    LEFT JOIN posts po ON po.account_id = a.id AND ${postWhere}
    WHERE ${accountWhere}
    GROUP BY a.id
    ORDER BY a.business_id, a.platform, a.handle
  `).all(...params).map((row) => {
    const identityUnbound = row.driver === 'browser' && !String(row.remote_id || '').trim();
    return {
      ...row,
      identity_unbound: identityUnbound,
      will_skip: Boolean(identityUnbound || row.login_required || ['needs_login', 'needs_reauth'].includes(row.status)),
      skip_reason: identityUnbound ? '未接入（身份未绑定）' : row.login_required || ['needs_login', 'needs_reauth'].includes(row.status) ? '需登录或重新授权' : null,
    };
  });
}

export function createCollectRun(db, scope, { trigger = 'manual', demo = false, now = new Date(), force = false } = {}) {
  const normalized = normalizeScope(scope);
  const cutoff = new Date(now.getTime() - 30 * 60 * 1000).toISOString();
  const duplicate = db.prepare(`
    SELECT id, started_at FROM collect_runs
    WHERE scope_type = ? AND scope_value IS ? AND trigger = ? AND started_at >= ? AND demo = ?
    ORDER BY started_at DESC LIMIT 1
  `).get(normalized.type, normalized.value, trigger, cutoff, demo ? 1 : 0);
  if (duplicate && !force) {
    return { duplicate: true, runId: duplicate.id, message: '同一范围 30 分钟内已经发起过采集' };
  }
  const items = collectorItems(db, normalized, demo);
  const result = db.prepare(`
    INSERT INTO collect_runs (scope_type, scope_value, trigger, started_at, finished_at, status, results_json, demo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    normalized.type,
    normalized.value,
    trigger,
    now.toISOString(),
    now.toISOString(),
    'completed',
    JSON.stringify(items),
    demo ? 1 : 0,
  );
  return { duplicate: false, runId: Number(result.lastInsertRowid), status: 'completed', results: items };
}

function collectorItems(db, scope, demo) {
  return collectPreview(db, scope, demo).map((account) => ({
    accountId: account.account_id,
    platform: account.platform,
    status: account.will_skip ? 'skipped' : demo ? 'mock_completed' : 'unavailable',
    message: account.will_skip ? `${account.skip_reason}，已跳过` : demo ? '演示采集器已生成数据' : '等待真实只读采集器执行',
  }));
}

export function runWeeklyTick(db, now = new Date()) {
  const settings = weeklySettings(db, now);
  if (!settings.enabled) return null;
  const due = latestWeeklyDue(settings, now);
  const updatedAt = settings.updatedAt
    ? new Date(/(?:Z|[+-]\d\d:\d\d)$/.test(settings.updatedAt) ? settings.updatedAt : `${settings.updatedAt.replace(' ', 'T')}Z`)
    : null;
  if (!due || (updatedAt && due < updatedAt)) return null;
  const latest = db.prepare("SELECT started_at FROM collect_runs WHERE trigger = 'weekly' AND demo = 0 ORDER BY started_at DESC LIMIT 1").get();
  if (latest && new Date(latest.started_at) >= due) return null;
  const run = createCollectRun(db, { type: 'all' }, { trigger: 'weekly', now });
  if (!run.duplicate) {
    // 调度每 60 秒检查一次，到点后两分钟内触发算准点，再晚才算补跑
    const catchUp = now.getTime() - due.getTime() > 2 * 60_000;
    db.prepare("INSERT INTO logs (action, detail, demo) VALUES ('weekly.collect.due', ?, 0)")
      .run(JSON.stringify({ runId: run.runId, catch_up: catchUp, due_at: due.toISOString() }));
    generatePreviousWeekReports(db, now);
    return { ...run, catchUp, dueAt: due.toISOString() };
  }
  return run;
}
