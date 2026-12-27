import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute, sep } from 'node:path';

// 实验性预检：不写入来源，不调用平台。只处理行内两种图片语法。
export function prepareMarkdown(markdownPath, roots) {
  const file = realpathSync(markdownPath);
  const allowed = roots.map(root => realpathSync(root));
  const inside = (base, target) => { const rel = relative(base, target); return !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel); };
  if (!allowed.some(root => inside(root, file))) throw new Error('Markdown 不在允许的来源目录');
  const source = readFileSync(file, 'utf8');
  const masked = source.replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[ \t]*$/gm, m => m.replace(/[^\n]/g, ' ')).replace(/(`+)([^\n]*?)\1/g, m => ' '.repeat(m.length));
  const refs = [];
  const pattern = /!\[\[([^\]|\r\n]+)(?:\|[^\]]*)?\]\]|!\[([^\]]*)\]\((?:<([^>\r\n]+)>|([^\r\n)]+?))(?:\s+"[^"]*")?\)/g;
  for (const match of masked.matchAll(pattern)) {
    const raw = (match[1] || match[3] || match[4]).trim();
    if (/^(?:[a-z]+:|\/\/)/i.test(raw)) throw new Error(`暂不支持外部图片：${raw}`);
    let path;
    try { path = decodeURIComponent(raw); } catch { throw new Error(`图片路径无效：${raw}`); }
    const candidates = [resolve(dirname(file), path), ...allowed.map(root => resolve(root, path))];
    const found = new Set();
    for (const candidate of candidates) {
      try { const real = realpathSync(candidate); if (allowed.some(root => inside(root, real)) && statSync(real).isFile()) found.add(real); } catch {}
    }
    if (found.size !== 1) throw new Error(found.size ? `图片路径有歧义：${raw}` : `找不到图片：${raw}`);
    refs.push({ index: match.index, length: match[0].length, path: [...found][0], alt: match[2] || '' });
  }
  return { markdown: source, images: refs };
}
