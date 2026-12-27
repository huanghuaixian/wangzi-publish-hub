import { createHash } from 'node:crypto';
import { withTransaction } from './db.mjs';
import { syncAccounts } from './businesses.mjs';

const DEMO_PROJECTS = [
  { id: 'DEMO-AI-EP31', business: 'ai_media', title: 'AI 编程第 31 期：Claude Code 实战', path: 'demo://ai-ep31.mp4', duration: 760, width: 3840, height: 2160, faststart: 1, tags: '教程, Claude, AI编程', planned: '2026-11-22T20:00:00+08:00' },
  { id: 'DEMO-AI-EP32', business: 'ai_media', title: 'AI 编程第 32 期：MCP 一小时上手', path: 'demo://ai-ep32.mp4', duration: 252, width: 1080, height: 1920, faststart: 1, tags: '教程, MCP', planned: '2026-11-24T20:00:00+08:00' },
  { id: 'DEMO-AI-SHORT11', business: 'ai_media', title: '三分钟搭一个自动剪辑流', path: 'demo://ai-short11.mp4', duration: 178, width: 1080, height: 1920, faststart: 1, tags: '工作流', planned: '2026-11-20T20:00:00+08:00' },
  { id: 'DEMO-TRADE-THREE', business: 'trade', title: 'Three Checks Before Placing a Sample Order', path: 'demo://trade-three.mp4', duration: 57, width: 1080, height: 1920, faststart: 1, tags: '采购教育', planned: '2026-11-21T09:00:00+08:00' },
  { id: 'DEMO-TRADE-SOLAR', business: 'trade', title: 'Solar Bifacial Test', path: 'demo://trade-solar.mp4', duration: 58, width: 1080, height: 1920, faststart: 1, tags: '光伏, 测试', planned: '2026-11-26T09:00:00+08:00' },
  { id: 'DEMO-TRADE-AUDIT', business: 'trade', title: 'Supplier Audit Tips', path: 'demo://trade-audit.mp4', duration: 45, width: 1080, height: 1920, faststart: 0, tags: '验厂', planned: '2026-11-19T09:00:00+08:00' },
  { id: 'DEMO-DRAMA-MAFIA03', business: 'drama', title: "Carrying the Mafia Heir's Baby EP3 Cut", path: 'demo://drama-mafia03.mp4', duration: 201, width: 1080, height: 1920, faststart: 1, tags: '短剧', planned: '2026-11-21T21:00:00+08:00' },
];

const POST_DEFS = [
  ['DEMO-AI-EP31', 'ai-douyin-main', 'douyin', 'demo-dy-31', 72100, 4820, 301, 512, 980],
  ['DEMO-AI-EP31', 'ai-bilibili-main', 'bilibili', 'demo-bili-31', 31200, 2150, 198, 240, 410],
  ['DEMO-AI-EP31', 'ai-xhs-main', 'xhs', 'demo-xhs-31', 14800, 890, 72, 96, 140],
  ['DEMO-AI-EP31', 'ai-channels-main', 'channels', 'demo-ch-31', 8900, 310, 31, 52, null],
  ['DEMO-AI-EP31', 'ai-wechat-main', 'wechat_mp', 'demo-wx-31', 1400, 40, 10, 4, null],
  ['DEMO-AI-SHORT11', 'ai-douyin-main', 'douyin', 'demo-dy-short11', 51800, 3100, 210, 330, 700],
  ['DEMO-TRADE-THREE', 'trade-instagram-main', 'instagram', 'demo-ig-three', 18640, 612, 48, 73, 129],
  ['DEMO-TRADE-AUDIT', 'trade-youtube-main', 'youtube', 'demo-yt-audit', 5120, 140, 22, null, null],
  ['DEMO-TRADE-AUDIT', 'trade-instagram-main', 'instagram', 'demo-ig-audit', 2090, 88, 9, 12, 31],
  ['DEMO-DRAMA-MAFIA03', 'drama-facebook-main', 'facebook', 'demo-fb-mafia', 41200, 1230, 96, 208, null],
];

function digest(id) {
  return createHash('sha256').update(`publish-hub-demo:${id}`).digest('hex');
}

export function seedDemo(db) {
  syncAccounts(db);
  return withTransaction(db, () => {
    const assetInsert = db.prepare(`
      INSERT OR IGNORE INTO assets (
        business_id, sha256, path, title, duration, width, height, rotation, fps,
        vcodec, acodec, size, faststart, source_note, license_note, tags, demo
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 30, 'h264', 'aac', 10485760, ?, 'P0 演示数据', '演示用途', ?, 1)
    `);
    const projectInsert = db.prepare(`
      INSERT OR IGNORE INTO projects (id, business_id, asset_id, title, master_copy, planned_at, demo)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `);
    for (const item of DEMO_PROJECTS) {
      assetInsert.run(item.business, digest(item.id), item.path, item.title, item.duration, item.width, item.height, item.faststart, item.tags);
      const asset = db.prepare('SELECT id FROM assets WHERE sha256 = ?').get(digest(item.id));
      projectInsert.run(item.id, item.business, asset.id, item.title, `演示母稿：${item.title}`, item.planned);
      db.prepare(`INSERT OR IGNORE INTO asset_versions (asset_id, version, variant, path, demo) VALUES (?, 'v1', ?, ?, 1)`)
        .run(asset.id, item.width > item.height ? '16:9 主版' : '9:16 竖版', item.path);
    }

    const jobs = [
      ['DEMO-AI-EP32', 'ai-douyin-main', 'filled'],
      ['DEMO-AI-EP32', 'ai-bilibili-main', 'scheduled'],
      ['DEMO-TRADE-SOLAR', 'trade-youtube-main', 'ready'],
      ['DEMO-TRADE-SOLAR', 'trade-instagram-main', 'ready'],
    ];
    for (const [projectId, accountId, state] of jobs) {
      const project = db.prepare('SELECT asset_id, planned_at FROM projects WHERE id = ?').get(projectId);
      db.prepare(`
        INSERT OR IGNORE INTO jobs (project_id, account_id, asset_id, scheduled_at, state, demo)
        VALUES (?, ?, ?, ?, ?, 1)
      `).run(projectId, accountId, project.asset_id, project.planned_at, state);
    }

    for (const [projectId, accountId, platform, remoteId, views, likes, comments, shares, saves] of POST_DEFS) {
      const project = db.prepare('SELECT title, planned_at FROM projects WHERE id = ?').get(projectId);
      const externalKey = `demo:${platform}:${remoteId}`;
      db.prepare(`
        INSERT OR IGNORE INTO posts (
          project_id, account_id, platform, remote_id, permalink, published_at,
          state, title_snapshot, external_key, demo
        ) VALUES (?, ?, ?, ?, ?, ?, 'published', ?, ?, 1)
      `).run(projectId, accountId, platform, remoteId, `https://example.invalid/${platform}/${remoteId}`, project.planned_at, project.title, externalKey);
      const post = db.prepare('SELECT id FROM posts WHERE external_key = ?').get(externalKey);
      const earlierViews = views == null ? null : Math.round(views * 0.55);
      const earlier = '2026-11-23T13:40:00.000Z';
      const latest = '2026-11-24T02:00:00.000Z';
      db.prepare(`
        INSERT OR IGNORE INTO metric_samples (post_id, ts, views, likes, comments, shares, saves, raw, trigger, demo)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'demo', 1)
      `).run(post.id, earlier, earlierViews, likes == null ? null : Math.round(likes * 0.55),
        comments == null ? null : Math.round(comments * 0.55), shares == null ? null : Math.round(shares * 0.55),
        saves == null ? null : Math.round(saves * 0.55), JSON.stringify({ demo: true }));
      db.prepare(`
        INSERT OR IGNORE INTO metric_samples (post_id, ts, views, likes, comments, shares, saves, raw, trigger, demo)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'demo', 1)
      `).run(post.id, latest, views, likes, comments, shares, saves, JSON.stringify({ demo: true }));
    }

    const followers = {
      'ai-douyin-main': 18200, 'ai-bilibili-main': 9410, 'ai-xhs-main': 6320,
      'ai-channels-main': 2140, 'ai-wechat-main': 3500, 'trade-youtube-main': 412,
      'trade-facebook-main': 180, 'trade-instagram-main': 694, 'drama-facebook-main': 11000,
    };
    for (const [accountId, count] of Object.entries(followers)) {
      db.prepare(`INSERT OR IGNORE INTO account_snapshots (account_id, ts, followers, trigger, demo) VALUES (?, '2026-11-24T02:00:00.000Z', ?, 'demo', 1)`)
        .run(accountId, count);
    }

    const runs = [
      ['all', null, 'weekly', '2026-11-24T02:00:00.000Z', 9, 0, 2],
      ['business', 'ai_media', 'manual', '2026-11-23T13:40:00.000Z', 5, 0, 1],
      ['post', '7', 'manual', '2026-11-23T07:12:00.000Z', 1, 0, 0],
    ];
    for (const [type, value, trigger, started, success, failed, skipped] of runs) {
      const exists = db.prepare('SELECT 1 FROM collect_runs WHERE scope_type = ? AND scope_value IS ? AND started_at = ? AND demo = 1').get(type, value, started);
      if (!exists) db.prepare(`
        INSERT INTO collect_runs (scope_type, scope_value, trigger, started_at, finished_at, status, results_json, demo)
        VALUES (?, ?, ?, ?, ?, 'completed', ?, 1)
      `).run(type, value, trigger, started, started, JSON.stringify([{ success, failed, skipped, message: '演示采集器' }]));
    }

    db.prepare(`INSERT INTO logs (business_id, project_id, action, detail, created_at, demo)
      SELECT 'ai_media', 'DEMO-AI-EP31', 'asset.scan', '扫描入库，ffprobe 规格读取成功', '2026-11-20T13:14:00.000Z', 1
      WHERE NOT EXISTS (SELECT 1 FROM logs WHERE project_id = 'DEMO-AI-EP31' AND action = 'asset.scan' AND demo = 1)`).run();
    db.prepare(`INSERT INTO logs (business_id, project_id, action, detail, created_at, demo)
      SELECT 'ai_media', 'DEMO-AI-EP31', 'collect.demo', '每周采集：5 平台成功', '2026-11-24T02:00:00.000Z', 1
      WHERE NOT EXISTS (SELECT 1 FROM logs WHERE project_id = 'DEMO-AI-EP31' AND action = 'collect.demo' AND demo = 1)`).run();
    return { projects: DEMO_PROJECTS.length, posts: POST_DEFS.length, demo: true };
  });
}
