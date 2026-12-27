import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { probeVideo } from '../assets.mjs';

export const DEFAULT_TRADE_META_PATH = resolve(
  process.env.PUBHUB_TRADE_META_RECORDS_DIR || 'data/imports/trade-meta-records',
);

function digestFor(record, videoPath, contentId) {
  return record.sha256 || record.digest || record.video_sha256 || createHash('sha256').update(`${contentId}:${videoPath}`).digest('hex');
}

function platformRecords(record) {
  const source = record.platforms || record.results || record.publish_results || {};
  if (Array.isArray(source)) return source;
  const entries = Object.entries(source);
  if (entries.length) return entries.map(([platform, value]) => ({ platform, ...(typeof value === 'object' && value ? value : { status: value }) }));
  return ['facebook', 'instagram']
    .filter((platform) => record[platform] && typeof record[platform] === 'object')
    .map((platform) => ({ platform, ...record[platform] }));
}

export function historicalTitle(record, fallback) {
  const source = String(record.caption || record.title || fallback || '');
  const firstLine = source.split(/\r?\n/, 1)[0].trim();
  return firstLine.slice(0, 80) || String(fallback || '').slice(0, 80);
}

export function readTradeMetaRecords(directory = DEFAULT_TRADE_META_PATH) {
  if (!existsSync(directory)) return { missing: true, directory, records: [] };
  const records = [];
  for (const filename of readdirSync(directory).sort()) {
    if (filename === 'publish.lock' || !filename.endsWith('.json')) continue;
    const path = join(directory, filename);
    const data = JSON.parse(readFileSync(path, 'utf8'));
    records.push({ filename, path, data });
  }
  return { missing: false, directory, records };
}

export function importTradeMeta(db, { directory = DEFAULT_TRADE_META_PATH, apply = false } = {}) {
  const source = readTradeMetaRecords(directory);
  const summary = { source: 'trade-meta', directory, dryRun: !apply, missing: source.missing, files: 0, projects: 0, assets: 0, posts: 0, skipped: 0 };
  if (source.missing) return summary;
  for (const { filename, data } of source.records) {
    summary.files += 1;
    // 所有平台都未发出（pending/skipped/空）的记录只是预览或测试，整条跳过，不建素材和项目。
    const sent = platformRecords(data).some((r) => !['', 'pending', 'skipped'].includes(String(r.status || r.state || '').toLowerCase()));
    if (!sent) { summary.skippedRecords = (summary.skippedRecords || 0) + 1; continue; }
    const preview =data.preview && typeof data.preview === 'object' ? data.preview : data;
    const contentId = String(preview.content_id || preview.contentId || preview.id || basename(filename, '.json'));
    const title = historicalTitle(preview, contentId);
    const videoPath = String(preview.video || preview.video_path || preview.videoPath || preview.file || `historical://${contentId}`);
    const digest = digestFor(preview, videoPath, contentId);
    const assetExists = db.prepare('SELECT id FROM assets WHERE sha256 = ?').get(digest);
    const projectExists = db.prepare('SELECT id FROM projects WHERE id = ?').get(contentId);
    if (!assetExists) summary.assets += 1;
    if (!projectExists) summary.projects += 1;
    let assetId = assetExists?.id ?? null;
    if (apply && !assetExists) {
      let metadata = {};
      if (existsSync(videoPath)) {
        try { metadata = probeVideo(videoPath); } catch { metadata = {}; }
      }
      const spec = preview.spec && typeof preview.spec === 'object' ? preview.spec : {};
      const result = db.prepare(`
        INSERT INTO assets (business_id, sha256, path, title, duration, width, height, rotation, fps, vcodec, acodec, size, faststart, source_note, demo)
        VALUES ('trade', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '历史导入：trade-meta', 0)
      `).run(digest, videoPath, title, metadata.duration ?? spec.duration ?? null, metadata.width ?? spec.width ?? null, metadata.height ?? spec.height ?? null,
        metadata.rotation ?? null, metadata.fps ?? spec.fps ?? null, metadata.vcodec ?? null, metadata.acodec ?? null,
        metadata.size ?? spec.size ?? null, metadata.faststart == null ? null : Number(metadata.faststart));
      assetId = Number(result.lastInsertRowid);
    }
    if (apply && !projectExists) {
      db.prepare(`
        INSERT INTO projects (id, business_id, asset_id, title, master_copy, planned_at, demo)
        VALUES (?, 'trade', ?, ?, ?, ?, 0)
      `).run(contentId, assetId, title, preview.caption || preview.description || null, preview.planned_at || null);
    } else if (apply && projectExists && assetId) {
      db.prepare('UPDATE projects SET asset_id = COALESCE(asset_id, ?) WHERE id = ?').run(assetId, contentId);
    }
    for (const platformRecord of platformRecords(data)) {
      const platform = String(platformRecord.platform || '').toLowerCase();
      const rawStatus = String(platformRecord.status || platformRecord.state || '').toLowerCase();
      // 只有明确 published 才算已发布；pending/skipped 从未发出，不建 post；其他未知状态记 unknown，等人工核查。
      const STATE_MAP = { published: 'published', processing: 'submitted', submitted: 'submitted', scheduled: 'scheduled', failed: 'failed', unknown: 'unknown' };
      const status = STATE_MAP[rawStatus] || 'unknown';
      if (!['instagram', 'facebook'].includes(platform) || rawStatus === 'skipped' || rawStatus === 'pending' || rawStatus === '') {
        summary.skipped += 1;
        continue;
      }
      const remoteId = platformRecord.remote_id || platformRecord.media_id || platformRecord.remote?.id || platformRecord.id || null;
      const externalKey = `trade-meta:${contentId}:${platform}:${remoteId || 'record'}`;
      if (!db.prepare('SELECT 1 FROM posts WHERE external_key = ?').get(externalKey)) summary.posts += 1;
      if (apply) {
        const account = db.prepare('SELECT id FROM accounts WHERE business_id = ? AND platform = ? ORDER BY id LIMIT 1').get('trade', platform);
        db.prepare(`
          INSERT OR IGNORE INTO posts (
            project_id, account_id, platform, remote_id, permalink, published_at, state, title_snapshot, external_key, demo
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
        `).run(contentId, account?.id ?? null, platform, remoteId,
          platformRecord.permalink || platformRecord.remote?.permalink || platformRecord.url || null,
          platformRecord.timestamp || platformRecord.remote?.timestamp || platformRecord.published_at || data.timestamp || null,
          status, title, externalKey);
      }
    }
    if (apply) {
      db.prepare("INSERT INTO logs (business_id, project_id, action, detail) VALUES ('trade', ?, 'import.trade-meta', ?)")
        .run(contentId, JSON.stringify({ filename }));
    }
  }
  return summary;
}
