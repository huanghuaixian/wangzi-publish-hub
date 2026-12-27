function copyForPlatform(platform, copy) {
  if (!copy || typeof copy !== 'object') return {};
  const nested = copy[platform];
  return nested && typeof nested === 'object' && !Array.isArray(nested) ? nested : copy;
}

export function normalizeMatchTitle(value) {
  return String(value || '').trim().replace(/[\u00a0\u3000]/g, ' ');
}

function firstLine(value) {
  return String(value || '').split(/\r?\n/, 1)[0];
}

export function platformTitleCandidates(platform, copy, fallback = null) {
  const source = copyForPlatform(platform, copy);
  let values;
  // 视频号作品列表只显示描述（正文），换行被页面合并成空格；正文首行也作为候选（2026-11-28 实测）
  if (platform === 'channels') values = [source.shortTitle, source.short_title, source.title, source.ai_selected_title, firstLine(source.body), firstLine(source.desc)];
  else if (platform === 'x') values = [firstLine(source.text)];
  else if (platform === 'facebook') values = [firstLine(source.body), firstLine(source.text), firstLine(source.caption)];
  else if (platform === 'instagram') values = [firstLine(source.caption), firstLine(source.body), firstLine(source.text)];
  else values = [source.title, firstLine(source.body), firstLine(source.text), firstLine(source.caption)];
  values.push(fallback);
  return [...new Set(values.map(normalizeMatchTitle).filter(Boolean))];
}

export function platformPostTitle(platform, copy, fallback = null) {
  return platformTitleCandidates(platform, copy, fallback)[0] || null;
}
