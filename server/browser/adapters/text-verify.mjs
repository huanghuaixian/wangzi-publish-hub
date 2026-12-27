import { evaluate, focusSelectAll, typeLines, insertText, send } from '../../../vendor/maitian-publisher/lib/cdp.js';

export function normalizeText(value) {
  return String(value ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00a0/g, ' ').split(/\r\n|\r|\n/).map(line => line.trim()).join('');
}

export function compareText(actual, expected, topics = []) {
  if (actual === null) return { status: 'missing-editor', matches: false, missing: [] };
  if (typeof actual !== 'string') return { status: 'mismatch', matches: false, missing: topics };
  // 删除明确配置的话题，保留其他正文，包括正文中原有的井号内容。
  const clean = value => {
    let s = String(value ?? '');
    for (const topic of topics) {
      const t = String(topic).replace(/^#+/, '').trim();
      if (!t) continue;
      const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      s = s.replace(new RegExp(`#\\s*${escaped}(?:#(?![\\p{L}\\p{N}_]))?`, 'gu'), '');
    }
    return normalizeText(s);
  };
  const missing = topics.filter(t => {
    const topic = String(t).replace(/^#+/, '').trim();
    if (!topic) return false;
    const escaped = topic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return !new RegExp(`#\\s*${escaped}`).test(actual);
  });
  const matches = clean(actual) === clean(expected);
  return { status: matches ? 'match' : 'mismatch', matches, missing };
}

export function wrapTextAdapter(vendor, { name, box, field, topics = false, refill = true, multiline = true }) {
  async function verify(ctx, repair) {
    const expected = ctx.p[field] ?? '';
    const requested = topics ? (ctx.p.topics || []) : [];
    const read = async () => compareText(await evaluate(ctx.tabId, `(${box})?.innerText ?? null`), expected, requested);
    let result = await read();
    // 带话题的富文本无法安全重建平台话题块；YouTube 进入可见性页后也无法保证编辑器可见。
    if (result.status === 'mismatch' && repair && refill && !requested.length) {
      await ctx.withFocus(async () => {
        if (!await focusSelectAll(ctx.tabId, box)) return;
        const key = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };
        await send(ctx.tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
        await send(ctx.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
        if (multiline) await typeLines(ctx.tabId, expected); else await insertText(ctx.tabId, expected);
      });
      result = await read();
    }
    if (result.status === 'missing-editor') { ctx.note(`${name}无法回读正文（编辑器已不在页面），请人工确认正文`); return; }
    if (!result.matches) { ctx.fail(`${name}正文未填入，请手动粘贴正文`); return; }
    if (result.missing.length) ctx.note(`话题未确认：${result.missing.join('、')}`);
    ctx.log(`正文：${expected.length} 字，已回读确认`);
  }
  return { ...vendor,
    async fill(ctx) { await vendor.fill(ctx); await verify(ctx, true); },
    async afterUpload(ctx) { if (vendor.afterUpload) await vendor.afterUpload(ctx); await verify(ctx, true); },
  };
}
