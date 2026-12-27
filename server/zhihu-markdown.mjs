import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { prepareMarkdown } from './zhihu-markdown-prepare.mjs';

// Markdown converter: zhihu-md-importer, MIT, copyright wangsen2020.
const window = {};
runInNewContext(readFileSync(new URL('../vendor/zhihu-md-importer/md2html.js', import.meta.url), 'utf8'), { window }, { timeout: 1000 });
const converter = window.XAEMd;

export function prepareArticleMarkdown(article, sourceDir) {
  const roots = [realpathSync(sourceDir)];
  const attachmentsEnv = process.env.PUBHUB_ARTICLE_ATTACHMENTS_DIR;
  if (attachmentsEnv) {
    const attachments = attachmentsEnv.startsWith('~/') ? join(homedir(), attachmentsEnv.slice(2)) : resolve(attachmentsEnv);
    if (existsSync(attachments)) roots.push(realpathSync(attachments));
  }
  const prepared = prepareMarkdown(article.markdownPath, roots);
  let start = 0;
  const front = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(prepared.markdown);
  if (front) start = front[0].length;
  const opening = /^\s*#\s+([^\r\n]+)\r?\n/.exec(prepared.markdown.slice(start));
  if (opening && opening[1].trim() === article.title) start += opening[0].length;
  return { ...prepared, start };
}

// 仅对指定文章的原图生效。替换文件后即使文件名相同也会正常上传。
function skippedHashes(articleId) {
  const file = new URL('../config/zhihu-image-skips.local.json', import.meta.url);
  if (!articleId || !existsSync(file)) return [];
  return JSON.parse(readFileSync(file,'utf8'))[articleId] ?? [];
}

export function prepareZhihuMarkdown(article, sourceDir, excluded = skippedHashes(article.id)) {
  const skipped = [];
  const prepared = prepareArticleMarkdown(article, sourceDir);
  const start = prepared.start;
  const segments = []; let cursor = start;
  const text = value => { if (value.trim()) segments.push({ type: 'text', html: converter.toHtml(value) }); };
  for (const [index,image] of prepared.images.entries()) {
    if (image.index < start) throw new Error('图片位置与正文不符');
    text(prepared.markdown.slice(cursor, image.index));
    const buffer = readFileSync(image.path);
    if (excluded.length && excluded.includes(createHash('sha256').update(buffer).digest('hex'))) {
      skipped.push(index + 1);
      cursor = image.index + image.length;
      continue;
    }
    const ext = image.path.toLowerCase().match(/\.(png|jpe?g|gif|webp)$/)?.[1];
    const signatures = { png: buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a','hex')), jpg: buffer[0] === 255 && buffer[1] === 216, jpeg: buffer[0] === 255 && buffer[1] === 216, gif: /^GIF8[79]a/.test(buffer.subarray(0, 6).toString('ascii')), webp: buffer.subarray(0, 4).toString() === 'RIFF' && buffer.subarray(8, 12).toString() === 'WEBP' };
    if (!ext || !signatures[ext]) throw new Error(`图片格式无效：${image.path.split('/').at(-1)}`);
    segments.push({ type: 'image', mime: `image/${ext === 'jpg' ? 'jpeg' : ext}`, data: buffer.toString('base64') });
    cursor = image.index + image.length;
  }
  text(prepared.markdown.slice(cursor));
  if (!segments.some(s => s.type === 'text')) throw new Error('Markdown 正文为空');
  return { segments, imageCount: prepared.images.length - skipped.length, skipped };
}
