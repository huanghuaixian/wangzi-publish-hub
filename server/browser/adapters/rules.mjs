import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export const PLATFORM_RULES = Object.freeze({
  tiktok: { name: 'TikTok', fields: { body: { label: '描述', max: 2200, required: true }, topics: { label: '话题', maxItems: 5 } }, combined: ['body', 'topics'], combinedMax: 2200 },
  linkedin: { name: 'LinkedIn', fields: { body: { label: '正文', max: 3000, required: true }, link: { label: '目标链接', type: 'trade-link' } } },
  threads: { name: 'Threads', fields: { body: { label: '正文', max: 500, required: true }, topics: { label: '话题', maxItems: 2 } }, combined: ['body', 'topics'], combinedMax: 500 },
  pinterest: { name: 'Pinterest', fields: { title: { label: '标题', max: 100, required: true }, body: { label: '描述', max: 500 }, link: { label: '目标链接', type: 'trade-link' }, board: { label: '看板', max: 100, required: true } } },
  wechat_mp: { name: '公众号', fields: { title: { label: '标题', max: 64, required: true }, summary: { label: '摘要', max: 120 }, body: { label: '正文' } } },
  zhihu: { name: '知乎', fields: { title: { label: '标题', max: 100, required: true }, body: { label: '简介', max: 2000 }, topics: { label: '话题', maxItems: 5 } } },
  facebook: { name: 'Facebook', fields: { body: { label: '正文', required: true } } },
});

function characterLength(value) {
  return [...String(value || '')].length;
}

function tradeDomains(root = ROOT) {
  const businesses = JSON.parse(readFileSync(resolve(root, 'config/businesses.json'), 'utf8'));
  const configured = businesses.find((item) => item.id === 'trade')?.link_domains;
  return Array.isArray(configured) ? configured.map((item) => String(item).toLowerCase()).filter(Boolean) : [];
}

export function validateTradeLink(value, options = {}) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { return '目标链接格式无效'; }
  const domains = options.domains || tradeDomains(options.root);
  const host = url.hostname.toLowerCase();
  if (url.protocol !== 'https:' || !domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    return '目标链接不在外贸业务白名单域名内';
  }
  return null;
}

export function validatePlatformCopy(platform, copy = {}, options = {}) {
  const rule = PLATFORM_RULES[platform];
  if (!rule) throw new Error(`未配置平台规则：${platform}`);
  const errors = [];
  const fields = {};
  for (const [key, field] of Object.entries(rule.fields)) {
    const value = copy[key];
    const length = characterLength(Array.isArray(value) ? value.join('') : value);
    fields[key] = { length, max: field.max ?? null, over: field.max != null && length > field.max };
    if (field.required && (Array.isArray(value) ? value.length === 0 : !String(value || '').trim())) errors.push(`${field.label}不能为空`);
    if (field.max != null && length > field.max) errors.push(`${field.label}超过上限 ${field.max}`);
    if (field.maxItems != null && (!Array.isArray(value) || value.length > field.maxItems)) errors.push(`${field.label}最多 ${field.maxItems} 个`);
    if (field.type === 'trade-link') {
      const message = validateTradeLink(value, options);
      if (message) errors.push(message);
    }
  }
  if (rule.combined) {
    const length = characterLength(rule.combined.map((key) => key === 'topics'
      ? (copy[key] || []).map((item) => `#${String(item).replace(/^#/, '')}`).join(' ')
      : copy[key] || '').filter(Boolean).join(' '));
    fields.combined = { length, max: rule.combinedMax, over: length > rule.combinedMax };
    if (length > rule.combinedMax) errors.push(`正文含话题超过上限 ${rule.combinedMax}`);
  }
  return { platform, name: rule.name, errors, fields };
}

export function platformLimitText(platform) {
  const rule = PLATFORM_RULES[platform];
  if (!rule) return '';
  return Object.values(rule.fields).map((field) => `${field.label}${field.max != null ? ` ≤ ${field.max} 字符` : ''}${field.maxItems != null ? ` ≤ ${field.maxItems} 个` : ''}`).join('；');
}
