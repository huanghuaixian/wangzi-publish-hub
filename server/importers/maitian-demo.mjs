import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const SUPPORTED_PLATFORMS = new Set([
  'douyin', 'bilibili', 'xhs', 'channels', 'wechat_mp', 'youtube', 'facebook',
  'instagram', 'tiktok', 'x', 'linkedin', 'threads',
]);

export const DEFAULT_MAITIAN_PATH = resolve(
  process.env.PUBHUB_MAITIAN_DEMO_DB || 'data/imports/maitian-demo.sqlite3',
);

function columns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

function selectAllowed(db, table, allowed) {
  const available = columns(db, table);
  const selected = allowed.filter((name) => available.has(name));
  return selected.length ? db.prepare(`SELECT ${selected.join(', ')} FROM ${table}`).all() : [];
}

export function readMaitianDemo(path = DEFAULT_MAITIAN_PATH) {
  if (!existsSync(path)) return { missing: true, projects: [], posts: [], samples: [] };
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec('PRAGMA query_only = ON');
    const tables = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
    const projects = tables.has('projects')
      ? selectAllowed(source, 'projects', ['id', 'content_id', 'title', 'planned_at', 'created_at'])
      : tables.has('episodes')
        ? selectAllowed(source, 'episodes', ['id', 'episode', 'name', 'dir', 'schedule', 'created_at'])
        : [];
    const posts = tables.has('posts')
      ? selectAllowed(source, 'posts', ['id', 'project_id', 'content_id', 'platform', 'remote_id', 'permalink', 'published_at', 'state', 'title'])
      : tables.has('tasks')
        ? selectAllowed(source, 'tasks', ['episode_id', 'platform', 'state', 'url', 'updated_at', 'published_at', 'published_title'])
        : [];
    const samples = tables.has('metric_samples')
      ? selectAllowed(source, 'metric_samples', ['post_id', 'ts', 'views', 'likes', 'comments', 'shares', 'saves', 'raw'])
      : tables.has('samples')
        ? selectAllowed(source, 'samples', ['ts', 'episode_id', 'platform', 'views', 'likes', 'comments', 'favorites', 'shares'])
        : [];
    return { missing: false, projects, posts, samples };
  } finally {
    source.close();
  }
}

export function importMaitianDemo(db, { path = DEFAULT_MAITIAN_PATH, apply = false } = {}) {
  const source = readMaitianDemo(path);
  const acceptedPosts = source.posts.filter((row) => SUPPORTED_PLATFORMS.has(String(row.platform || '').toLowerCase()));
  const acceptedSamples = source.samples.filter((row) => !row.platform || SUPPORTED_PLATFORMS.has(String(row.platform).toLowerCase()));
  const summary = {
    source: 'maitian-demo', path, dryRun: !apply, missing: source.missing,
    projects: source.projects.length,
    posts: acceptedPosts.length,
    metricSamples: acceptedSamples.length,
    skippedPlatforms: source.posts.length - acceptedPosts.length,
    skippedMetricSamples: source.samples.length - acceptedSamples.length,
  };
  if (!apply || source.missing) return summary;
  const projectIds = new Set();
  for (const row of source.projects) {
    const contentId = String(row.content_id || row.id);
    projectIds.add(contentId);
    const digest = createHash('sha256').update(`maitian-demo:${contentId}`).digest('hex');
    db.prepare(`INSERT OR IGNORE INTO assets (business_id, sha256, path, title, source_note, demo) VALUES ('ai_media', ?, ?, ?, '麦田演示导入', 1)`)
      .run(digest, row.dir || `maitian-demo://${contentId}`, row.title || row.name || contentId);
    const asset = db.prepare('SELECT id FROM assets WHERE sha256 = ?').get(digest);
    db.prepare(`INSERT OR IGNORE INTO projects (id, business_id, asset_id, title, planned_at, demo) VALUES (?, 'ai_media', ?, ?, ?, 1)`)
      .run(contentId, asset.id, row.title || row.name || contentId, row.planned_at || row.schedule || null);
  }
  const postMap = new Map();
  for (const row of acceptedPosts) {
    const contentId = String(row.project_id || row.content_id || row.episode_id);
    if (!projectIds.has(contentId) && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(contentId)) continue;
    const sourcePostKey = row.id || `${contentId}:${row.platform}`;
    const externalKey = `maitian-demo:${sourcePostKey}`;
    const account = db.prepare('SELECT id FROM accounts WHERE business_id = ? AND platform = ? ORDER BY id LIMIT 1').get('ai_media', row.platform);
    const sourceState = String(row.state || '').toLowerCase();
    const state = ['published', 'done', 'success'].includes(sourceState)
      ? 'published'
      : ['failed', 'unknown', 'scheduled'].includes(sourceState) ? sourceState : 'draft';
    db.prepare(`
      INSERT OR IGNORE INTO posts (project_id, account_id, platform, remote_id, permalink, published_at, state, title_snapshot, external_key, demo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
    `).run(contentId, account?.id ?? null, row.platform || 'unknown', row.remote_id || null, row.permalink || row.url || null,
      row.published_at || row.updated_at || null, state, row.title || row.published_title || null, externalKey);
    const imported = db.prepare('SELECT id FROM posts WHERE external_key = ?').get(externalKey);
    if (imported) postMap.set(String(sourcePostKey), imported.id);
  }
  for (const row of acceptedSamples) {
    const sourcePostKey = row.post_id || `${row.episode_id}:${row.platform}`;
    const postId = postMap.get(String(sourcePostKey));
    if (!postId) continue;
    db.prepare(`
      INSERT OR IGNORE INTO metric_samples (post_id, ts, views, likes, comments, shares, saves, raw, trigger, demo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'demo', 1)
    `).run(postId, row.ts, row.views ?? null, row.likes ?? null, row.comments ?? null,
      row.shares ?? null, row.saves ?? row.favorites ?? null, row.raw ?? null);
  }
  db.prepare("INSERT INTO logs (business_id, action, detail, demo) VALUES ('ai_media', 'import.maitian-demo', ?, 1)").run(JSON.stringify(summary));
  return summary;
}
