import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, isAbsolute, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, xWeight } from '../../vendor/maitian-publisher/lib/bundle.js';
import { PLATFORM_RULES, platformLimitText, validatePlatformCopy } from '../browser/adapters/rules.mjs';
import { MODEL, loginStatus, runCodex } from './codex-runner.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const RULE_ROOT = resolve(ROOT, 'config/copy-rules');
const MAX_PROMPT_CHARS = 120_000;
const AI_MEDIA_PLATFORMS = new Set(['douyin', 'bilibili', 'xhs', 'channels', 'wechat_mp', 'zhihu', 'youtube', 'x', 'facebook', 'instagram']);
const AI_MEDIA_AUTO_PLATFORMS = new Set(['douyin', 'bilibili', 'xhs', 'channels', 'zhihu', 'youtube', 'x', 'facebook', 'instagram']);
const PLATFORM_BUSINESS = {
  ai_media: AI_MEDIA_PLATFORMS,
  trade: new Set(['youtube', 'instagram', 'facebook', 'tiktok', 'linkedin', 'threads', 'pinterest']),
  drama: new Set(),
};
const ARRAY_FIELDS = new Set(['rule_refs', 'voice_refs', 'audience_refs', 'wechat_mp_refs']);

function unquote(value) {
  const trimmed = String(value).trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) return trimmed.slice(1, -1);
  return trimmed;
}

function parseScalar(value) {
  const trimmed = String(value).trim();
  if (/^(true|false)$/.test(trimmed)) return trimmed === 'true';
  if (/^(null|~)$/.test(trimmed)) return null;
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    return inner ? inner.split(',').map((item) => unquote(item)).filter(Boolean) : [];
  }
  return unquote(trimmed);
}

function expandHome(value, home = homedir()) {
  return value === '~' ? home : value.startsWith('~/') ? resolve(home, value.slice(2)) : value;
}

function configuredPathLabel(value, home = homedir()) {
  const raw = String(value);
  if (raw === home) return '~';
  if (raw.startsWith(`${home}/`)) return `~/${raw.slice(home.length + 1)}`;
  if (isAbsolute(raw)) return `<外部引用>/${basename(raw)}`;
  return raw;
}

export function parseRuleFile(text) {
  const match = String(text).match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (!match) throw new Error('文案规则缺少文件头');
  const meta = {};
  let listKey = null;
  for (const raw of match[1].split(/\r?\n/)) {
    const line = raw.replace(/\s+#.*$/, '');
    const list = line.match(/^\s+-\s+(.+)$/);
    if (list && listKey) { meta[listKey].push(unquote(list[1])); continue; }
    const pair = line.match(/^([\w_]+):\s*(.*)$/);
    if (!pair) continue;
    const [, key, value] = pair;
    if (!value) {
      if (key === 'review_ref' || key === 'check_script') { meta[key] = null; listKey = null; }
      else { meta[key] = []; listKey = key; }
    }
    else { meta[key] = parseScalar(value); listKey = null; }
  }
  for (const key of ARRAY_FIELDS) {
    if (meta[key] == null) meta[key] = [];
    else if (!Array.isArray(meta[key])) meta[key] = [String(meta[key])];
  }
  for (const key of ['review_ref', 'check_script']) {
    if (Array.isArray(meta[key])) throw new Error(`文案规则字段 ${key} 必须是单个路径`);
    if (meta[key] == null) meta[key] = null;
  }
  return { meta, body: match[2].trim() };
}

export function copyRuleState(businessId, options = {}) {
  const path = resolve(options.ruleRoot || RULE_ROOT, `${businessId}.md`);
  if (!existsSync(path)) return { businessId, status: 'missing', enabled: false, message: '缺少业务线文案规则文件' };
  const parsed = parseRuleFile(readFileSync(path, 'utf8'));
  const status = String(parsed.meta.status || 'draft');
  const message = status === 'confirmed' ? '规则已确认' : status === 'disabled' ? '本业务线不在工作台生成文案' : '规则待你确认';
  return { businessId, status, enabled: status === 'confirmed', message, parsed };
}

function loadReferenceGroup(meta, key, options = {}) {
  const rawValues = Array.isArray(meta[key]) ? meta[key] : meta[key] ? [meta[key]] : [];
  const home = options.homeDir || homedir();
  return rawValues.map((rawValue) => {
    const configured = String(rawValue);
    const path = expandHome(configured, home);
    try {
      return { key, source: configuredPathLabel(configured, home), text: (options.readReference || readFileSync)(path, 'utf8') };
    } catch {
      throw new Error(`读不到规则引用的外部文件：${configured}`);
    }
  });
}

function confirmedRule(businessId, platforms, options = {}) {
  const state = copyRuleState(businessId, options);
  if (!state.enabled) throw new Error(state.message);
  const groups = [
    ...loadReferenceGroup(state.parsed.meta, 'rule_refs', options),
    ...loadReferenceGroup(state.parsed.meta, 'voice_refs', options),
    ...loadReferenceGroup(state.parsed.meta, 'audience_refs', options),
    ...loadReferenceGroup(state.parsed.meta, 'review_ref', options),
  ];
  if (platforms.includes('wechat_mp')) groups.push(...loadReferenceGroup(state.parsed.meta, 'wechat_mp_refs', options));
  return {
    ...state,
    references: groups,
    checkScript: state.parsed.meta.check_script ? {
      configured: String(state.parsed.meta.check_script),
      path: expandHome(String(state.parsed.meta.check_script), options.homeDir || homedir()),
    } : null,
  };
}

export function stripSrt(text) {
  return String(text).split(/\r?\n/).filter((line) => line.trim() && !/^\d+$/.test(line.trim()) && !/-->/.test(line)).join('\n');
}

export function discoverVideoCopy(assetPath) {
  if (!assetPath) return { text: '', source: null };
  const directory = dirname(assetPath);
  let names;
  try { names = readdirSync(directory); } catch { return { text: '', source: null }; }
  const stem = basename(assetPath, extname(assetPath)).toLowerCase();
  const exact = names.find((name) => basename(name, extname(name)).toLowerCase() === stem && /\.(txt|md)$/i.test(name));
  const keyword = names.find((name) => /口播|文稿|脚本|script/i.test(name) && /\.(txt|md)$/i.test(name));
  const subtitle = names.find((name) => basename(name, extname(name)).toLowerCase() === stem && /\.srt$/i.test(name));
  const selected = exact || keyword || subtitle;
  if (!selected) return { text: '', source: null };
  const text = readFileSync(resolve(directory, selected), 'utf8');
  return { text: /\.srt$/i.test(selected) ? stripSrt(text) : text, source: selected };
}

export function aiCopySettings(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'ai_copy'").get();
  return row ? JSON.parse(row.value) : { enabled: false, model: MODEL, reasoning: 'low', login_checked_at: null };
}

export async function updateAiCopySettings(db, input, options = {}) {
  const current = aiCopySettings(db);
  const next = { enabled: Boolean(input.enabled), model: String(input.model || MODEL), reasoning: String(input.reasoning || 'low'), login_checked_at: current.login_checked_at || null };
  if (!/^[A-Za-z0-9._-]+$/.test(next.model)) throw new Error('模型名称无效');
  if (!['low', 'medium', 'high'].includes(next.reasoning)) throw new Error('推理强度无效');
  if (next.enabled && (!current.enabled || input.check_login === true)) {
    const status = await (options.loginStatus || loginStatus)(options.binary, options.spawnProcess);
    if (!status.available || !status.loggedIn) throw new Error('Codex 未登录 ChatGPT，AI 文案保持关闭');
    next.login_checked_at = new Date().toISOString();
  }
  db.prepare(`INSERT INTO settings (key,value,updated_at) VALUES ('ai_copy',?,CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`).run(JSON.stringify(next));
  return next;
}

function vendorLimitText(platform) {
  const spec = PLATFORMS[platform === 'facebook' ? 'instagram' : platform];
  if (!spec) return '';
  const fields = Object.entries(spec.fields || {}).map(([key, range]) => `${key} ${range[0]}-${range[1]} 字符`);
  if (spec.topics) fields.push(`topics 最多 ${spec.maxTopics || spec.topics} 个`);
  if (spec.tags) fields.push(`tags 最多 ${spec.tags.max || spec.tags} 个`);
  if (spec.maxHashtags) fields.push(`话题标签最多 ${spec.maxHashtags} 个，计入配文`);
  if (platform === 'x') fields.push('X 加权计数 ≤ 280，中文 1 字计 2，URL 计 23');
  return fields.join('；');
}

function limitsFor(platform) {
  return PLATFORM_RULES[platform] ? platformLimitText(platform) : vendorLimitText(platform);
}

function candidateSchema() {
  return {
    type: 'object', additionalProperties: false,
    properties: { title: { type: 'string' }, search_term: { type: 'string' } },
    required: ['title', 'search_term'],
  };
}

function aiMediaSchema(platform) {
  const maxTags = platform === 'instagram' ? 30 : 5;
  const properties = {
    title_candidates: { type: 'array', minItems: 3, items: candidateSchema() },
    description: { type: 'string' },
    tags: { type: 'array', minItems: 3, maxItems: maxTags, items: { type: 'string' } },
  };
  const required = ['title_candidates', 'description', 'tags'];
  if (platform === 'channels') {
    properties.short_title_candidates = { type: 'array', minItems: 3, items: candidateSchema() };
    required.push('short_title_candidates');
  }
  return { type: 'object', additionalProperties: false, properties, required };
}

function tradeSchema(alsoOutputZh) {
  const properties = {
    title: { type: 'string' }, text: { type: 'string' }, link: { type: 'string' }, board: { type: 'string' },
  };
  const required = ['title', 'text', 'link', 'board'];
  if (alsoOutputZh) { properties.zh_text = { type: 'string' }; required.push('zh_text'); }
  return { type: 'object', additionalProperties: false, properties, required };
}

function outputSchema(platforms, businessId, alsoOutputZh) {
  const properties = Object.fromEntries(platforms.map((platform) => [platform,
    businessId === 'ai_media' ? aiMediaSchema(platform) : tradeSchema(alsoOutputZh)]));
  return { type: 'object', additionalProperties: false, properties, required: platforms };
}

function assertSafePrompt(prompt) {
  if (/(?:\/Users\/|file:\/\/|[A-Za-z]:\\|\blocalKey\b|Bearer\s+[A-Za-z0-9._-]+|(?:OPENAI|CODEX)_API_KEY)/i.test(prompt)) {
    throw new Error('发给 Codex 的内容含本地路径或凭据形式，已停止生成');
  }
}

function characterLength(value) { return [...String(value || '')].length; }

function aiMediaTitleMax(platform, short = false) {
  if (short) return 16;
  if (platform === 'zhihu') return PLATFORM_RULES.zhihu.fields.title.max;
  const field = PLATFORMS[platform]?.fields?.title;
  return field?.[1] || null;
}

function validateAiMediaGenerated(platform, value = {}) {
  const errors = [];
  const fields = {};
  const candidates = Array.isArray(value.title_candidates) ? value.title_candidates : [];
  if (candidates.length < 3) errors.push('标题候选至少 3 条');
  const titleMax = aiMediaTitleMax(platform);
  fields.title_candidates = candidates.map((candidate) => ({
    length: characterLength(candidate?.title), max: titleMax, over: titleMax != null && characterLength(candidate?.title) > titleMax,
  }));
  candidates.forEach((candidate, index) => {
    if (!String(candidate?.title || '').trim()) errors.push(`标题候选 ${index + 1} 为空`);
    if (!String(candidate?.search_term || '').trim()) errors.push(`标题候选 ${index + 1} 缺少 search_term`);
    if (titleMax != null && characterLength(candidate?.title) > titleMax) errors.push(`标题候选 ${index + 1} 超过上限 ${titleMax}`);
  });
  const tags = Array.isArray(value.tags) ? value.tags : [];
  const tagMax = platform === 'instagram' ? 30 : 5;
  if (tags.length < 3 || tags.length > tagMax) errors.push(`标签必须为 3–${tagMax} 个`);
  fields.tags = { length: tags.length, min: 3, max: tagMax, over: tags.length > tagMax };
  const descriptionMax = { bilibili: 2000, zhihu: 2000, youtube: 5000, instagram: 2200 }[platform] || (platform === 'facebook' ? null : 1000);
  fields.description = { length: characterLength(value.description), max: descriptionMax, over: descriptionMax != null && characterLength(value.description) > descriptionMax };
  if (descriptionMax != null && characterLength(value.description) > descriptionMax) errors.push(`简介超过上限 ${descriptionMax}`);
  if (platform === 'instagram') {
    const combined = [value.description, tags.map((item) => `#${String(item).replace(/^#/, '')}`).join(' ')].filter(Boolean).join('\n\n');
    fields.combined = { length: characterLength(combined), max: 2200, over: characterLength(combined) > 2200 };
    if (characterLength(combined) > 2200) errors.push('Instagram 配文含话题标签超过上限 2200');
  }
  if (platform === 'x') {
    fields.weighted_candidates = candidates.map((candidate) => {
      const text = [candidate?.title, value.description, tags.map((item) => `#${String(item).replace(/^#/, '')}`).join(' ')].filter(Boolean).join('\n');
      return { length: xWeight(text), max: 280, over: xWeight(text) > 280 };
    });
    fields.weighted_candidates.forEach((field, index) => {
      if (field.over) errors.push(`首句候选 ${index + 1} 组合正文后的 X 加权字数超过 280`);
    });
  }
  if (platform === 'channels') {
    const shortCandidates = Array.isArray(value.short_title_candidates) ? value.short_title_candidates : [];
    if (shortCandidates.length < 3) errors.push('短标题候选至少 3 条');
    fields.short_title_candidates = shortCandidates.map((candidate) => ({ length: characterLength(candidate?.title), max: 16, over: characterLength(candidate?.title) > 16 }));
    shortCandidates.forEach((candidate, index) => {
      if (!String(candidate?.title || '').trim()) errors.push(`短标题候选 ${index + 1} 为空`);
      if (!String(candidate?.search_term || '').trim()) errors.push(`短标题候选 ${index + 1} 缺少 search_term`);
      if (characterLength(candidate?.title) > 16) errors.push(`短标题候选 ${index + 1} 超过上限 16`);
    });
  }
  return { platform, errors, fields };
}

function trailingHashtags(text) {
  const lines = String(text || '').trim().split(/\r?\n/);
  const last = lines.at(-1) || '';
  return last.split(/\s+/).filter((item) => /^#[^#\s]+$/.test(item));
}

function normalizeTradeValue(value = {}) {
  const text = String(value.text ?? value.body ?? '');
  return {
    ...value,
    title: String(value.title || ''), body: text, text,
    link: String(value.link || ''), board: String(value.board || ''),
    zh_text: String(value.zh_text || ''),
  };
}

function validateTradeGenerated(platform, value) {
  const normalized = normalizeTradeValue(value);
  const publisherValue = { ...normalized, body: normalized.text, summary: '', topics: [] };
  let validation;
  if (PLATFORM_RULES[platform]) validation = validatePlatformCopy(platform, publisherValue);
  else {
    const mapped = platform === 'youtube'
      ? { ...publisherValue, desc: normalized.text }
      : platform === 'instagram' || platform === 'facebook' ? { ...publisherValue, caption: normalized.text } : publisherValue;
    const spec = PLATFORMS[platform === 'facebook' ? 'instagram' : platform];
    const errors = [];
    const fields = {};
    for (const [key, [, max]] of Object.entries(spec?.fields || {})) {
      const length = characterLength(mapped[key]);
      fields[key] = { length, max, over: length > max };
      if (length > max) errors.push(`${key}超过上限 ${max}`);
    }
    validation = { platform, errors, fields };
  }
  if (!/\n\s*\n[^\n]*#[^\n]*$/.test(normalized.text)) validation.errors.push('发布文本末尾标签前必须空一行');
  if (['instagram', 'facebook'].includes(platform) && trailingHashtags(normalized.text).length !== 5) validation.errors.push('Instagram / Facebook 共用 caption 末尾必须正好 5 个标签');
  return validation;
}

function checkOutput(exitCode, output, configured) {
  const text = String(output || '').trim();
  if (exitCode === 0) return { status: 'pass', message: '检查通过', items: [] };
  if (exitCode === 1) return { status: 'needs_revision', message: '需要修改', items: text ? text.split(/\r?\n/).filter(Boolean) : ['检查脚本要求修改'] };
  return { status: 'not_run', message: `检查未运行：${text || `${configured} 执行出错`}`, items: [] };
}

export async function runChineseCheck(text, script, options = {}) {
  if (!script) return { status: 'not_run', message: '检查未运行：未配置 check_script', items: [] };
  if (!(options.exists || existsSync)(script.path)) return { status: 'not_run', message: `检查未运行：找不到 ${script.configured}`, items: [] };
  const spawnProcess = options.spawnProcess || spawn;
  return new Promise((resolveResult) => {
    let settled = false;
    let output = '';
    let errorOutput = '';
    let child;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult(result);
    };
    try {
      child = spawnProcess('python3', ['-I', script.path, '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolveResult({ status: 'not_run', message: `检查未运行：${error.message}`, items: [] });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ status: 'not_run', message: '检查未运行：检查脚本超时 10 秒', items: [] });
    }, options.timeout ?? 10_000);
    child.stdout?.on('data', (chunk) => { output += String(chunk); });
    child.stderr?.on('data', (chunk) => { errorOutput += String(chunk); });
    child.once('error', (error) => finish({ status: 'not_run', message: `检查未运行：${error.message}`, items: [] }));
    child.once('close', (code) => finish(checkOutput(code, output || errorOutput, script.configured)));
    child.stdin?.end(String(text));
  });
}

async function checkAiMediaFields(value, script, options) {
  const titleCandidates = Array.isArray(value.title_candidates) ? value.title_candidates : [];
  const shortCandidates = Array.isArray(value.short_title_candidates) ? value.short_title_candidates : [];
  const tags = Array.isArray(value.tags) ? value.tags : [];
  const [titles, searchTerms, description, shorts, shortSearchTerms, tagChecks] = await Promise.all([
    Promise.all(titleCandidates.map((candidate) => runChineseCheck(candidate?.title || '', script, options))),
    Promise.all(titleCandidates.map((candidate) => runChineseCheck(candidate?.search_term || '', script, options))),
    runChineseCheck(value.description || '', script, options),
    Promise.all(shortCandidates.map((candidate) => runChineseCheck(candidate?.title || '', script, options))),
    Promise.all(shortCandidates.map((candidate) => runChineseCheck(candidate?.search_term || '', script, options))),
    Promise.all(tags.map((tag) => runChineseCheck(tag || '', script, options))),
  ]);
  return { title_candidates: titles, search_terms: searchTerms, description, short_title_candidates: shorts, short_search_terms: shortSearchTerms, tags: tagChecks };
}

function buildPrompt({ businessId, platforms, rule, videoCopy, masterCopy }) {
  const references = rule.references.map((reference) => `[引用文件来源：${reference.source}]\n${reference.text}`).join('\n\n');
  const constraints = platforms.map((platform) => `- ${platform}: ${limitsFor(platform)}`).join('\n');
  const outputInstruction = businessId === 'ai_media'
    ? '使用中文。每个平台返回至少 3 条 title_candidates，每条含 title 与 search_term；X 的 title_candidates 是首句候选。另返回 description 和 tags；Instagram 最多 30 个标签，其他平台 3–5 个。视频号还要返回至少 3 条不超过 16 字的 short_title_candidates。'
    : '每个平台返回一段完整发布文本 text，顺序为正文、单一 CTA、空一行、#标签，并返回 zh_text 中文对照。Instagram 与 Facebook 共用同一 caption，末尾正好 5 个标签。';
  const prompt = `${references ? `${references}\n\n` : ''}[业务线规则]\n${rule.parsed.body}\n\n[平台限制]\n${constraints}\n\n[生成要求]\n你只生成发布文案，不写口播稿或视频脚本。\n只能使用视频文案中已出现的事实，不得编造参数、认证、价格、数据或客户案例。\n${businessId === 'trade' ? '使用英文 B2B 口吻。\n' : ''}${outputInstruction}\n\n[主文案]\n${String(masterCopy || '')}\n\n[视频文案]\n${videoCopy}`;
  if (characterLength(prompt) > MAX_PROMPT_CHARS) throw new Error(`提示词总长超过 ${MAX_PROMPT_CHARS} 字符，已停止生成`);
  assertSafePrompt(prompt);
  return prompt;
}

function logCall(db, { businessId, projectId, model, inputChars, outputChars, durationMs, result }) {
  const validProject = projectId && db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId) ? projectId : null;
  db.prepare(`INSERT INTO logs (business_id,project_id,action,actor,detail) VALUES (?,?,'ai.copy.generate','system',?)`)
    .run(businessId, validProject, JSON.stringify({ model, input_chars: inputChars, output_chars: outputChars, duration_ms: durationMs, result }));
}

export async function generatePlatformCopy(db, input, options = {}) {
  const settings = aiCopySettings(db);
  if (!settings.enabled) throw new Error('AI 文案已关闭');
  const businessId = String(input.businessId || '');
  const videoCopy = String(input.videoCopy || '').trim();
  if (!videoCopy) throw new Error('视频文案为空，不能生成');
  const platforms = [...new Set(input.platforms || [])];
  if (!platforms.length || platforms.some((platform) => !PLATFORM_BUSINESS[businessId]?.has(platform))) throw new Error('生成平台与业务线不匹配');
  const rule = confirmedRule(businessId, platforms, options);
  const prompt = buildPrompt({ businessId, platforms, rule, videoCopy, masterCopy: input.masterCopy });
  const started = Date.now();
  const runner = options.runCodex || runCodex;
  try {
    const response = await runner({ prompt, schema: outputSchema(platforms, businessId, rule.parsed.meta.also_output_zh === true), runtime: options.runtime || tmpdir(), timeout: 120000, model: settings.model, reasoning: settings.reasoning, ...(options.runnerOptions || {}) });
    const rawOutput = response.result;
    const output = {};
    const validation = {};
    const checks = {};
    for (const platform of platforms) {
      if (businessId === 'ai_media') {
        output[platform] = rawOutput[platform] || {};
        validation[platform] = validateAiMediaGenerated(platform, output[platform]);
        checks[platform] = await checkAiMediaFields(output[platform], rule.checkScript, { spawnProcess: options.checkSpawnProcess, exists: options.checkExists, timeout: options.checkTimeout });
      } else {
        output[platform] = normalizeTradeValue(rawOutput[platform]);
        validation[platform] = validateTradeGenerated(platform, output[platform]);
      }
    }
    if (businessId === 'trade' && platforms.includes('instagram') && platforms.includes('facebook') && output.instagram.text !== output.facebook.text) {
      validation.instagram.errors.push('Instagram / Facebook 必须共用同一 caption');
      validation.facebook.errors.push('Instagram / Facebook 必须共用同一 caption');
    }
    const zhCopy = businessId === 'trade'
      ? platforms.map((platform) => output[platform]?.zh_text ? `${platform}\n${output[platform].zh_text}` : '').filter(Boolean).join('\n\n')
      : '';
    const outputChars = characterLength(JSON.stringify(rawOutput));
    logCall(db, { businessId, projectId: input.projectId, model: settings.model, inputChars: characterLength(prompt), outputChars, durationMs: Date.now() - started, result: 'success' });
    return { platforms: output, validation, checks, zhCopy, label: 'AI 草稿，需人工修改确认', model: settings.model };
  } catch (error) {
    logCall(db, { businessId, projectId: input.projectId, model: settings.model, inputChars: characterLength(prompt), outputChars: 0, durationMs: Date.now() - started, result: error.kind || error.message || 'failed' });
    throw error;
  }
}

export function aiMediaAutoPlatforms() { return [...AI_MEDIA_AUTO_PLATFORMS]; }
