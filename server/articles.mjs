import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fillWechatArticle } from './browser/wechat-article.mjs';
import { fillZhihuArticle } from './browser/zhihu-article.mjs';
import { prepareZhihuMarkdown } from './zhihu-markdown.mjs';
import { acquireAccountLock, releaseAccountLock } from './browser/account-lock.mjs';

export const ARTICLE_ACCOUNT_ID = 'ai-wechat-main';
export const ZHIHU_ARTICLE_ACCOUNT_ID = 'ai-zhihu-main';
export const DEFAULT_ARTICLE_SOURCE = process.env.PUBHUB_ARTICLE_SOURCE_DIR || '~/publish-hub/articles/';
export const DEFAULT_ARTICLE_AUTHOR = process.env.PUBHUB_DEFAULT_AUTHOR || '示例作者';
const READY_STATUS = '发布候选';
const BLOCK_TAGS = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul']);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function expandHome(path) {
  return path === '~' ? homedir() : path.startsWith(`~${sep}`) ? resolve(homedir(), path.slice(2)) : resolve(path);
}

function within(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function safePath(root, base, value, { mustExist = true } = {}) {
  if (!value || typeof value !== 'string') return null;
  const rootPath = realpathSync(root);
  const candidate = resolve(base, value);
  if (!within(rootPath, candidate)) throw new Error('文章文件路径越过来源目录');
  if (!existsSync(candidate)) return mustExist ? null : candidate;
  const actual = realpathSync(candidate);
  if (!within(rootPath, actual)) throw new Error('文章文件路径越过来源目录');
  return actual;
}

function scalar(value) {
  const text = String(value ?? '').trim();
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) return text.slice(1, -1);
  return text;
}

export function parseFinalMarkdown(markdown) {
  const normalized = String(markdown || '').replace(/^\uFEFF/, '');
  let meta = {};
  let body = normalized;
  if (normalized.startsWith('---\n') || normalized.startsWith('---\r\n')) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(normalized);
    if (match) {
      meta = Object.fromEntries(match[1].split(/\r?\n/).flatMap((line) => {
        if (!line.trim() || /^\s*#/.test(line)) return [];
        const index = line.indexOf(':');
        return index < 0 ? [] : [[line.slice(0, index).trim(), scalar(line.slice(index + 1))]];
      }));
      body = normalized.slice(match[0].length);
    }
  }
  // 终审稿正文通常是「# 标题」后接「> 摘要：…」，取正文前 30 行内第一条摘要行。
  const summaryLine = body.split(/\r?\n/).slice(0, 30).find((line) => /^>\s*摘要\s*[：:]/.test(line));
  const summaryMatch = /^>\s*摘要\s*[：:]\s*(.*)$/.exec(summaryLine || '');
  return { meta, body, summary: summaryMatch ? summaryMatch[1].trim() : '' };
}

function walkFinalMarkdown(root) {
  const result = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && entry.name.endsWith('_终审稿.md')) result.push(path);
    }
  };
  visit(root);
  return result.sort((left, right) => left.localeCompare(right, 'zh-CN'));
}

function latestMatchingHtml(directory, prefixes, preview) {
  const files = readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile() && /\.html?$/i.test(entry.name))
    .filter((entry) => prefixes.some((prefix) => entry.name.startsWith(prefix)))
    // 预览页（…_预览.html）同样含「_排版_」，找排版 HTML 时必须排除。
    .filter((entry) => preview ? /_预览\.html?$/i.test(entry.name) : /_排版_[^/]*\.html?$/i.test(entry.name) && !/_预览\.html?$/i.test(entry.name))
    .map((entry) => ({ path: resolve(directory, entry.name), mtime: statSync(resolve(directory, entry.name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime || left.path.localeCompare(right.path, 'zh-CN'));
  return files[0]?.path || null;
}

function pngDimensions(buffer) {
  if (buffer.length < 24 || buffer.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function jpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) break;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    }
    offset += length + 2;
  }
  return null;
}

export function imageDimensions(path) {
  if (!path || !existsSync(path)) return null;
  const buffer = readFileSync(path);
  return pngDimensions(buffer) || jpegDimensions(buffer);
}

// 封面文件默认按以下命名约定匹配：
// {终审稿文件名去掉_终审稿}_公众号封面.png，修改版 _v2/_v3… 递增；_待确认 不自动选用。
export function coverCandidates(directory, base) {
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escape(base)}_公众号封面(?:_v(\\d+))?\\.(png|jpe?g)$`, 'i');
  let names = [];
  try { names = readdirSync(directory); } catch { return { exact: [], suspects: [] }; }
  const exact = names.map((name) => ({ name, match: pattern.exec(name) }))
    .filter((item) => item.match)
    .map((item) => ({ name: item.name, version: item.match[1] ? Number(item.match[1]) : 1 }))
    .sort((a, b) => b.version - a.version);
  const date = (base.match(/^\d{4}-\d{2}-\d{2}/) || [''])[0];
  const suspects = names.filter((name) => /_公众号封面/.test(name) && /\.(png|jpe?g)$/i.test(name)
    && !exact.some((item) => item.name === name) && (!date || name.startsWith(date)));
  return { exact, suspects };
}

function resolveCover(root, directory, base, configured) {
  if (configured) return safePath(root, directory, configured);
  const best = coverCandidates(directory, base).exact.find((item) => !/_待确认/.test(item.name));
  return best ? safePath(root, directory, best.name) : null;
}

function articleFromMarkdown(root, markdownPath) {
  const relativeMarkdown = relative(root, markdownPath).split(sep).join('/');
  const markdownText = readFileSync(markdownPath, 'utf8');
  const parsed = parseFinalMarkdown(markdownText);
  const directory = dirname(markdownPath);
  const base = basename(markdownPath).replace(/_终审稿\.md$/i, '');
  const title = String(parsed.meta.title || base).trim();
  const prefixes = [...new Set([title, base].filter(Boolean))];
  const configuredHtml = parsed.meta.html ? safePath(root, directory, String(parsed.meta.html)) : null;
  const htmlPath = configuredHtml || latestMatchingHtml(directory, prefixes, false);
  const previewPath = latestMatchingHtml(directory, prefixes, true) || htmlPath;
  const coverPath = resolveCover(root, directory, base, parsed.meta.cover ? String(parsed.meta.cover) : '');
  const coverOptions = coverCandidates(directory, base);
  const cover = imageDimensions(coverPath);
  const html = htmlPath ? readFileSync(htmlPath, 'utf8') : '';
  const htmlStat = htmlPath ? statSync(htmlPath) : null;
  const status = String(parsed.meta.status || '').trim();
  const releaseReady = parsed.meta.release_ready === true;
  const stat = statSync(markdownPath);
  const processed = html ? removeDuplicateOpeningTitle(html, title) : { removed: false, firstText: '' };
  return {
    id: sha256(relativeMarkdown), relativeMarkdown, markdownPath, htmlPath, previewPath, coverPath, sourceRoot: root,
    title, author: String(parsed.meta.author || '').trim(), status, releaseReady,
    fillable: status === READY_STATUS || releaseReady,
    summary: parsed.summary, date: String(parsed.meta.date || stat.mtime.toISOString().slice(0, 10)),
    htmlBytes: html ? Buffer.byteLength(html) : 0,
    htmlSha256: htmlPath ? sha256(html) : null,
    htmlMtimeMs: htmlStat ? htmlStat.mtimeMs : null,
    markdownSha256: sha256(markdownText),
    markdownMtimeMs: stat.mtimeMs,
    inlineImageCount: (html.match(/<img\b[^>]*\bsrc\s*=\s*["']data:image\//gi) || []).length,
    cover: cover ? { ...cover, name: basename(coverPath), ratio: cover.width / cover.height } : null,
    coverOptions: coverOptions.exact.map((item) => item.name), coverSuspects: coverOptions.suspects,
    titleMatched: processed.removed,
    firstText: processed.firstText,
  };
}

export function listArticles({ sourceDir = DEFAULT_ARTICLE_SOURCE } = {}) {
  const root = expandHome(sourceDir);
  if (!existsSync(root) || !lstatSync(root).isDirectory()) return [];
  const actualRoot = realpathSync(root);
  return walkFinalMarkdown(actualRoot).map((path) => articleFromMarkdown(actualRoot, path))
    .sort((left, right) => right.date.localeCompare(left.date) || left.title.localeCompare(right.title, 'zh-CN'));
}

function resumableTask(db, id) {
  const row = db.prepare(`SELECT id,state,step,fields_json FROM article_fill_tasks
    WHERE article_id=? AND platform='zhihu' AND account_id=?
    AND NOT (state='failed' AND step IN ('opening','title','body'))
    ORDER BY id DESC LIMIT 1`).get(id, ZHIHU_ARTICLE_ACCOUNT_ID);
  if (row?.state !== 'failed' || !['images','verify'].includes(row.step)) return null;
  const fields = JSON.parse(row.fields_json);
  if (fields.import_mode !== 'markdown' || db.prepare("SELECT 1 FROM article_posts WHERE article_id=? AND platform='zhihu'").get(id)) return null;
  return { id:row.id, fields };
}

function parseSqliteTimestamp(value) {
  if (!value) return NaN;
  const text = String(value).trim();
  return Date.parse(text.includes('T') ? text : `${text.replace(' ', 'T')}Z`);
}

function isArticleFillStale(article, task, platform) {
  if (!article || !task || task.state !== 'filled') return false;
  let saved = {};
  try { saved = JSON.parse(task.fields_json || '{}') || {}; } catch { saved = {}; }
  if (article.htmlSha256) {
    if (saved.html_sha256) {
      if (saved.html_sha256 !== article.htmlSha256) return true;
    } else if (article.htmlMtimeMs && task.completed_at) {
      const completedMs = parseSqliteTimestamp(task.completed_at);
      if (Number.isFinite(completedMs) && article.htmlMtimeMs > completedMs) return true;
    }
  }
  if ((platform === 'csdn' || saved.import_mode === 'markdown' || !article.htmlSha256) && article.markdownSha256) {
    if (saved.markdown_sha256) {
      if (saved.markdown_sha256 !== article.markdownSha256) return true;
    } else if (!article.htmlSha256 && article.markdownMtimeMs && task.completed_at) {
      const completedMs = parseSqliteTimestamp(task.completed_at);
      if (Number.isFinite(completedMs) && article.markdownMtimeMs > completedMs) return true;
    }
  }
  return false;
}

export function publicArticle(article, db = null) {
  const result = {
    id: article.id, title: article.title, author: article.author, date: article.date,
    status: article.fillable ? READY_STATUS : (article.status || '待用户终审'),
    release_ready: article.releaseReady, fillable: article.fillable,
    html_exists: Boolean(article.htmlPath), html_bytes: article.htmlBytes,
    inline_image_count: article.inlineImageCount, summary: article.summary,
    summary_length: article.summary.length, cover_exists: Boolean(article.coverPath),
    cover_name: article.cover?.name || null, cover_width: article.cover?.width || null,
    cover_height: article.cover?.height || null, cover_ratio: article.cover?.ratio || null,
    preview_exists: Boolean(article.previewPath), title_matched: article.titleMatched,
    first_text: article.firstText,
  };
  if (db) result.platforms = Object.fromEntries(['wechat_mp', 'zhihu', 'csdn'].map((platform) => {
    const accountId = platform === 'wechat_mp' ? ARTICLE_ACCOUNT_ID : platform === 'zhihu' ? ZHIHU_ARTICLE_ACCOUNT_ID : 'ai-csdn-main';
    const task = db.prepare('SELECT state,fields_json,completed_at FROM article_fill_tasks WHERE article_id=? AND platform=? AND account_id=? ORDER BY id DESC LIMIT 1').get(article.id, platform, accountId);
    const post = db.prepare('SELECT state,confirmed_at,url FROM article_posts WHERE article_id=? AND platform=?').get(article.id, platform);
    return [platform, { ...(platform === 'zhihu' ? {resume_task_id:resumableTask(db,article.id)?.id} : {}), state: post?.state || (task?.state === 'filled' ? 'filled' : article.fillable ? (platform === 'zhihu' ? 'transferable' : 'fillable') : null), task_state: task?.state || null, stale: !post && task?.state === 'filled' ? isArticleFillStale(article, task, platform) : false, confirmed_at: post?.confirmed_at || null, url: post?.url || null }];
  }));
  return result;
}

export function allowArticleRefill(db, article, platform) {
  const accounts = { wechat_mp: ARTICLE_ACCOUNT_ID, zhihu: ZHIHU_ARTICLE_ACCOUNT_ID, csdn: 'ai-csdn-main' };
  const articleId = typeof article === 'string' ? article : article?.id;
  if (!/^[a-f0-9]{64}$/.test(String(articleId || '')) || !Object.hasOwn(accounts, platform)) throw new Error('文章或平台无效');
  const accountId = accounts[platform];
  if (db.prepare('SELECT 1 FROM article_posts WHERE article_id=? AND platform=?').get(articleId, platform)) throw new Error('已有发布记录，不能重新填写');
  const task = db.prepare('SELECT id,state,fields_json,completed_at FROM article_fill_tasks WHERE article_id=? AND platform=? AND account_id=? ORDER BY id DESC LIMIT 1').get(articleId, platform, accountId);
  if (!task || task.state !== 'filled') throw new Error('当前任务不是已填写状态');
  const stale = typeof article === 'object' ? isArticleFillStale(article, task, platform) : false;
  const reason = `用户要求重新填写（${stale ? '文章已更新' : '文章未更新'}）；原状态 filled`;
  db.prepare("UPDATE article_fill_tasks SET state='failed',failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='filled'").run(reason, task.id);
  writeArticleLog(db, 'article.fill.allow_refill', { articleId, platform, accountId, taskId: task.id, stale, previousState: 'filled' });
  return { allowed: true, stale, task_id: task.id };
}

export function clearUnknownArticleTask(db, articleId, platform) {
  const accounts = { wechat_mp: ARTICLE_ACCOUNT_ID, zhihu: ZHIHU_ARTICLE_ACCOUNT_ID, csdn: 'ai-csdn-main' };
  if (!/^[a-f0-9]{64}$/.test(String(articleId || '')) || !Object.hasOwn(accounts, platform)) throw new Error('文章或平台无效');
  const accountId = accounts[platform];
  if (db.prepare('SELECT 1 FROM article_posts WHERE article_id=? AND platform=? AND account_id=?').get(articleId, platform, accountId)) throw new Error('已有发布记录，不能重新填写');
  const task = db.prepare('SELECT id,state FROM article_fill_tasks WHERE article_id=? AND platform=? AND account_id=? ORDER BY id DESC LIMIT 1').get(articleId, platform, accountId);
  if (!task || task.state !== 'unknown') throw new Error('当前任务不是待核实状态');
  db.prepare("UPDATE article_fill_tasks SET state='failed',failure_reason='用户已核实并允许重新填写；原记录：' || COALESCE(failure_reason,''),updated_at=CURRENT_TIMESTAMP WHERE id=? AND state='unknown'").run(task.id);
  return { cleared: true };
}

export function findArticle(id, options = {}) {
  if (!/^[a-f0-9]{64}$/.test(String(id || ''))) throw new Error('文章 ID 无效');
  const article = listArticles(options).find((item) => item.id === id);
  if (!article) throw new Error('文章不存在');
  return article;
}

function decodeEntities(text) {
  return text.replace(/&nbsp;|&#160;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, value) => String.fromCodePoint(Number(value)))
    .replace(/&#x([\da-f]+);/gi, (_, value) => String.fromCodePoint(Number.parseInt(value, 16)));
}

function visibleText(html) {
  return decodeEntities(html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

// 正文核对用：样式表、脚本、文档头不是可见正文，先整体去掉，避免误报不一致。
export function htmlVisibleText(html) { return visibleText(String(html || '').replace(/<(style|script|head|title)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')); }

export function zhihuPreviewHtml(html) {
  const stats = { cards: 0, colors: 0, svg: 0, table: 0, media: 0 };
  let output = String(html || '');
  stats.cards = (output.match(/style\s*=\s*["'][^"']*(?:background(?:-color)?|border)\s*:/gi) || []).length;
  stats.colors = (output.match(/style\s*=\s*["'][^"']*(?:^|;)\s*color\s*:/gi) || []).length;
  output = output.replace(/<(svg|table|iframe|video)\b[^>]*>[\s\S]*?<\/\1\s*>|<(iframe|video)\b[^>]*\/?>/gi, (match, paired, single) => {
    const type = String(paired || single).toLowerCase(); stats[type === 'svg' ? 'svg' : type === 'table' ? 'table' : 'media'] += 1;
    return `<p>（此处 ${type} 知乎不支持，粘贴后可能丢失）</p>`;
  });
  output = output.replace(/<(section|span|div)\b[^>]*>/gi, '').replace(/<\/(section|span|div)>/gi, '');
  const allowed = new Set(['h1','h2','h3','h4','p','br','strong','b','em','i','u','s','blockquote','ul','ol','li','a','img','hr','code','pre']);
  output = output.replace(/<\/?([a-z][\w-]*)\b([^>]*)>/gi, (tag, name, attrs) => {
    const lower = name.toLowerCase(); if (!allowed.has(lower)) return '';
    if (tag.startsWith('</')) return `</${lower}>`;
    let safe = '';
    if (lower === 'a') { const href = attrs.match(/\bhref\s*=\s*(["'])(.*?)\1/i); if (href) safe = ` href="${href[2].replace(/"/g, '&quot;')}"`; }
    if (lower === 'img') { const src = attrs.match(/\bsrc\s*=\s*(["'])(.*?)\1/i); if (src) safe = ` src="${src[2].replace(/"/g, '&quot;')}"`; }
    return `<${lower}${safe}${/\/$/.test(attrs.trim()) ? '/' : ''}>`;
  });
  return { html: output, stats, degraded_count: stats.cards + stats.colors + stats.svg + stats.table + stats.media };
}

function comparableTitle(value) {
  return String(value || '').replace(/[\s\u3000]+/g, '');
}

function firstTextBlock(html) {
  const tokens = /<!--[\s\S]*?-->|<![^>]*>|<\/?[a-zA-Z][^>]*>|[^<]+/g;
  const stack = [];
  const nodes = [];
  let candidate = null;
  let match;
  while ((match = tokens.exec(html))) {
    const token = match[0];
    if (token.startsWith('<!--') || token.startsWith('<!')) continue;
    if (token.startsWith('</')) {
      const tag = /^<\/\s*([\w:-]+)/.exec(token)?.[1]?.toLowerCase();
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        if (stack[index].tag === tag) {
          const [node] = stack.splice(index, 1);
          node.closeStart = match.index;
          node.end = tokens.lastIndex;
          break;
        }
      }
      continue;
    }
    if (token.startsWith('<')) {
      const tag = /^<\s*([\w:-]+)/.exec(token)?.[1]?.toLowerCase();
      if (!tag) continue;
      const node = { tag, start: match.index, openEnd: tokens.lastIndex, closeStart: tokens.lastIndex, end: tokens.lastIndex };
      nodes.push(node);
      if (!VOID_TAGS.has(tag) && !/\/\s*>$/.test(token)) stack.push(node);
      continue;
    }
    if (!candidate && visibleText(token) && !stack.some((node) => ['script', 'style'].includes(node.tag))) {
      candidate = [...stack].reverse().find((node) => BLOCK_TAGS.has(node.tag)) || null;
    }
  }
  for (const node of stack) { node.closeStart = html.length; node.end = html.length; }
  return candidate;
}

export function removeDuplicateOpeningTitle(html, title) {
  const node = firstTextBlock(String(html || ''));
  if (!node) return { html: String(html || ''), removed: false, firstText: '' };
  const firstText = visibleText(String(html).slice(node.openEnd, node.closeStart));
  const removed = Boolean(firstText) && comparableTitle(firstText) === comparableTitle(title);
  return {
    html: removed ? `${String(html).slice(0, node.start)}${String(html).slice(node.end)}` : String(html),
    removed, firstText,
  };
}

function check(id, label, status, detail) {
  return { id, label, status, detail };
}

export function articlePreflight(article, fields, account) {
  const title = String(fields.title || '').trim();
  const author = String(fields.author || '').trim();
  const summary = String(fields.summary || '').trim();
  const ratioOk = article.cover && Math.abs(article.cover.ratio / 2.35 - 1) <= 0.03;
  const opening = article.htmlPath ? removeDuplicateOpeningTitle(readFileSync(article.htmlPath, 'utf8'), title) : { removed: false, firstText: '' };
  const checks = [
    check('release-ready', '终审稿状态为发布候选', article.fillable ? 'pass' : 'fail', article.status || '未标记'),
    check('html', '正文来源', fields.import_mode === 'markdown' || article.htmlPath ? 'pass' : 'fail', fields.import_mode === 'markdown' ? '使用 Markdown 终审稿' : article.htmlPath ? `${article.htmlBytes} 字节` : '缺少排版 HTML'),
    check('opening-title', '正文开头重复标题', opening.removed ? 'pass' : 'warn', opening.removed ? '已识别，粘贴前会删除这一段' : `首个文字块为「${opening.firstText || '空'}」，将原样保留`),
    check('title', '标题不超过 64 字', title && title.length <= 64 ? 'pass' : 'fail', `${title.length} / 64`),
    check('author', '作者不超过 8 字', author && author.length <= 8 ? 'pass' : 'fail', `${author.length} / 8`),
    check('summary', '摘要不超过 120 字', summary && summary.length <= 120 ? 'pass' : 'fail', `${summary.length} / 120`),
    check('cover', '封面存在且接近 2.35:1', ratioOk ? 'pass' : 'fail', article.cover ? `${article.cover.width}×${article.cover.height} · ${article.cover.ratio.toFixed(3)}:1` : '缺少封面'),
    check('images', `正文 ${article.inlineImageCount} 张内嵌图片`, 'pass', article.inlineImageCount ? '粘贴后需确认已全部转存' : '正文没有内嵌图片'),
    check('identity', '账号身份已绑定', account?.remote_id ? 'pass' : 'fail', account?.remote_id ? `${account.handle} · ${account.remote_id}` : 'ai-wechat-main 尚未绑定'),
    check('reviewed', '已人工审核文章与封面', fields.reviewed === true ? 'pass' : 'fail', fields.reviewed === true ? '已确认' : '请人工勾选'),
  ];
  return { checks, can_fill: checks.every((item) => item.status !== 'fail') };
}

export function ensureArticleDefaults(db) {
  db.prepare(`INSERT OR IGNORE INTO settings (key,value) VALUES ('article_source_dir',?)`).run(DEFAULT_ARTICLE_SOURCE);
  const account = db.prepare('SELECT id FROM accounts WHERE id = ?').get(ARTICLE_ACCOUNT_ID);
  if (account) db.prepare(`INSERT OR IGNORE INTO account_publish_defaults
    (account_id,author,original_enabled,original_author,original_quick_reprint,original_acknowledge,reward_enabled,reward_account)
    VALUES (?,?,1,?,1,1,1,?)`).run(ARTICLE_ACCOUNT_ID, DEFAULT_ARTICLE_AUTHOR, DEFAULT_ARTICLE_AUTHOR, DEFAULT_ARTICLE_AUTHOR);
  const zhihu = db.prepare('SELECT id FROM accounts WHERE id = ?').get(ZHIHU_ARTICLE_ACCOUNT_ID);
  if (zhihu) db.prepare(`INSERT OR IGNORE INTO account_publish_defaults
    (account_id,author,original_enabled,original_author,original_quick_reprint,original_acknowledge,reward_enabled,reward_account,paid_enabled,paid_price,paid_trial_ratio)
    VALUES (?,'',0,'',0,0,1,'',1,NULL,NULL)`).run(ZHIHU_ARTICLE_ACCOUNT_ID);
}

export function articleSourceDir(db, options = {}) {
  if (options.sourceDir) return options.sourceDir;
  ensureArticleDefaults(db);
  return db.prepare("SELECT value FROM settings WHERE key='article_source_dir'").get()?.value || DEFAULT_ARTICLE_SOURCE;
}

export function getArticlePublishDefaults(db, accountId = ARTICLE_ACCOUNT_ID) {
  ensureArticleDefaults(db);
  const row = db.prepare('SELECT * FROM account_publish_defaults WHERE account_id = ?').get(accountId);
  if (!row) throw new Error('文章发布默认设置不存在');
  return {
    account_id: row.account_id, author: row.author,
    original: { enabled: Boolean(row.original_enabled), author: row.original_author, quick_reprint: Boolean(row.original_quick_reprint), acknowledge: Boolean(row.original_acknowledge) },
    reward: { enabled: Boolean(row.reward_enabled), account: row.reward_account },
    paid: { enabled: Boolean(row.paid_enabled), price: row.paid_price || '', trial_ratio: row.paid_trial_ratio || '' },
    source_dir: db.prepare("SELECT value FROM settings WHERE key='article_source_dir'").get()?.value || DEFAULT_ARTICLE_SOURCE,
    updated_at: row.updated_at,
  };
}

export function updateZhihuPublishDefaults(db, input) {
  const current = getArticlePublishDefaults(db, ZHIHU_ARTICLE_ACCOUNT_ID);
  const rewardEnabled = input.reward?.enabled ?? current.reward.enabled;
  const paid = { enabled: input.paid?.enabled ?? current.paid.enabled, price: String(input.paid?.price ?? current.paid.price).trim(), trial_ratio: String(input.paid?.trial_ratio ?? current.paid.trial_ratio).trim() };
  db.prepare('UPDATE account_publish_defaults SET reward_enabled=?,paid_enabled=?,paid_price=?,paid_trial_ratio=?,updated_at=CURRENT_TIMESTAMP WHERE account_id=?')
    .run(rewardEnabled ? 1 : 0, paid.enabled ? 1 : 0, paid.price || null, paid.trial_ratio || null, ZHIHU_ARTICLE_ACCOUNT_ID);
  db.prepare(`INSERT INTO logs(business_id,action,actor,detail,demo) VALUES('ai_media','zhihu.article.defaults.updated','local-user',?,0)`).run(JSON.stringify({ reward: { enabled: rewardEnabled }, paid }));
  return getArticlePublishDefaults(db, ZHIHU_ARTICLE_ACCOUNT_ID);
}

export function zhihuArticlePreflight(article, fields, account, defaults) {
  const title = String(fields.title ?? article.title).trim(); const topics = (fields.topics || []).map((x) => String(x).trim()).filter(Boolean);
  const raw = article.htmlPath ? readFileSync(article.htmlPath, 'utf8') : ''; const duplicate = removeDuplicateOpeningTitle(raw, article.title); const preview = zhihuPreviewHtml(duplicate.html);
  let markdownCheck = null;
  if (fields.import_mode === 'markdown') {
    try {
      const {imageCount, skipped} = prepareZhihuMarkdown(article, article.sourceRoot);
      markdownCheck = check('markdown', 'Markdown 图文预检', skipped.length ? 'warn' : 'pass',
        `${skipped.length ? '跳过原稿第 ' + skipped.join('、') + ' 张图片，' : ''}待上传 ${imageCount} 张本地图片；实验功能需人工检查排版`);
    }
    catch (error) { markdownCheck = check('markdown', 'Markdown 图文预检', 'fail', error.message); }
  }
  const checks = [
    check('release-ready', '终审稿状态为发布候选', article.fillable ? 'pass' : 'fail', article.status || '未标记'),
    check('html', 'HTML 已找到', article.htmlPath ? 'pass' : 'fail', article.htmlPath ? `${article.htmlBytes} 字节` : '缺少排版 HTML'),
    check('opening-title', '正文开头重复标题', duplicate.removed ? 'pass' : 'warn', duplicate.removed ? '已识别并删除' : '未识别，将原样保留'),
    check('title', '标题不超过 100 字', title && title.length <= 100 ? 'pass' : 'fail', `${title.length} / 100`),
    check('degrade', '知乎排版降级', preview.degraded_count ? 'warn' : 'pass', `${preview.degraded_count} 处配色/卡片底色或不支持元素会被去掉（文字保留）`),
    ...(markdownCheck ? [markdownCheck] : [check('images', `正文 ${article.inlineImageCount} 张内嵌图片`, article.inlineImageCount ? 'warn' : 'pass', article.inlineImageCount ? '知乎不接收粘贴的图片，粘贴后逐张原位上传，每张约 10 秒' : '没有内嵌图片')]),
    check('cover', '封面', article.coverPath ? 'pass' : 'warn', article.coverPath ? '知乎可能按自身比例裁剪' : '缺少封面，可在知乎自行处理'),
    check('identity', '知乎账号身份已绑定', account?.remote_id ? 'pass' : 'fail', account?.remote_id || 'ai-zhihu-main 尚未绑定'),
    check('topics', '话题不超过 3 个且非空', topics.length <= 3 && (fields.topics || []).every((x) => String(x).trim()) ? 'pass' : 'fail', `${topics.length} / 3`),
    check('reward-paid', '赞赏、付费发布时自己打开', 'warn', '编辑页没有这两个开关，工作台不操作；点发布时请在知乎里打开'),
    check('reviewed', '已人工确认可以转发到知乎', fields.reviewed === true ? 'pass' : 'fail', fields.reviewed ? '已确认' : '请人工勾选'),
  ];
  return { checks, can_fill: checks.every((x) => x.status !== 'fail'), stats: preview.stats };
}

export function updateArticlePublishDefaults(db, input, accountId = ARTICLE_ACCOUNT_ID) {
  const current = getArticlePublishDefaults(db, accountId);
  const next = {
    author: String(input.author ?? current.author).trim(),
    original: {
      enabled: input.original?.enabled ?? current.original.enabled,
      author: String(input.original?.author ?? current.original.author).trim(),
      quick_reprint: input.original?.quick_reprint ?? current.original.quick_reprint,
      acknowledge: input.original?.acknowledge ?? current.original.acknowledge,
    },
    reward: { enabled: input.reward?.enabled ?? current.reward.enabled, account: String(input.reward?.account ?? current.reward.account).trim() },
    source_dir: String(input.source_dir ?? current.source_dir).trim(),
  };
  if (!next.author || next.author.length > 8 || !next.original.author || next.original.author.length > 8 || !next.reward.account) throw new Error('公众号默认设置字段无效');
  if (!next.source_dir) throw new Error('文章来源目录不能为空');
  db.prepare(`UPDATE account_publish_defaults SET author=?,original_enabled=?,original_author=?,original_quick_reprint=?,original_acknowledge=?,reward_enabled=?,reward_account=?,updated_at=CURRENT_TIMESTAMP WHERE account_id=?`)
    .run(next.author, next.original.enabled ? 1 : 0, next.original.author, next.original.quick_reprint ? 1 : 0, next.original.acknowledge ? 1 : 0, next.reward.enabled ? 1 : 0, next.reward.account, accountId);
  db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES('article_source_dir',?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`).run(next.source_dir);
  db.prepare(`INSERT INTO logs(business_id,action,actor,detail,demo) VALUES('ai_media','wechat.article.defaults.updated','local-user',?,0)`)
    .run(JSON.stringify({ accountId, author: next.author, original: next.original, reward: next.reward, sourceChanged: next.source_dir !== current.source_dir }));
  return getArticlePublishDefaults(db, accountId);
}

export function latestArticleFillTask(db, accountId = ARTICLE_ACCOUNT_ID) {
  const row = db.prepare('SELECT * FROM article_fill_tasks WHERE account_id=? ORDER BY id DESC LIMIT 1').get(accountId);
  return row ? { ...row, fields: JSON.parse(row.fields_json || '{}') } : null;
}

function writeArticleLog(db, action, detail) {
  db.prepare(`INSERT INTO logs(business_id,action,actor,detail,demo) VALUES('ai_media',?,'system',?,0)`).run(action, typeof detail === 'string' ? detail : JSON.stringify(detail));
}

export async function startArticleFill(db, id, fields, options = {}) {
  const accountId = options.accountId || ARTICLE_ACCOUNT_ID;
  const account = db.prepare(`SELECT * FROM accounts WHERE id=? AND business_id='ai_media' AND platform='wechat_mp' AND driver='browser'`).get(accountId);
  if (!account) throw new Error('公众号账号不存在或配置错误');
  const sourceDir = articleSourceDir(db, options);
  const article = findArticle(id, { sourceDir });
  const defaults = getArticlePublishDefaults(db, accountId);
  const finalFields = {
    title: String(fields.title ?? article.title).trim(), author: String(fields.author ?? defaults.author).trim(),
    summary: String(fields.summary ?? article.summary).trim(), reviewed: fields.reviewed === true,
  };
  const preflight = articlePreflight(article, finalFields, account);
  if (!preflight.can_fill) throw new Error(`预检未通过：${preflight.checks.filter((item) => item.status === 'fail').map((item) => item.label).join('、')}`);
  const duplicate = removeDuplicateOpeningTitle(readFileSync(article.htmlPath, 'utf8'), finalFields.title);
  acquireAccountLock(db, accountId);
  try {
  const taskId = Number(db.prepare(`INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json) VALUES(?,?,?,'uploading','opening',?)`)
    .run(id, accountId, finalFields.title, JSON.stringify(finalFields)).lastInsertRowid);
  const updateStep = async (step, label) => {
    db.prepare('UPDATE article_fill_tasks SET step=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(step, taskId);
    writeArticleLog(db, 'wechat.article.fill.step', { taskId, step, label });
  };
  const log = (message) => writeArticleLog(db, 'wechat.article.fill.log', { taskId, message });
  writeArticleLog(db, 'wechat.article.fill.started', { taskId, articleId: id, accountId });
  try {
    const result = await (options.fill || fillWechatArticle)({
      account, title: finalFields.title, author: finalFields.author, summary: finalFields.summary,
      html: duplicate.html, coverPath: article.coverPath, defaults,
    }, { ...(options.browserOptions || {}), onStep: updateStep, log });
    const filledFields = { ...finalFields, ...(article.htmlSha256 ? { html_sha256: article.htmlSha256 } : {}), ...(article.markdownSha256 ? { markdown_sha256: article.markdownSha256 } : {}) };
    db.prepare("UPDATE article_fill_tasks SET state='filled',step='complete',fields_json=?,failure_reason=NULL,updated_at=CURRENT_TIMESTAMP,completed_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(filledFields), taskId);
    writeArticleLog(db, 'wechat.article.fill.completed', { taskId, result: 'filled', clipboard: 'overwritten' });
    return { task_id: taskId, ...result, step: 'complete' };
  } catch (error) {
    const step = error.step || latestArticleFillTask(db, accountId)?.step || 'opening';
    db.prepare("UPDATE article_fill_tasks SET state='failed',step=?,failure_reason=?,updated_at=CURRENT_TIMESTAMP,completed_at=CURRENT_TIMESTAMP WHERE id=?").run(step, error.message, taskId);
    writeArticleLog(db, 'wechat.article.fill.failed', { taskId, step, error: error.message });
    throw error;
  }
  } finally {
    releaseAccountLock(accountId);
  }
}

export async function startZhihuArticleFill(db, id, fields, options = {}) {
  const account = db.prepare(`SELECT * FROM accounts WHERE id=? AND business_id='ai_media' AND platform='zhihu' AND driver='browser'`).get(ZHIHU_ARTICLE_ACCOUNT_ID);
  if (!account) throw new Error('知乎账号不存在或配置错误');
  const article = findArticle(id, { sourceDir: articleSourceDir(db, options) });
  const defaults = getArticlePublishDefaults(db, ZHIHU_ARTICLE_ACCOUNT_ID);
  const resume = fields.resume_task_id != null;
  if (resume) {
    const task = resumableTask(db,id);
    if (!task || task.id !== fields.resume_task_id)
      throw new Error('只能续填当前文章最近一次中断的知乎 Markdown 任务');
    fields = task.fields;
  }
  const finalFields = { title: String(fields.title ?? article.title).trim(), topics: fields.topics || [], reviewed: fields.reviewed === true, import_mode: fields.import_mode === 'markdown' ? 'markdown' : 'html' };
  const preflight = zhihuArticlePreflight(article, finalFields, account, defaults);
  if (!preflight.can_fill) throw new Error(`预检未通过：${preflight.checks.filter((x) => x.status === 'fail').map((x) => x.label).join('、')}`);
  const duplicate = removeDuplicateOpeningTitle(article.htmlPath ? readFileSync(article.htmlPath, 'utf8') : '', article.title);
  const markdown = finalFields.import_mode === 'markdown' ? prepareZhihuMarkdown(article, article.sourceRoot) : null;
  acquireAccountLock(db, ZHIHU_ARTICLE_ACCOUNT_ID);
  try {
  const taskId = Number(db.prepare(`INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform) VALUES(?,?,?,'uploading','opening',?,'zhihu')`).run(id, ZHIHU_ARTICLE_ACCOUNT_ID, finalFields.title, JSON.stringify(finalFields)).lastInsertRowid);
  const onStep = async (step, label) => { db.prepare('UPDATE article_fill_tasks SET step=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(step, taskId); writeArticleLog(db, 'zhihu.article.fill.step', { taskId, step, label }); };
  const log = (message) => writeArticleLog(db, 'zhihu.article.fill.log', { taskId, message });
  const onImageRepair = async (index, waiting) => { db.prepare('UPDATE article_fill_tasks SET failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(waiting ? `第 ${index} 张图片上传失败，正在跳过并继续填写后续内容` : null, taskId); };
  try {
    if (markdown?.skipped.length) log(`已按文件指纹跳过原稿第 ${markdown.skipped.join('、')} 张图片`);
    const checkpoints = markdown?.segments.map(x => x.type === 'image' ? {type:x.type} : {type:x.type,text:htmlVisibleText(x.html)});
    const onRecovery = message => db.prepare('UPDATE article_fill_tasks SET failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(message, taskId);
    const result = await (options.fillZhihu || fillZhihuArticle)({ account, title: finalFields.title, html: duplicate.html, visibleText: markdown ? htmlVisibleText(markdown.segments.filter(x => x.type === 'text').map(x => x.html).join('')) : htmlVisibleText(duplicate.html), checkpoints, resumeSegments: resume ? checkpoints : undefined, markdownSegments: markdown?.segments, imageCount: markdown?.imageCount ?? article.inlineImageCount, coverPath: article.coverPath, topics: finalFields.topics, defaults }, { ...(options.browserOptions || {}), onStep, log, onImageRepair, onRecovery });
    const filledFields = { ...finalFields, ...(article.htmlSha256 ? { html_sha256: article.htmlSha256 } : {}), ...(article.markdownSha256 ? { markdown_sha256: article.markdownSha256 } : {}) };
    db.prepare("UPDATE article_fill_tasks SET state='filled',step='complete',fields_json=?,failure_reason=NULL,updated_at=CURRENT_TIMESTAMP,completed_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(filledFields), taskId);
    writeArticleLog(db, 'zhihu.article.fill.completed', { taskId, clipboard: markdown ? 'unchanged' : 'overwritten', failedImages: result.failedImages?.length || 0 });
    return { task_id: taskId, ...result, step: 'complete' };
  } catch (error) {
    db.prepare("UPDATE article_fill_tasks SET state='failed',step=?,failure_reason=?,updated_at=CURRENT_TIMESTAMP,completed_at=CURRENT_TIMESTAMP WHERE id=?").run(error.step || 'opening', error.message, taskId);
    writeArticleLog(db, 'zhihu.article.fill.failed', { taskId, step: error.step, error: error.message }); throw error;
  }
  } finally {
    releaseAccountLock(ZHIHU_ARTICLE_ACCOUNT_ID);
  }
}

export function confirmArticlePost(db, articleId, input) {
  if (!/^[a-f0-9]{64}$/.test(String(articleId || ''))) throw new Error('文章 ID 无效');
  const platform = String(input.platform || ''); if (!['wechat_mp', 'zhihu'].includes(platform)) throw new Error('文章平台无效');
  const url = String(input.url || '').trim() || null;
  const prefix = platform === 'wechat_mp' ? 'https://mp.weixin.qq.com/' : 'https://zhuanlan.zhihu.com/p/';
  if (url && !url.startsWith(prefix)) throw new Error('文章链接域名或路径无效');
  const accountId = platform === 'wechat_mp' ? ARTICLE_ACCOUNT_ID : ZHIHU_ARTICLE_ACCOUNT_ID;
  db.prepare(`INSERT INTO article_posts(article_id,platform,account_id,state,url,confirmed_by) VALUES(?,?,?,'published',?,'user')
    ON CONFLICT(article_id,platform) DO UPDATE SET state='published',url=excluded.url,confirmed_at=CURRENT_TIMESTAMP,confirmed_by='user'`).run(articleId, platform, accountId, url);
  writeArticleLog(db, 'article.post.confirmed', { articleId, platform, accountId, url });
  return db.prepare('SELECT * FROM article_posts WHERE article_id=? AND platform=?').get(articleId, platform);
}

export function readZhihuPreview(article) {
  if (!article.htmlPath) throw new Error('文章排版 HTML 不存在');
  const processed = removeDuplicateOpeningTitle(readFileSync(article.htmlPath, 'utf8'), article.title);
  return zhihuPreviewHtml(processed.html);
}

export function recoverInterruptedArticleFills(db) {
  const rows = db.prepare("SELECT id,platform FROM article_fill_tasks WHERE state='uploading'").all();
  for (const row of rows) {
    const platformName = row.platform === 'csdn' ? 'CSDN' : row.platform === 'zhihu' ? '知乎' : '公众号';
    db.prepare("UPDATE article_fill_tasks SET state='unknown',failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
      .run(`填写过程被中断，请在${platformName}编辑页核对，不会自动重试`, row.id);
  }
  return rows.length;
}

export function readArticlePreview(article) {
  if (!article.previewPath) throw new Error('文章预览不存在');
  return readFileSync(article.previewPath);
}

export function readArticleCover(article) {
  if (!article.coverPath) throw new Error('文章封面不存在');
  return { body: readFileSync(article.coverPath), extension: extname(article.coverPath).toLowerCase() };
}
