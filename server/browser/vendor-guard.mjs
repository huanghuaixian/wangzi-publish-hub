import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanWechatArticleSource } from './wechat-article.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const VENDOR_ROOT = resolve(ROOT, 'vendor/maitian-publisher');
export const CUSTOM_ADAPTER_ROOT = resolve(ROOT, 'server/browser/adapters');

export function verifyVendorManifest(root = VENDOR_ROOT) {
  const manifest = JSON.parse(readFileSync(resolve(root, 'MANIFEST.json'), 'utf8'));
  const results = [];
  for (const [file, expected] of Object.entries(manifest.files)) {
    const actual = createHash('sha256').update(readFileSync(resolve(root, file))).digest('hex');
    results.push({ file, expected, actual, ok: expected === actual });
  }
  return { ok: results.every((item) => item.ok), results, manifest };
}

const ADAPTERS = ['douyin.js', 'bilibili.js', 'xhs.js', 'channels.js'];
const NEW_VENDOR_ADAPTERS = ['youtube.js', 'x.js', 'instagram.js'];
const SCHEDULE_ALLOWLIST = [
  "textContent.includes('定时发布')); if(!l) return false; l.click();",
  "textContent.trim()==='定时'); l && l.click();",
  "input[placeholder=\"请选择发表时间\"]')`); await sleep(600);",
];

export function scanFinalPublishClicks(root = VENDOR_ROOT, customRoot = CUSTOM_ADAPTER_ROOT) {
  const violations = [];
  for (const file of ADAPTERS) {
    const source = readFileSync(resolve(root, 'lib/platforms', file), 'utf8');
    source.split(/\r?\n/).forEach((line, index) => {
      const action = /\b(click|fire|dispatchEvent)\s*\(|\.click\s*\(/.test(line);
      const finalText = /(发布笔记|最终发布|立即发布|确认发布|发布|发表|投稿|submit|publish)/i.test(line);
      if (!action || !finalText || SCHEDULE_ALLOWLIST.some((allowed) => line.includes(allowed))) return;
      violations.push({ file, line: index + 1, source: line.trim() });
    });
  }
  for (const file of NEW_VENDOR_ADAPTERS) {
    const source = readFileSync(resolve(root, 'lib/platforms', file), 'utf8');
    source.split(/\r?\n/).forEach((line, index) => {
      const action = /\brealClick\s*\(|\bclick\s*\(|\.click\s*\(|dispatchEvent\s*\(/.test(line);
      if (!action || NEW_VENDOR_ACTION_ALLOWLIST.has(`${file}:${line.trim()}`)) return;
      violations.push({ file, line: index + 1, source: line.trim() });
    });
  }
  return [...violations, ...scanCustomAdapterFinalActions(customRoot), ...scanShortPostFinalActions()];
}

const NEW_VENDOR_ACTION_ALLOWLIST = new Set([
  "youtube.js:const selected = await evaluate(ctx.tabId, `(()=>{const r=document.querySelector('tp-yt-paper-radio-button[name=${name}]');if(!r)return false;if(r.getAttribute('aria-checked')!=='true')r.click();return true})()`);",
  "youtube.js:const selected = await evaluate(T, `(()=>{const r=document.querySelector('tp-yt-paper-radio-button[name=${name}]');if(!r)return false;if(r.getAttribute('aria-checked')!=='true')r.click();return true})()`);",
  "youtube.js:await evaluate(T, `document.querySelector('button[test-id=REVIEW]').click()`);",
  "youtube.js:if (!await evaluate(T, `!!document.querySelector('#datepicker-trigger')`)) await evaluate(T, `document.querySelector('#second-container-expand-button').click()`);",
  "youtube.js:await evaluate(T, `document.querySelector('#datepicker-trigger').click()`); await sleep(1000);",
  "youtube.js:await evaluate(T, `(()=>{const b=document.querySelector('#toggle-button'); if(b && !${TAG_INPUT}) b.click(); return 1})()`);",
  "x.js:if (!await evaluate(T, `(()=>{const b=document.querySelector('[data-testid=scheduleOption]'); if(!b) return false; b.click(); return true})()`)) { ctx.fail('找不到定时按钮'); return; }",
  "x.js:ss.forEach((el,i)=>{set.call(el,v[i]); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));}); return 1})()`);",
  "x.js:await evaluate(T, `document.querySelector('[data-testid=scheduledConfirmationPrimaryAction]').click()`);",
  'instagram.js:async function realClick(T, expr, what) {',
  'instagram.js:if (!await click(T, expr)) throw new Error(`找不到「${what}」`);',
  "instagram.js:await realClick(T, expr, '时间');",
  "instagram.js:if (!on) await realClick(T, SWITCH, '定时发布内容');",
  "instagram.js:await realClick(T, DATE_BTN, '日期');",
  "instagram.js:await realClick(T, `document.querySelector('button[aria-label=\"Next month\"], button[aria-label=\"下个月\"]')`, '下个月');",
  'instagram.js:if (!await click(T, DAY)) { ctx.fail(`日历里点不了 ${s.m} 月 ${s.d} 日（可能超出可定时范围）`); return; }',
  'instagram.js:await click(T, SCHED_LABEL);   // 让输入框失焦',
  "instagram.js:await realClick(T, svg('新帖子', 'New post'), '创建');",
  "instagram.js:await realClick(T, anyText(L('帖子', 'Post'), 400), '帖子');",
  "instagram.js:if (await evaluate(T, `/Reels 的形式分享|shared as reels/i.test(${dlgText})`)) await realClick(T, anyText(L('确定', 'OK')), '确定');",
  "instagram.js:await realClick(T, CROP, '裁剪');",
  "instagram.js:await realClick(T, anyText(L('原版', 'Original')), '原版');",
  "instagram.js:await realClick(T, anyText(L('继续', 'Next')), '继续');",
  "instagram.js:await realClick(T, CAPTION, '配文框');",
  "instagram.js:await click(T, anyText(L('新 Reels', 'New reel', '创建新帖子', 'Create new post')));",
]);

const CUSTOM_ADAPTERS = ['tiktok.mjs', 'linkedin.mjs', 'threads.mjs', 'pinterest.mjs', 'wechat_mp.mjs', 'zhihu.mjs', 'facebook.mjs', 'x.mjs', 'douyin.mjs', 'xhs.mjs', 'channels.mjs', 'youtube.mjs', 'text-verify.mjs'];
const FINAL_ACTION = /(保存为草稿|群发|发表|发布|\bpost\b|\bpublish\b|\bshare\b)/i;
const CUSTOM_ACTION_ALLOWLIST = [
  "await evaluate(T, `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.scheduleToggle)});if(!e)return false;if(!e.checked)e.dispatchEvent(new MouseEvent('click',{bubbles:true}));return true})()`);",
];

export function scanCustomAdapterFinalActions(root = CUSTOM_ADAPTER_ROOT) {
  const violations = [];
  for (const file of CUSTOM_ADAPTERS) {
    const source = readFileSync(resolve(root, file), 'utf8');
    source.split(/\r?\n/).forEach((line, index) => {
      const action = /\b(click|fire)\s*\(|\.click\s*\(|dispatchEvent\s*\(/.test(line);
      const allowed = CUSTOM_ACTION_ALLOWLIST.includes(line.trim()) || (file === 'x.mjs' && NEW_VENDOR_ACTION_ALLOWLIST.has(`x.js:${line.trim()}`));
      if (action && (!allowed || FINAL_ACTION.test(line))) violations.push({ file, line: index + 1, source: line.trim() });
    });
  }
  return violations;
}

export function scanWechatArticleFinalActions(source) {
  return scanWechatArticleSource(source);
}

export function scanShortPostFinalActions(root = resolve(ROOT, 'server/browser')) {
  const violations = [];
  for (const file of ['x-post.mjs','zhihu-idea.mjs']) {
    readFileSync(resolve(root,file),'utf8').split(/\r?\n/).forEach((line,index)=> {
      const action = /\b(?:cdpClick|clickPoint|click|fire)\s*\(|\.click\s*\(|dispatchEvent\s*\(/.test(line);
      const imageAction = file === 'zhihu-idea.mjs' && ['imageButton.click();', 'insertImageButton.click();', 'await clickPoint(session,tab,result.retry,options);'].includes(line.trim());
      if (action && !imageAction && !['await cdpClick(session,tab,SELECTORS.body,options);', 'await clickPoint(session,tab,entry,options);'].includes(line.trim())) violations.push({file,line:index+1,source:line.trim()});
    });
  }
  return violations;
}
