import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { imageDimensions } from './articles.mjs';
import { probeVideo, sha256File } from './assets.mjs';
import { withTransaction } from './db.mjs';
import { bilibiliCoverRatio, CONTENT_ID, REQUIRED_COVERS, normalizeCopy, normalizePlannedAt, updateJobDraft } from './publishing.mjs';

export const DEFAULT_PACKAGE_SOURCE_DIR = process.env.PUBHUB_PACKAGE_SOURCE_DIR || '~/publish-hub/videos/';
export const DEFAULT_PACKAGE_COPY_FALLBACK_DIR = process.env.PUBHUB_PACKAGE_COPY_FALLBACK_DIR || '~/publish-hub/scripts/';
export const DEFAULT_PACKAGE_CONTENT_ROOT = process.env.PUBHUB_PACKAGE_CONTENT_ROOT || '~/publish-hub/';

export const PACKAGE_ACCOUNTS = {
  channels: 'ai-channels-main',
  douyin: 'ai-douyin-main',
  bilibili: 'ai-bilibili-main',
  xhs: 'ai-xhs-main',
  zhihu: 'ai-zhihu-main',
  youtube: 'ai-youtube-main',
  facebook: 'ai-facebook-main',
  x: 'ai-x-main',
};

const PLATFORM_PREFIXES = [
  ['channels', '视频号'], ['douyin', '抖音'], ['bilibili', 'B站'], ['xhs', '小红书'], ['zhihu', '知乎'],
  ['youtube', 'YouTube'], ['facebook', 'Facebook'], ['x', 'X'],
];
const READY_STATUSES = new Set(['定稿', '发布候选']);
const IMPORT_LOCKS = new Set();
const COVER_NAMES = {
  '3x4': /^封面-竖版-3比4\.(png|jpe?g)$/i,
  '16x9': /^封面-横版-16比9\.(png|jpe?g)$/i,
  '4x3': /^封面-横版-4比3\.(png|jpe?g)$/i,
};
const COVER_RATIOS = { '3x4': 3 / 4, '16x9': 16 / 9, '4x3': 4 / 3 };

function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

export function expandPackagePath(path) {
  const text = String(path || '');
  return text === '~' ? homedir() : text.startsWith(`~${sep}`) ? resolve(homedir(), text.slice(2)) : resolve(text);
}

function within(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function safeExistingPath(root, base, value, label = '发布包文件') {
  const actualRoot = realpathSync(root);
  const candidate = resolve(base, value);
  if (!within(actualRoot, candidate)) throw new Error(`${label}路径越过允许目录`);
  if (!existsSync(candidate)) return null;
  const actual = realpathSync(candidate);
  if (!within(actualRoot, actual)) throw new Error(`${label}路径越过允许目录`);
  return actual;
}

function scalar(value) {
  const text = String(value ?? '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1);
  return text;
}

export function parsePackageHeader(markdown) {
  const text = String(markdown || '').replace(/^\uFEFF/, '');
  const front = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const firstSection = text.search(/^##\s+/m);
  const headerText = front ? front[1] : firstSection < 0 ? text : text.slice(0, firstSection);
  const lines = headerText.replace(/^---\s*\r?\n/, '').split(/\r?\n/);
  const header = {};
  for (const line of lines) {
    if (/^\s*(?:#|\||---)/.test(line) || /^\s+\S|^\s*-\s/.test(line)) continue;
    const match = /^\s*([^:：]{1,30})\s*[:：]\s*(.*?)\s*$/.exec(line);
    if (match) header[match[1].trim()] = scalar(match[2]);
  }
  return header;
}

function markdownSections(markdown) {
  const text = String(markdown || '');
  const lines = text.split(/(?<=\n)/);
  const headings = [];
  let offset = 0;
  let fenced = false;
  for (const line of lines) {
    if (/^```/.test(line)) fenced = !fenced;
    if (!fenced) {
      const match = /^##\s+(.+?)\s*\r?\n?$/.exec(line);
      if (match) headings.push({ title: match[1].trim(), headingStart: offset, contentStart: offset + line.length });
    }
    offset += line.length;
  }
  return headings.map((item, index) => ({
    ...item,
    content: text.slice(item.contentStart, headings[index + 1]?.headingStart ?? text.length),
  }));
}

function platformForHeading(title) {
  const normalized = String(title || '').replace(/[\s\u3000]+/g, ' ').trim();
  for (const [id, prefix] of PLATFORM_PREFIXES) {
    if (id === 'x') {
      if (/^X(?:\s|[（(]|$)/i.test(normalized)) return id;
    } else if (id === 'bilibili') {
      if (/^B\s?站(?:\s|[（(]|$)/i.test(normalized)) return id;
    } else if (normalized.toLowerCase().startsWith(prefix.toLowerCase())) return id;
  }
  return null;
}

function tableFields(content) {
  const fields = {};
  for (const line of String(content || '').split(/\r?\n/)) {
    const match = /^\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|\s*$/.exec(line);
    if (!match) continue;
    const key = match[1].trim();
    const value = match[2].trim();
    if (!key || key === '字段' || /^[-:]+$/.test(key) || /^[-:]+$/.test(value)) continue;
    fields[key] = value;
  }
  return fields;
}

function firstCodeBlock(content) {
  const match = /^```[^\r\n]*\r?\n([\s\S]*?)^```[ \t]*\r?$/m.exec(String(content || ''));
  return match ? match[1].replace(/\r?\n$/, '') : '';
}

export function splitTrailingTopics(body) {
  const text = String(body || '');
  const lines = text.split(/\r?\n/);
  let index = lines.length - 1;
  while (index >= 0 && !lines[index].trim()) index -= 1;
  const candidate = index >= 0 ? lines[index].trim() : '';
  if (!candidate || !/^(?:#[^\s#]+(?:\s+|$))+$/.test(candidate)) return { body: text, topics: [], topicLine: '' };
  const topics = [...candidate.matchAll(/#([^\s#]+)/g)].map((match) => match[1]);
  lines.splice(index, 1);
  return { body: lines.join('\n'), topics, topicLine: candidate };
}

function editBlock(markdown) {
  // 兼容 <!-- EDIT-BLOCK --> … <!-- /EDIT-BLOCK --> 与真实文件用的 <!-- EDIT-BLOCK:BEGIN --> … <!-- EDIT-BLOCK:END -->
  const match = /<!--\s*EDIT-BLOCK(?:\s*:\s*BEGIN)?\s*-->([\s\S]*?)(?:<!--\s*(?:\/EDIT-BLOCK|END-EDIT-BLOCK|EDIT-BLOCK\s*:\s*END)\s*-->|$)/i.exec(String(markdown || ''));
  return match ? match[1] : '';
}

function conditionRows(editorNotes) {
  const markers = ['需确认', '未发布就删掉', '才保留'];
  const rows = [];
  for (const line of String(editorNotes || '').split(/\r?\n/)) {
    if (!markers.some((marker) => line.includes(marker))) continue;
    const rule = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s*)/, '').trim();
    for (const match of line.matchAll(/[「“『"']([^」”』"']+)[」”』"']/g)) rows.push({ text: match[1], rule });
  }
  return rows.filter((row, index, all) => all.findIndex((item) => item.text === row.text && item.rule === row.rule) === index);
}

// 三件套「封面」行是自然语言：竖图/竖版 = 3:4，横图/横版按平台选择比例；「第一帧 / 不用传」= 该处不上传。
// 结果存进任务 copy.cover_ratios，预检和填写都以它为准；没有「封面」行时沿用平台默认 REQUIRED_COVERS。
export function coverRequirements(platform, coverField) {
  const value = String(coverField || '').trim();
  if (!value) return [...(REQUIRED_COVERS[platform] || [])];
  if (platform === 'bilibili' && /横图/.test(value)) return ['16x9'];
  const required = new Set();
  for (const clause of value.split(/[;；,，、\n]/)) {
    if (/第一帧|首帧|不用传|无需上传/.test(clause)) continue;
    for (const match of clause.matchAll(/(16\s*[:比x]\s*9|4\s*[:比x]\s*3|3\s*[:比x]\s*4)/gi)) {
      required.add(match[1].replace(/\s/g, '').replace(/[:比]/, 'x').toLowerCase());
    }
    if (/竖图|竖版/.test(clause)) required.add('3x4');
    if (/横图|横版/.test(clause) && !/(16\s*[:比x]\s*9|4\s*[:比x]\s*3)/i.test(clause)) required.add(platform === 'douyin' ? '4x3' : '16x9');
  }
  return [...required];
}

// 文件头结构化条件句（创作端约定）：
// 条件句:
//   - 平台: 视频号
//     句子: …
//     条件: …
//     不满足时: 删除这一句
export function headerConditions(markdown) {
  const text = String(markdown || '').replace(/^\uFEFF/, '');
  const front = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || '';
  const lines = front.split(/\r?\n/);
  const start = lines.findIndex((line) => /^条件句\s*[:：]\s*$/.test(line));
  if (start < 0) return [];
  const rows = [];
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (!/^\s/.test(line) && line.trim()) break;
    const item = /^\s*-\s*([^:：]+)[:：]\s*(.*)$/.exec(line);
    const field = /^\s+([^:：-][^:：]*)[:：]\s*(.*)$/.exec(line);
    if (item) { current = {}; rows.push(current); current[item[1].trim()] = scalar(item[2]); }
    else if (field && current) current[field[1].trim()] = scalar(field[2]);
  }
  return rows.filter((row) => row['句子']).map((row) => ({
    platform: platformForHeading(row['平台'] || '') || null,
    text: row['句子'],
    rule: [row['条件'] && `条件：${row['条件']}`, row['不满足时'] && `不满足时：${row['不满足时']}`].filter(Boolean).join('；') || '需人工确认',
  }));
}

export function parseReleasePackageCopy(markdown, sourcePath = '发布三件套.md') {
  const header = parsePackageHeader(markdown);
  const sections = markdownSections(markdown);
  const editorNotes = editBlock(markdown);
  const structured = headerConditions(markdown);
  const conditions = [...conditionRows(editorNotes), ...structured];
  const pinnedSection = sections.find((section) => section.title.startsWith('置顶评论'));
  const pinnedComment = pinnedSection ? (firstCodeBlock(pinnedSection.content) || pinnedSection.content.trim()) : '';
  const parsed = {};
  for (const section of sections) {
    const platform = platformForHeading(section.title);
    if (!platform || parsed[platform]) continue;
    const fields = tableFields(section.content);
    const fullBody = firstCodeBlock(section.content);
    const topics = splitTrailingTopics(fullBody);
    const base = {
      source: `${sourcePath}#${section.title}`,
      human_reviewed: false,
      cover_ratios: coverRequirements(platform, fields['封面']),
    };
    if (['channels', 'douyin', 'xhs', 'zhihu', 'youtube'].includes(platform) && pinnedComment) base.pinned_comment = pinnedComment;
    const searchable = [section.content, ...Object.values(fields), fullBody].join('\n');
    // 条件句定位到正文里含引号文字的那一行，提醒时显示整句而不是引号里的词
    const matchedConditions = conditions.filter((condition) => (!condition.platform || condition.platform === platform) && searchable.includes(condition.text)).map(({ platform: _platform, ...condition }) => condition).map((condition) => {
      const line = fullBody.split(/\r?\n/).find((row) => row.includes(condition.text));
      return line ? { ...condition, text: line.trim() } : condition;
    });
    if (matchedConditions.length) base.conditions = matchedConditions;
    if (platform === 'channels') parsed[platform] = {
      ...base,
      shortTitle: fields['短标题'] || '',
      body: [fields['描述行'], topics.body].filter((value) => value !== undefined && value !== '').join('\n'),
      topics: topics.topics,
    };
    if (platform === 'douyin') parsed[platform] = { ...base, title: fields['标题'] || '', body: topics.body, topics: topics.topics.slice(0, 5) };
    if (platform === 'bilibili') parsed[platform] = {
      ...base, title: fields['标题'] || '', desc: topics.body, tags: topics.topics,
      ...(fields['类型'] === '自制' && { original: true }),
      ...(fields['分区'] && { category_hint: fields['分区'] }),
      ...(/AI\s*生成/i.test(fields['创作声明'] || '') && { declare_ai_generated: true }),
    };
    if (platform === 'xhs') parsed[platform] = { ...base, title: fields['标题'] || '', body: topics.body, topics: topics.topics };
    if (platform === 'zhihu') parsed[platform] = { ...base, title: fields['标题'] || '', body: topics.body, topics: topics.topics.slice(0, 5) };
    if (platform === 'youtube') parsed[platform] = {
      ...base, title: fields['标题'] || '', desc: fullBody, tags: topics.topics,
      madeForKids: false, visibility: 'public', // 默认以非儿童向、公开可见性填写（最终发布仍由人工点击确认）
    };
    if (platform === 'facebook') parsed[platform] = { ...base, body: fullBody };
    if (platform === 'x') parsed[platform] = { ...base, text: fullBody };
  }
  return { header, platforms: parsed, pinned_comment: pinnedComment, editor_notes: editorNotes, conditions };
}

function findCovers(sourceRoot, packageDir) {
  const coverDirectory = safeExistingPath(sourceRoot, packageDir, '上传封面', '封面目录');
  if (!coverDirectory || !lstatSync(coverDirectory).isDirectory()) return {};
  const entries = readdirSync(coverDirectory, { withFileTypes: true });
  const result = {};
  for (const [ratio, pattern] of Object.entries(COVER_NAMES)) {
    const entry = entries.find((item) => (item.isFile() || item.isSymbolicLink()) && pattern.test(item.name));
    if (!entry) continue;
    const path = safeExistingPath(sourceRoot, coverDirectory, entry.name, '封面文件');
    const size = imageDimensions(path);
    if (!size) throw new Error(`无法读取封面尺寸：${entry.name}`);
    const actualRatio = size.width / size.height;
    const deviation = Math.abs(actualRatio / COVER_RATIOS[ratio] - 1);
    result[ratio] = {
      ratio, path, name: basename(path), extension: extname(path).toLowerCase(),
      width: size.width, height: size.height, deviation,
      warning: deviation > 0.03 ? `${ratio.replace('x', ':')}封面实际比例偏差 ${(deviation * 100).toFixed(1)}%` : null,
    };
  }
  return result;
}

function findInPackageCopy(sourceRoot, packageDir) {
  const exact = safeExistingPath(sourceRoot, packageDir, '发布三件套.md', '三件套');
  if (exact && lstatSync(exact).isFile()) return exact;
  const names = readdirSync(packageDir).filter((name) => name !== '发布三件套.md' && /发布三件套.*\.md$/i.test(name)).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return names.length ? safeExistingPath(sourceRoot, packageDir, names[0], '三件套') : null;
}

function walkFallbackMarkdown(root) {
  const files = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && /发布三件套.*\.md$/i.test(entry.name)) files.push(path);
    }
  };
  visit(root);
  return files.sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function fallbackCopyForVideo(fallbackRoot, contentRoot, videoPath) {
  if (!fallbackRoot || !existsSync(fallbackRoot)) return null;
  const actualFallback = realpathSync(fallbackRoot);
  const actualContent = realpathSync(contentRoot);
  for (const path of walkFallbackMarkdown(actualFallback)) {
    const actualCopy = safeExistingPath(actualFallback, dirname(path), basename(path), '旧位置三件套');
    const header = parsePackageHeader(readFileSync(actualCopy, 'utf8'));
    if (!header['成片']) continue;
    const target = safeExistingPath(actualContent, actualContent, header['成片'], '三件套成片');
    if (target && target === videoPath) return actualCopy;
  }
  return null;
}

function videoFiles(sourceRoot, packageDir) {
  return readdirSync(packageDir, { withFileTypes: true })
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && extname(entry.name).toLowerCase() === '.mp4')
    .map((entry) => safeExistingPath(sourceRoot, packageDir, entry.name, '成片文件'))
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function defaultContentId(header, videoPath, date) {
  const core = String(header['核心ID'] || '');
  const matched = core.match(/20\d{2}[-_/]?\d{2}[-_/]?\d{2}/)?.[0]?.replace(/\D/g, '') || date.replace(/-/g, '');
  const words = basename(videoPath || '视频', extname(videoPath || '')).match(/[A-Za-z][A-Za-z0-9]*/g) || ['video'];
  const slug = words.join('-').toLowerCase().replace(/^-+|-+$/g, '') || 'video';
  return `${matched}-${slug}`.slice(0, 80).replace(/-+$/g, '');
}

// 列表每次刷新都会访问全部发布包；按路径+大小+修改时间缓存哈希与规格，避免反复读取大视频。
const VIDEO_CACHE = new Map();

async function inspectVideo(path, options) {
  const stat = statSync(path);
  const cacheKey = `${path}\0${stat.size}\0${stat.mtimeMs}`;
  const useCache = !options.sha256File && !options.probeVideo;
  if (useCache && VIDEO_CACHE.has(cacheKey)) return VIDEO_CACHE.get(cacheKey);
  const result = await inspectVideoUncached(path, options);
  if (useCache && !result.error) VIDEO_CACHE.set(cacheKey, result);
  return result;
}

async function inspectVideoUncached(path, options) {
  const sha = await (options.sha256File || sha256File)(path);
  try {
    const probe = await (options.probeVideo || probeVideo)(path);
    return { path, name: basename(path), sha256: sha, ...probe, error: null };
  } catch (error) {
    return { path, name: basename(path), sha256: sha, size: statSync(path).size, error: error.message };
  }
}

function importedAlready(db, packagePath) {
  for (const row of db.prepare("SELECT detail FROM logs WHERE action='package.import' ORDER BY id DESC").all()) {
    try { if (JSON.parse(row.detail || '{}').packagePath === packagePath) return true; } catch { /* 忽略旧日志 */ }
  }
  return false;
}

async function packageFromDirectory(db, roots, packageDir, options = {}) {
  const stat = statSync(packageDir);
  const videos = videoFiles(roots.source, packageDir);
  const video = videos.length === 1 ? await inspectVideo(videos[0], options) : null;
  let copyPath = findInPackageCopy(roots.source, packageDir);
  if (!copyPath && video) copyPath = fallbackCopyForVideo(roots.fallback, roots.content, video.path);
  const parsed = copyPath ? parseReleasePackageCopy(readFileSync(copyPath, 'utf8'), copyPath) : null;
  const covers = findCovers(roots.source, packageDir);
  const bilibili = parsed?.platforms.bilibili;
  if (bilibili) bilibili.cover_ratios = [bilibiliCoverRatio(covers, bilibili.cover_ratios)];
  const finalNote = safeExistingPath(roots.source, packageDir, '定稿说明.md', '定稿说明');
  const date = String(parsed?.header['核心ID'] || '').match(/20\d{2}[-_/]?\d{2}[-_/]?\d{2}/)?.[0]?.replace(/[-_/]/g, '-').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') || stat.mtime.toISOString().slice(0, 10);
  const title = parsed?.header.title || (video ? basename(video.path, extname(video.path)) : basename(dirname(packageDir)));
  let status = '可导入';
  if (videos.length === 0) status = '缺视频';
  else if (videos.length > 1) status = '多个视频';
  else if (!copyPath) status = '缺三件套';
  else if (!READY_STATUSES.has(String(parsed.header.status || '').trim())) status = '待终审';
  else if (importedAlready(db, packageDir)) status = '已导入';
  const warnings = Object.values(covers).flatMap((cover) => cover.warning ? [cover.warning] : []);
  if (video?.error) warnings.push(`视频规格读取失败：${video.error}`);
  return {
    id: digest(packageDir), name: basename(dirname(packageDir)), path: packageDir, date, status, title,
    default_content_id: video ? defaultContentId(parsed?.header || {}, video.path, date) : '',
    video_count: videos.length, video, video_names: videos.map((path) => basename(path)), covers,
    copy_path: copyPath, copy_name: copyPath ? basename(copyPath) : null,
    copy_status: parsed?.header.status || '', copy_source: copyPath ? (within(roots.source, copyPath) ? '发布包' : '旧位置匹配') : null,
    final_note_path: finalNote, platforms: parsed ? Object.keys(parsed.platforms) : [], parsed, warnings,
  };
}

function rootsFor(db, options = {}) {
  const setting = (key, fallback) => options[key] || db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value || fallback;
  const sourceValue = setting('package_source_dir', DEFAULT_PACKAGE_SOURCE_DIR);
  const fallbackValue = setting('package_copy_fallback_dir', DEFAULT_PACKAGE_COPY_FALLBACK_DIR);
  const contentValue = options.package_content_root || DEFAULT_PACKAGE_CONTENT_ROOT;
  const source = expandPackagePath(sourceValue);
  const fallback = expandPackagePath(fallbackValue);
  let content = expandPackagePath(contentValue);
  if (options.package_source_dir && !options.package_content_root) content = resolve(source, '..', '..');
  return {
    sourceValue, fallbackValue,
    source: existsSync(source) ? realpathSync(source) : source,
    fallback: existsSync(fallback) ? realpathSync(fallback) : fallback,
    content: existsSync(content) ? realpathSync(content) : content,
  };
}

export function releasePackageSettings(db) {
  return {
    package_source_dir: db.prepare("SELECT value FROM settings WHERE key='package_source_dir'").get()?.value || DEFAULT_PACKAGE_SOURCE_DIR,
    package_copy_fallback_dir: db.prepare("SELECT value FROM settings WHERE key='package_copy_fallback_dir'").get()?.value || DEFAULT_PACKAGE_COPY_FALLBACK_DIR,
  };
}

export function updateReleasePackageSettings(db, input) {
  const source = String(input.package_source_dir || '').trim();
  const fallback = String(input.package_copy_fallback_dir || '').trim();
  if (!source || !fallback) throw new Error('发布包来源目录和旧三件套目录不能为空');
  withTransaction(db, () => {
    const put = db.prepare('INSERT INTO settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP');
    put.run('package_source_dir', source);
    put.run('package_copy_fallback_dir', fallback);
    db.prepare("INSERT INTO logs(business_id,action,actor,detail) VALUES('ai_media','package.settings.updated','local-user',?)")
      .run(JSON.stringify({ package_source_dir: source, package_copy_fallback_dir: fallback }));
  });
  return releasePackageSettings(db);
}

export async function listReleasePackages(db, options = {}) {
  const roots = rootsFor(db, options);
  if (!existsSync(roots.source) || !lstatSync(roots.source).isDirectory()) return [];
  const packages = [];
  for (const project of readdirSync(roots.source, { withFileTypes: true })) {
    if (project.isSymbolicLink() || !project.isDirectory()) continue;
    const projectPath = safeExistingPath(roots.source, roots.source, project.name, '发布包项目');
    const candidate = resolve(projectPath, '成片');
    if (!existsSync(candidate)) continue;
    const packageDir = safeExistingPath(roots.source, projectPath, '成片', '成片目录');
    if (!lstatSync(packageDir).isDirectory()) continue;
    packages.push(await packageFromDirectory(db, roots, packageDir, options));
  }
  return packages.sort((a, b) => b.date.localeCompare(a.date) || a.name.localeCompare(b.name, 'zh-CN'));
}

export async function findReleasePackage(db, id, options = {}) {
  if (!/^[a-f0-9]{64}$/.test(String(id || ''))) throw new Error('发布包 ID 无效');
  const item = (await listReleasePackages(db, options)).find((entry) => entry.id === id);
  if (!item) throw new Error('发布包不存在');
  return item;
}

function previewTasks(db, item) {
  if (!item.video || !item.parsed) return [];
  const asset = db.prepare('SELECT id,business_id FROM assets WHERE sha256=?').get(item.video.sha256);
  return Object.entries(item.parsed.platforms).map(([platform, copy]) => {
    const accountId = PACKAGE_ACCOUNTS[platform];
    const account = db.prepare('SELECT id,handle,status,remote_id FROM accounts WHERE id=?').get(accountId);
    const existing = asset ? db.prepare(`SELECT j.id,j.state,j.project_id FROM jobs j WHERE j.asset_id=? AND j.account_id=?
      ORDER BY CASE WHEN j.state='failed' THEN 1 ELSE 0 END,j.id DESC LIMIT 1`).get(asset.id, accountId) : null;
    const action = !existing ? 'new' : ['draft', 'ready', 'failed'].includes(existing.state) ? 'update' : 'skip';
    return {
      platform, account_id: accountId, account: account?.handle || accountId,
      account_unbound: !account || account.status !== 'configured' || !account.remote_id,
      existing_job_id: existing?.id || null, existing_project_id: existing?.project_id || null,
      existing_state: existing?.state || null, action, copy,
    };
  });
}

export async function releasePackageDetail(db, id, options = {}) {
  const item = await findReleasePackage(db, id, options);
  return { ...item, tasks: previewTasks(db, item) };
}

export async function readReleasePackageCover(db, id, ratio, options = {}) {
  if (!Object.hasOwn(COVER_RATIOS, ratio)) throw new Error('封面比例无效');
  const item = await findReleasePackage(db, id, options);
  const cover = item.covers[ratio];
  if (!cover) throw new Error('发布包中没有该封面');
  const actual = safeExistingPath(item.path, dirname(cover.path), basename(cover.path), '封面文件');
  return { body: readFileSync(actual), extension: extname(actual).toLowerCase(), path: actual };
}

function nextAssetVersion(db, assetId) {
  const values = db.prepare('SELECT version FROM asset_versions WHERE asset_id=?').all(assetId)
    .map((row) => /^v(\d+)$/i.exec(row.version)?.[1]).filter(Boolean).map(Number);
  return `v${(values.length ? Math.max(...values) : 0) + 1}`;
}

function importPlatformCopy(copy) {
  return { ...copy };
}

export async function importReleasePackage(db, input, options = {}) {
  const id = String(input.id || '');
  if (IMPORT_LOCKS.has(id)) throw new Error('该发布包正在导入，请勿重复点击');
  IMPORT_LOCKS.add(id);
  try {
    const item = await findReleasePackage(db, id, options);
    if (!item.video || item.video_count !== 1) throw new Error(item.video_count > 1 ? '发布包中有多个 mp4' : '发布包缺少 mp4');
    if (!item.parsed || !item.copy_path) throw new Error('发布包缺少发布三件套');
    const statusReady = READY_STATUSES.has(String(item.parsed.header.status || '').trim());
    if (!statusReady && input.overrideStatus !== true) throw new Error('三件套尚未定稿，只能预览');
    const contentId = String(input.contentId || item.default_content_id || '').trim();
    if (!CONTENT_ID.test(contentId)) throw new Error('内容 ID 只能使用 1–80 位英文、数字、下划线或连字号');
    const missingOnly = input.missingOnly === true;
    const plannedAt = normalizePlannedAt(input.plannedAt);
    const title = String(input.title || item.title || contentId).trim();
    if (!title) throw new Error('工程名称不能为空');
    const requested = [...new Set(Array.isArray(input.platforms) ? input.platforms.map(String) : [])];
    if (!requested.length) throw new Error('请至少选择一个平台');
    for (const platform of requested) if (!item.parsed.platforms[platform] || !PACKAGE_ACCOUNTS[platform]) throw new Error(`发布包不包含平台文案：${platform}`);
    const coverSet = Object.fromEntries(Object.entries(item.covers).map(([ratio, cover]) => [ratio, cover.path]));
    const canonicalCovers = normalizeCopy(coverSet);
    return withTransaction(db, () => {
      let asset = db.prepare('SELECT * FROM assets WHERE sha256=?').get(item.video.sha256);
      if (asset && asset.business_id !== 'ai_media') throw new Error('同一素材已属于其他业务线，拒绝导入');
      const project = db.prepare('SELECT * FROM projects WHERE id=?').get(contentId);
      if (project && project.business_id !== 'ai_media') throw new Error('内容 ID 已属于其他业务线');
      if (project && project.asset_id != null && project.asset_id !== asset?.id) throw new Error('内容 ID 已绑定其他素材');
      if (missingOnly && (!project || project.asset_id == null)) throw new Error('补导需要已有工程和匹配的成片');
      if (!asset) {
        const result = db.prepare(`INSERT INTO assets(
          business_id,sha256,path,title,duration,width,height,rotation,fps,vcodec,acodec,size,faststart,source_note,demo
        ) VALUES('ai_media',?,?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
          item.video.sha256, item.video.path, item.video.name, item.video.duration ?? null, item.video.width ?? null,
          item.video.height ?? null, item.video.rotation ?? 0, item.video.fps ?? null, item.video.vcodec ?? null,
          item.video.acodec ?? null, item.video.size ?? statSync(item.video.path).size,
          item.video.faststart == null ? null : item.video.faststart ? 1 : 0, `发布包：${item.path}`,
        );
        asset = db.prepare('SELECT * FROM assets WHERE id=?').get(Number(result.lastInsertRowid));
      }
      let version = db.prepare('SELECT * FROM asset_versions WHERE asset_id=? ORDER BY id DESC LIMIT 1').get(asset.id);
      const ensureVersion = () => {
        if (version && normalizeCopy(JSON.parse(version.cover_set || '{}')) === canonicalCovers) return version;
        const result = db.prepare(`INSERT INTO asset_versions(asset_id,version,variant,path,cover_set,demo)
          VALUES(?,?, '发布包',?,?,0)`).run(asset.id, nextAssetVersion(db, asset.id), item.video.path, canonicalCovers);
        version = db.prepare('SELECT * FROM asset_versions WHERE id=?').get(Number(result.lastInsertRowid));
        return version;
      };
      if (!missingOnly) ensureVersion();
      let projectUpdateSkipped = null;
      if (!project) {
        db.prepare(`INSERT INTO projects(id,business_id,asset_id,title,master_copy,video_copy,zh_copy,planned_at,pinned_comment,editor_notes,demo)
          VALUES(?,'ai_media',?,?, '', '', '', ?,?,?,0)`).run(contentId, asset.id, title, plannedAt, item.parsed.pinned_comment || null, item.parsed.editor_notes || null);
      } else if (!missingOnly) {
        const protectedJob = db.prepare(`SELECT id,state FROM jobs WHERE project_id=?
          AND state IN ('approved','uploading','filled','submitted','scheduled','published','unknown') ORDER BY id LIMIT 1`).get(contentId);
        if (protectedJob) projectUpdateSkipped = `任务 ${protectedJob.id} 已处于 ${protectedJob.state}，工程素材和计划时间未更新`;
        else db.prepare(`UPDATE projects SET asset_id=?,title=?,planned_at=?,pinned_comment=?,editor_notes=? WHERE id=?`)
          .run(asset.id, title, plannedAt, item.parsed.pinned_comment || null, item.parsed.editor_notes || null, contentId);
      }
      const result = { packageId: id, contentId, assetId: asset.id, assetVersionId: version?.id ?? null, projectUpdateSkipped, created: [], updated: [], skipped: [] };
      for (const platform of requested) {
        const accountId = PACKAGE_ACCOUNTS[platform];
        const account = db.prepare('SELECT * FROM accounts WHERE id=?').get(accountId);
        if (!account || account.business_id !== 'ai_media') throw new Error(`平台账号不存在：${accountId}`);
        const copy = importPlatformCopy(item.parsed.platforms[platform]);
        const existing = db.prepare(`SELECT j.id,j.state,j.project_id FROM jobs j WHERE j.asset_id=? AND j.account_id=?
          ORDER BY CASE WHEN j.state='failed' THEN 1 ELSE 0 END,j.id DESC LIMIT 1`).get(asset.id, accountId);
        const accountUnbound = account.status !== 'configured' || !account.remote_id;
        if (!existing) {
          result.assetVersionId = missingOnly ? ensureVersion().id : version.id;
          const inserted = db.prepare(`INSERT INTO jobs(project_id,account_id,asset_id,asset_version_id,copy_json,scheduled_at,state,demo)
            VALUES(?,?,?,?,?,?,'draft',0)`).run(contentId, accountId, asset.id, version.id, normalizeCopy(copy), missingOnly ? project.planned_at : plannedAt);
          result.created.push({ jobId: Number(inserted.lastInsertRowid), platform, accountId, accountUnbound });
        } else if (!missingOnly && ['draft', 'ready', 'failed'].includes(existing.state)) {
          // failed 任务没有进入平台的已填写状态，可用新文案重置为草稿重新走预检和批准
          updateJobDraft(db, existing.id, { copy, assetId: asset.id, assetVersionId: version.id, scheduledAt: plannedAt });
          db.prepare("UPDATE jobs SET state='draft',checks_json=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(existing.id);
          result.updated.push({ jobId: existing.id, platform, accountId, projectId: existing.project_id, accountUnbound });
        } else {
          result.skipped.push({ jobId: existing.id, platform, accountId, projectId: existing.project_id, state: existing.state, reason: missingOnly ? '已有任务' : '已在流程中，未更新' });
        }
      }
      if (!statusReady && input.overrideStatus === true) {
        db.prepare("INSERT INTO logs(business_id,project_id,asset_id,action,actor,detail) VALUES('ai_media',?,?, 'package.import.override-status','local-user',?)")
          .run(contentId, asset.id, JSON.stringify({ packagePath: item.path, originalStatus: item.parsed.header.status || '' }));
      }
      db.prepare("INSERT INTO logs(business_id,project_id,asset_id,action,actor,detail) VALUES('ai_media',?,?, 'package.import','local-user',?)")
        .run(contentId, asset.id, JSON.stringify({
          packagePath: item.path, contentId,
          createdJobIds: result.created.map((row) => row.jobId),
          updatedJobIds: result.updated.map((row) => row.jobId),
          skippedJobIds: result.skipped.map((row) => row.jobId),
          projectUpdateSkipped,
        }));
      return result;
    });
  } finally {
    IMPORT_LOCKS.delete(id);
  }
}
