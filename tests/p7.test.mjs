import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { openDatabase } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import {
  findReleasePackage,
  importReleasePackage,
  listReleasePackages,
  parseReleasePackageCopy,
  readReleasePackageCover,
  releasePackageDetail,
  splitTrailingTopics,
} from '../server/release-package.mjs';
import { runPreflight } from '../server/publishing.mjs';
import { fillBilibiliOptions } from '../server/browser/adapters/bilibili-options.mjs';
import { resolveCover } from '../server/browser/fill.mjs';
import { createPublishHubServer } from '../server/app.mjs';

const ROOT = resolve(import.meta.dirname, '..');

function temporary(t, prefix = 'pubhub-p7-') {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function png(width, height) {
  const buffer = Buffer.alloc(24);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buffer, 0);
  buffer.write('IHDR', 12, 'ascii');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

function markdown({ status = '发布候选', video = '5-分发变现/成片/DemoTool/成片/DemoTool教程.mp4' } = {}) {
  return `---
title: DemoTool入门教程
成片: ${video}
封面: 上传封面
核心ID: 20261126-DEMOTOOL
status: ${status}
平台: 7
---

## 视频号（示例账号）
| 字段 | 内容 |
| --- | --- |
| 短标题 | DemoTool教程 |
| 描述行 | 一次讲清安装与使用 |
| 封面 | 3:4；4:3 用视频第一帧，不用传 |

\`\`\`text
视频号正文里的 #号不动
#DemoTool #AI工具 #效率
\`\`\`

## 抖音
| 字段 | 内容 |
| --- | --- |
| 标题 | 装好DemoTool，自动化示例 |
| 封面 | 3比4；4比3用首帧 |

\`\`\`
抖音第一行
抖音 #正文标记保留
#DemoTool #AI工具 #效率 #教程 #实测 #多余
\`\`\`

## 小红书（视频版）
| 字段 | 内容 |
| --- | --- |
| 标题 | DemoTool教程｜从安装到上手 |
| 封面 | 3:4 |

\`\`\`
小红书正文
#DemoTool #AI工具
\`\`\`

## 知乎（视频）
| 字段 | 内容 |
| --- | --- |
| 标题 | DemoTool怎么用 |
| 封面 | 16:9 |

\`\`\`
知乎正文
#DemoTool #AI #教程 #效率 #实测 #多余
\`\`\`

## YouTube（AI自媒体）
| 字段 | 内容 |
| --- | --- |
| 标题 | DemoTool入门教程 |
| 封面 | 16:9 |

\`\`\`
YouTube 需确认的完整教程
#DemoTool #AI工具
\`\`\`

## Facebook
| 字段 | 内容 |
| --- | --- |
| 封面 | 16:9 |

\`\`\`
Facebook 正文
#DemoTool #AI工具
\`\`\`

## X（Twitter）
| 字段 | 内容 |
| --- | --- |
| 封面 | 用视频第一帧，不用传 |

\`\`\`
X 正文
#DemoTool #AI工具
\`\`\`

## 置顶评论（发布后手动）
\`\`\`
需要清单的留言 DemoTool
\`\`\`

<!-- EDIT-BLOCK -->
### 编辑说明
- YouTube 中“需确认的完整教程”需确认已公开才保留。
<!-- /EDIT-BLOCK -->
`;
}

function fixture(t, { status = '发布候选', copy = true, name = 'DemoTool' } = {}) {
  const content = temporary(t, 'pubhub-p7-content-');
  const source = join(content, '5-分发变现', '成片');
  const fallback = join(content, '3-内容生产', '短视频', '脚本');
  const packageDir = join(source, name, '成片');
  mkdirSync(join(packageDir, '上传封面'), { recursive: true });
  mkdirSync(fallback, { recursive: true });
  const videoPath = join(packageDir, 'DemoTool教程.mp4');
  writeFileSync(videoPath, Buffer.from('offline-video-fixture'));
  writeFileSync(join(packageDir, '上传封面', '封面-竖版-3比4.png'), png(1080, 1440));
  writeFileSync(join(packageDir, '上封面-不会命中.png'), png(1, 1));
  writeFileSync(join(packageDir, '上传封面', '封面-横版-16比9.jpg'), png(1920, 1080));
  writeFileSync(join(packageDir, '上传封面', '封面-横版-4比3.jpeg'), png(1000, 1000));
  if (copy) writeFileSync(join(packageDir, '发布三件套.md'), markdown({ status }));
  writeFileSync(join(packageDir, '定稿说明.md'), '# 定稿说明');
  return { content, source, fallback, packageDir, videoPath };
}

function options(item) {
  return {
    package_source_dir: item.source,
    package_copy_fallback_dir: item.fallback,
    package_content_root: item.content,
    probeVideo: () => ({ duration: 311.3, width: 1920, height: 1080, rotation: 0, fps: 24, vcodec: 'h264', acodec: 'aac', size: 97_300_000, faststart: true }),
  };
}

function database(t) {
  const directory = temporary(t, 'pubhub-p7-db-');
  const db = openDatabase(join(directory, 'p7.sqlite3'));
  t.after(() => db.close());
  syncAccounts(db, resolve(ROOT, 'config/accounts.example.json'));
  db.prepare("UPDATE accounts SET status='configured',remote_id='fixture-remote',login_required=0 WHERE business_id='ai_media'").run();
  db.prepare("UPDATE accounts SET status='not_connected',remote_id=NULL WHERE id='ai-youtube-main'").run();
  return db;
}

test('三件套解析保留七平台字段、末行话题、置顶评论和条件句', () => {
  const parsed = parseReleasePackageCopy(markdown(), '/fixture/发布三件套.md');
  assert.deepEqual(Object.keys(parsed.platforms), ['channels', 'douyin', 'xhs', 'zhihu', 'youtube', 'facebook', 'x']);
  assert.equal(parsed.platforms.channels.shortTitle, 'DemoTool教程');
  assert.equal(parsed.platforms.channels.body, '一次讲清安装与使用\n视频号正文里的 #号不动');
  assert.deepEqual(parsed.platforms.douyin.topics, ['DemoTool', 'AI工具', '效率', '教程', '实测']);
  assert.match(parsed.platforms.douyin.body, /#正文标记保留/);
  assert.deepEqual(parsed.platforms.zhihu.topics, ['DemoTool', 'AI', '教程', '效率', '实测']);
  assert.match(parsed.platforms.youtube.desc, /#DemoTool #AI工具$/);
  assert.match(parsed.platforms.facebook.body, /#DemoTool #AI工具$/);
  assert.match(parsed.platforms.x.text, /#DemoTool #AI工具$/);
  assert.equal(parsed.platforms.youtube.madeForKids, false);
  assert.equal(parsed.platforms.youtube.visibility, 'public');
  assert.equal(parsed.pinned_comment, '需要清单的留言 DemoTool');
  assert.ok(parsed.platforms.youtube.conditions[0].text.includes('需确认的完整教程'), '条件句定位到正文整句');
  assert.deepEqual(parsed.platforms.channels.cover_ratios, ['3x4']);
  assert.deepEqual(parsed.platforms.x.cover_ratios, []);
  assert.deepEqual(splitTrailingTopics('正文\n#只有 #末行').topics, ['只有', '末行']);
  assert.deepEqual(splitTrailingTopics('正文 #不拆').topics, []);
});

test('标准包、缺件、多视频和旧位置三件套均从临时目录识别', async (t) => {
  const item = fixture(t);
  const db = database(t);
  const missingCopy = join(item.source, '缺三件套', '成片');
  mkdirSync(missingCopy, { recursive: true });
  writeFileSync(join(missingCopy, 'only.mp4'), 'only');
  const multiple = join(item.source, '多视频', '成片');
  mkdirSync(multiple, { recursive: true });
  writeFileSync(join(multiple, 'one.mp4'), 'one');
  writeFileSync(join(multiple, 'two.mp4'), 'two');
  writeFileSync(join(multiple, '发布三件套.md'), markdown());
  const noVideo = join(item.source, '缺视频', '成片');
  mkdirSync(noVideo, { recursive: true });
  writeFileSync(join(noVideo, '发布三件套.md'), markdown());
  const fallbackDir = join(item.source, '旧位置', '成片');
  mkdirSync(fallbackDir, { recursive: true });
  writeFileSync(join(fallbackDir, 'legacy.mp4'), 'legacy');
  writeFileSync(join(item.fallback, '旧项目-发布三件套.md'), markdown({ video: '5-分发变现/成片/旧位置/成片/legacy.mp4' }));
  const rows = await listReleasePackages(db, options(item));
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  assert.equal(byName.DemoTool.status, '可导入');
  assert.equal(byName['缺三件套'].status, '缺三件套');
  assert.equal(byName['多视频'].status, '多个视频');
  assert.equal(byName['缺视频'].status, '缺视频');
  assert.equal(byName['旧位置'].copy_source, '旧位置匹配');
  assert.equal(byName.DemoTool.covers['4x3'].warning.includes('偏差'), true);
  assert.equal(byName.DemoTool.default_content_id, '20261126-demotool');
});

test('符号链接和旧三件套的路径穿越会被拒绝', async (t) => {
  const item = fixture(t);
  const db = database(t);
  const outside = temporary(t, 'pubhub-p7-outside-');
  writeFileSync(join(outside, 'outside.png'), png(1080, 1440));
  rmSync(join(item.packageDir, '上传封面', '封面-竖版-3比4.png'));
  symlinkSync(join(outside, 'outside.png'), join(item.packageDir, '上传封面', '封面-竖版-3比4.png'));
  await assert.rejects(() => listReleasePackages(db, options(item)), /越过允许目录/);
  rmSync(join(item.packageDir, '上传封面', '封面-竖版-3比4.png'));
  writeFileSync(join(item.packageDir, '上传封面', '封面-竖版-3比4.png'), png(1080, 1440));
  rmSync(join(item.packageDir, '发布三件套.md'));
  writeFileSync(join(item.fallback, '穿越-发布三件套.md'), markdown({ video: '../outside.mp4' }));
  await assert.rejects(() => listReleasePackages(db, options(item)), /越过允许目录/);
});

test('首次导入新建资产与工程，跨工程更新任务，重复导入复用版本并跳过已批准', async (t) => {
  const item = fixture(t);
  const db = database(t);
  const firstPackage = (await listReleasePackages(db, options(item)))[0];
  const assetId = Number(db.prepare("INSERT INTO assets(business_id,sha256,path,title) VALUES('ai_media',?,?,?)")
    .run(firstPackage.video.sha256, item.videoPath, '旧资产').lastInsertRowid);
  db.prepare("INSERT INTO projects(id,business_id,asset_id,title) VALUES('OTHER-PROJECT','ai_media',?,'其他工程')").run(assetId);
  const oldJob = Number(db.prepare("INSERT INTO jobs(project_id,account_id,asset_id,copy_json,state) VALUES('OTHER-PROJECT','ai-channels-main',?,'{}','ready')")
    .run(assetId).lastInsertRowid);
  const imported = await importReleasePackage(db, {
    id: firstPackage.id, contentId: firstPackage.default_content_id, title: firstPackage.title,
    plannedAt: '2026-11-27T10:00', platforms: firstPackage.platforms,
  }, options(item));
  assert.equal(imported.updated[0].jobId, oldJob);
  assert.equal(imported.created.length, 6);
  assert.equal(imported.created.find((row) => row.platform === 'youtube').accountUnbound, true);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM asset_versions').get().count, 1);
  assert.equal(db.prepare('SELECT state FROM jobs WHERE id=?').get(oldJob).state, 'draft');
  assert.match(db.prepare('SELECT copy_json FROM jobs WHERE id=?').get(oldJob).copy_json, /DemoTool教程/);
  const facebook = db.prepare("SELECT j.id FROM jobs j JOIN accounts a ON a.id=j.account_id WHERE a.platform='facebook'").get();
  db.prepare("UPDATE jobs SET state='approved',approval_hash='locked' WHERE id=?").run(facebook.id);
  const repeated = await importReleasePackage(db, {
    id: firstPackage.id, contentId: firstPackage.default_content_id, title: firstPackage.title,
    platforms: firstPackage.platforms,
  }, options(item));
  assert.equal(repeated.skipped.some((row) => row.jobId === facebook.id && row.state === 'approved'), true);
  assert.equal(db.prepare('SELECT COUNT(*) count FROM asset_versions').get().count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) count FROM logs WHERE action='package.import'").get().count, 2);
  assert.equal(db.prepare('SELECT pinned_comment FROM projects WHERE id=?').get(firstPackage.default_content_id).pinned_comment, '需要清单的留言 DemoTool');
  const plannedBefore = db.prepare('SELECT planned_at FROM projects WHERE id=?').get(firstPackage.default_content_id).planned_at;
  const guarded = await importReleasePackage(db, {
    id: firstPackage.id, contentId: firstPackage.default_content_id, title: '不应更新', plannedAt: '2030-01-01T08:00', platforms: ['facebook'],
  }, options(item));
  assert.match(guarded.projectUpdateSkipped, /approved/);
  assert.equal(db.prepare('SELECT planned_at FROM projects WHERE id=?').get(firstPackage.default_content_id).planned_at, plannedBefore);
});

test('业务线冲突被拒，待终审包要求 override 并写日志', async (t) => {
  const conflictFixture = fixture(t, { name: '冲突包' });
  const conflictDb = database(t);
  const conflictPackage = (await listReleasePackages(conflictDb, options(conflictFixture)))[0];
  conflictDb.prepare("INSERT INTO assets(business_id,sha256,path,title) VALUES('trade',?,?,?)").run(conflictPackage.video.sha256, conflictFixture.videoPath, '外贸素材');
  await assert.rejects(() => importReleasePackage(conflictDb, {
    id: conflictPackage.id, contentId: conflictPackage.default_content_id, title: conflictPackage.title, platforms: ['douyin'],
  }, options(conflictFixture)), /其他业务线/);

  const pendingFixture = fixture(t, { status: '待用户终审', name: '待终审包' });
  const pendingDb = database(t);
  const pendingPackage = (await listReleasePackages(pendingDb, options(pendingFixture)))[0];
  await assert.rejects(() => importReleasePackage(pendingDb, {
    id: pendingPackage.id, contentId: pendingPackage.default_content_id, title: pendingPackage.title, platforms: ['douyin'],
  }, options(pendingFixture)), /只能预览/);
  await importReleasePackage(pendingDb, {
    id: pendingPackage.id, contentId: pendingPackage.default_content_id, title: pendingPackage.title, platforms: ['douyin'], overrideStatus: true,
  }, options(pendingFixture));
  assert.equal(pendingDb.prepare("SELECT COUNT(*) count FROM logs WHERE action='package.import.override-status'").get().count, 1);
});

test('条件句进入预检 warn，详情与封面读取只返回包内路径', async (t) => {
  const item = fixture(t);
  const db = database(t);
  const found = (await listReleasePackages(db, options(item)))[0];
  const detail = await releasePackageDetail(db, found.id, options(item));
  assert.equal(detail.tasks.length, 7);
  const cover = await readReleasePackageCover(db, found.id, '3x4', options(item));
  assert.deepEqual(cover.body, readFileSync(join(item.packageDir, '上传封面', '封面-竖版-3比4.png')));
  await assert.rejects(() => readReleasePackageCover(db, found.id, '../3x4', options(item)), /比例无效/);
  await importReleasePackage(db, { id: found.id, contentId: found.default_content_id, title: found.title, platforms: ['youtube'] }, options(item));
  const job = db.prepare("SELECT id FROM jobs WHERE account_id='ai-youtube-main'").get();
  const preflight = await runPreflight(db, job.id, {
    exists: () => true,
    sha256File: async () => found.video.sha256,
    probeVideo: () => ({ ...found.video, faststart: true }),
  });
  assert.equal(preflight.checks.some((check) => check.status === 'warn' && check.label.includes('条件句')), true);
  assert.equal((await findReleasePackage(db, found.id, options(item))).id, found.id);
});

test('P7 接口需要口令，列表、详情和封面接口离线可用', async (t) => {
  const item = fixture(t);
  const db = database(t);
  const server = createPublishHubServer({
    db, key: 'p7-local-key', dist: resolve(ROOT, 'dist'), profileRoot: temporary(t, 'pubhub-p7-profile-'),
    releasePackageOptions: options(item),
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/api/release-packages?business=ai_media`)).status, 401);
  const headers = { Authorization: 'Bearer p7-local-key' };
  const listResponse = await fetch(`${base}/api/release-packages?business=ai_media`, { headers });
  assert.equal(listResponse.status, 200);
  const rows = await listResponse.json();
  const detailResponse = await fetch(`${base}/api/release-packages/${rows[0].id}`, { headers });
  assert.equal(detailResponse.status, 200);
  const coverResponse = await fetch(`${base}/api/release-packages/${rows[0].id}/cover/3x4`, { headers });
  assert.equal(coverResponse.status, 200);
  assert.equal(coverResponse.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(`${base}/api/release-packages/${rows[0].id}/cover/..%2F3x4`, { headers })).status, 404);
});

test('封面行自然语言：竖图=3:4、横图=16:9、第一帧不上传；EDIT-BLOCK:BEGIN/END 也能识别', async () => {
  const { coverRequirements, parseReleasePackageCopy } = await import('../server/release-package.mjs');
  assert.deepEqual(coverRequirements('channels', '视频号主页卡片传竖图，分享卡用视频第一帧'), ['3x4']);
  assert.deepEqual(coverRequirements('douyin', '用视频第一帧，不用传'), []);
  assert.deepEqual(coverRequirements('douyin', '上传横图，上传竖图'), ['4x3', '3x4']);
  assert.deepEqual(coverRequirements('douyin', '横版 4:3，竖版 3:4'), ['4x3', '3x4']);
  assert.deepEqual(coverRequirements('youtube', '传横图'), ['16x9']);
  assert.deepEqual(coverRequirements('douyin', ''), ['4x3', '3x4']);
  const md = '---\nstatus: 定稿\n---\n<!-- EDIT-BLOCK:BEGIN -->\n- 末句「关注公众号」需确认已发布，未发布就删掉。\n<!-- EDIT-BLOCK:END -->\n\n## 视频号\n\n| 字段 | 内容 |\n|---|---|\n| 短标题 | 测试短标题六字 |\n\n```\n第一行\n记得关注公众号就能看到。\n\n#甲 #乙\n```\n';
  const parsed = parseReleasePackageCopy(md);
  assert.ok(parsed.editor_notes.includes('需确认'));
  assert.equal(parsed.platforms.channels.conditions[0].text, '记得关注公众号就能看到。');
  assert.deepEqual(parsed.platforms.channels.topics, ['甲', '乙']);
});

test('文件头结构化条件句按平台挂到对应任务', async () => {
  const { parseReleasePackageCopy } = await import('../server/release-package.mjs');
  const md = '---\nstatus: 定稿\n条件句:\n  - 平台: 视频号\n    句子: 关注公众号就能看到。\n    条件: 图文已发布\n    不满足时: 删除这一句\n---\n\n## 视频号\n\n| 字段 | 内容 |\n|---|---|\n| 短标题 | 测试短标题六字 |\n\n```\n正文\n关注公众号就能看到。\n```\n\n## 抖音\n\n| 字段 | 内容 |\n|---|---|\n| 标题 | 抖音标题 |\n\n```\n关注公众号就能看到。\n```\n';
  const parsed = parseReleasePackageCopy(md);
  assert.equal(parsed.header.status, '定稿');
  assert.equal(parsed.header['- 平台'], undefined);
  assert.deepEqual(parsed.platforms.channels.conditions, [{ text: '关注公众号就能看到。', rule: '条件：图文已发布；不满足时：删除这一句' }]);
  assert.equal(parsed.platforms.douyin.conditions, undefined, '只挂到指定平台');
});

const bilibiliDescription = '00:00 开场\n01:30 实战\n\n正文保留 #标记。\n';
const bilibiliMarkdown = `
## B站说明
不会当成发布段落

## B站
| 字段 | 内容 |
| --- | --- |
| 标题 | DemoTool入门教程｜从安装到实战 |
| 类型 | 自制 |
| 分区 | 科技或知识区 |
| 创作声明 | 勾选含 AI 生成内容 |
| 封面 | 传横图，上传页裁 4:3 时居中裁 |

\`\`\`
${bilibiliDescription}
#DemoTool #AI工具 #实战
\`\`\`
`;

test('B站补导逐字保留文案，复用工程与版本且只新增缺失任务', async (t) => {
  const item = fixture(t);
  const db = database(t);
  const [found] = await listReleasePackages(db, options(item));
  const input = { id: found.id, contentId: found.default_content_id, plannedAt: '2026-11-27T10:00', platforms: ['douyin'] };
  await importReleasePackage(db, input, options(item));
  const oldJobs = db.prepare('SELECT * FROM jobs ORDER BY id').all();
  const oldProject = db.prepare('SELECT * FROM projects WHERE id=?').get(input.contentId);
  const oldVersions = db.prepare('SELECT * FROM asset_versions').all();
  writeFileSync(join(item.packageDir, '发布三件套.md'), markdown() + bilibiliMarkdown);
  const onlyMissing = { ...input, missingOnly: true, title: '不应覆盖', plannedAt: '2026-12-01T10:00', platforms: ['douyin', 'bilibili'] };
  const imported = await importReleasePackage(db, onlyMissing, options(item));
  const [{ jobId, platform }] = imported.created;
  assert.equal(platform, 'bilibili');
  assert.equal(imported.skipped[0].jobId, oldJobs[0].id);
  assert.deepEqual(imported.updated, []);
  assert.deepEqual(db.prepare('SELECT * FROM jobs WHERE id<>? ORDER BY id').all(jobId), oldJobs);
  assert.deepEqual(db.prepare('SELECT * FROM projects WHERE id=?').get(input.contentId), oldProject);
  assert.deepEqual(db.prepare('SELECT * FROM asset_versions').all(), oldVersions);
  const job = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  assert.equal(job.state, 'draft');
  assert.equal(job.approval_hash, null);
  assert.equal(job.scheduled_at, oldProject.planned_at);
  const copy = JSON.parse(job.copy_json);
  assert.equal(copy.title, 'DemoTool入门教程｜从安装到实战');
  assert.equal(copy.desc, bilibiliDescription);
  assert.deepEqual(copy.tags, ['DemoTool', 'AI工具', '实战']);
  assert.deepEqual(copy.cover_ratios, ['16x9']);
  assert.equal(copy.original, true);
  assert.equal(copy.declare_ai_generated, true);
  assert.equal(copy.category_hint, '科技或知识区');
  assert.equal(copy.category, undefined);
  const repeated = await importReleasePackage(db, onlyMissing, options(item));
  assert.deepEqual(repeated.created, []);
  assert.deepEqual(db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId), job);
});

test('B站默认优先 4:3 并回退 16:9，预检只提醒人工确认分区', async (t) => {
  const item = fixture(t);
  const db = database(t);
  writeFileSync(join(item.packageDir, '发布三件套.md'), markdown() + bilibiliMarkdown.replace(/^\| 封面 \|[^\n]+\n/m, ''));
  rmSync(join(item.packageDir, '上传封面', '封面-横版-4比3.jpeg'));
  const [found] = await listReleasePackages(db, options(item));
  const { created: [{ jobId }] } = await importReleasePackage(db, { id: found.id, platforms: ['bilibili'] }, options(item));
  const job = db.prepare('SELECT copy_json FROM jobs WHERE id=?').get(jobId);
  const copy = JSON.parse(job.copy_json);
  assert.deepEqual(copy.cover_ratios, ['16x9']);
  const replaceCopy = db.prepare('UPDATE jobs SET copy_json=? WHERE id=?');
  delete copy.cover_ratios;
  Object.assign(copy, { human_reviewed: true, warnings_acknowledged: true });
  replaceCopy.run(JSON.stringify(copy), jobId);
  const preflightOptions = { probeVideo: options(item).probeVideo };
  const result = await runPreflight(db, jobId, preflightOptions);
  assert.equal(result.ready, true);
  assert.deepEqual(result.checks.filter((check) => check.status === 'warn').map((check) => check.label), ['分区需人工确认']);
  assert.equal(result.checks.find((check) => check.id === 'cover-16x9').status, 'pass');
  const assetVersion = db.prepare('SELECT av.cover_set FROM jobs j JOIN asset_versions av ON av.id=j.asset_version_id WHERE j.id=?').get(jobId);
  const coverJob = { platform: 'bilibili', ...assetVersion, copy };
  assert.equal(resolveCover(coverJob, '4x3'), null);
  assert.equal(resolveCover(coverJob, '16x9'), found.covers['16x9'].path);
  const both = { ...coverJob, cover_set: JSON.stringify({ ...JSON.parse(assetVersion.cover_set), '4x3': '/fixture/4x3.png' }) };
  assert.equal(resolveCover(both, '4x3'), '/fixture/4x3.png');
  assert.equal(resolveCover(both, '16x9'), null);
  assert.equal(resolveCover({ ...both, copy: { cover_ratios: ['16x9'] } }, '16x9'), found.covers['16x9'].path);

  replaceCopy.run(JSON.stringify({ ...copy, title: '字'.repeat(81), tags: Array.from({ length: 11 }, (_, index) => `标签${index}`) }), jobId);
  const invalid = await runPreflight(db, jobId, preflightOptions);
  assert.equal(invalid.ready, false);
  const errors = invalid.checks.filter((check) => check.status === 'fail').map((check) => check.detail);
  assert.ok(errors.some((detail) => /81 字，超过上限 80/.test(detail)));
  assert.ok(errors.some((detail) => /标签 11 个，最多 10 个/.test(detail)));
});

test('B站只选择自制和肯定的 AI 声明，找不到选项时记录提示', async () => {
  const control = (textContent) => ({
    textContent, checked: false, getClientRects: () => [{}], getAttribute: () => null,
    click() { this.checked = true; },
  });
  const original = control('自制');
  const ai = control('含 AI 生成内容');
  const unrelated = control('不含 AI 生成内容');
  const notes = [];
  let controls = [original, ai, unrelated];
  const session = { evaluate: async (_tab, expression) => runInNewContext(expression, { document: { querySelectorAll: () => controls } }) };
  const context = { tabId: 1, p: { original: true, declare_ai_generated: true }, log: () => {}, note: (message) => notes.push(message) };
  await fillBilibiliOptions(session, context);
  assert.equal(original.checked, true);
  assert.equal(ai.checked, true);
  assert.equal(unrelated.checked, false);
  assert.deepEqual(notes, []);
  controls = [original, unrelated];
  await fillBilibiliOptions(session, context);
  assert.deepEqual(notes, ['未能确认含 AI 生成内容选项，请人工勾选创作声明']);
});
