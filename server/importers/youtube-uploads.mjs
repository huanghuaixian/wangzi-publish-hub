import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_YOUTUBE_PATH = resolve(
  process.env.PUBHUB_YOUTUBE_UPLOADS_DB || 'data/imports/youtube-uploads.sqlite3',
);

export function readYoutubeRows(path = DEFAULT_YOUTUBE_PATH) {
  if (!existsSync(path)) return { missing: true, rows: [] };
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec('PRAGMA query_only = ON');
    const table = source.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='uploads'").get();
    if (!table) return { missing: false, rows: [] };
    // 安全边界：此查询的列清单不可加入 url。
    const rows = source.prepare('SELECT content_id, digest, status, video_id FROM uploads').all();
    return { missing: false, rows };
  } finally {
    source.close();
  }
}

export function importYoutube(db, { path = DEFAULT_YOUTUBE_PATH, apply = false } = {}) {
  const source = readYoutubeRows(path);
  const summary = { source: 'youtube', path, dryRun: !apply, missing: source.missing, rows: source.rows.length, projects: 0, assets: 0, posts: 0 };
  for (const row of source.rows) {
    const contentId = String(row.content_id);
    const digest = String(row.digest || `youtube-${contentId}`);
    let asset = db.prepare('SELECT id FROM assets WHERE sha256 = ?').get(digest);
    if (!asset) summary.assets += 1;
    if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(contentId)) summary.projects += 1;
    const externalKey = `youtube:${contentId}:${row.video_id || row.status || 'upload'}`;
    if (!db.prepare('SELECT 1 FROM posts WHERE external_key = ?').get(externalKey)) summary.posts += 1;
    if (!apply) continue;
    if (!asset) {
      const result = db.prepare(`
        INSERT INTO assets (business_id, sha256, path, title, source_note, demo)
        VALUES ('trade', ?, ?, ?, '历史导入：youtube', 0)
      `).run(digest, `youtube-upload://${contentId}`, contentId);
      asset = { id: Number(result.lastInsertRowid) };
    }
    db.prepare(`
      INSERT OR IGNORE INTO projects (id, business_id, asset_id, title, demo)
      VALUES (?, 'trade', ?, ?, 0)
    `).run(contentId, asset.id, contentId);
    const account = db.prepare("SELECT id FROM accounts WHERE business_id = 'trade' AND platform = 'youtube' ORDER BY id LIMIT 1").get();
    // YouTube 发布器只做私密上传：complete 只代表上传完成，不代表公开，记为 submitted；无法识别的状态一律 unknown。
    const stateMap = { uploaded: 'submitted', complete: 'submitted', completed: 'submitted', failed: 'failed', unknown: 'unknown' };
    db.prepare(`
      INSERT OR IGNORE INTO posts (project_id, account_id, platform, remote_id, state, external_key, demo)
      VALUES (?, ?, 'youtube', ?, ?, ?, 0)
    `).run(contentId, account?.id ?? null, row.video_id ?? null, stateMap[String(row.status).toLowerCase()] || 'unknown', externalKey);
    db.prepare("INSERT INTO logs (business_id, project_id, action, detail) VALUES ('trade', ?, 'import.youtube', ?)")
      .run(contentId, JSON.stringify({ status: row.status, video_id: row.video_id, note: '私密上传，公开状态以 YouTube Studio 为准' }));
  }
  return summary;
}
