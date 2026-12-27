import vendor from '../../../vendor/maitian-publisher/lib/platforms/x.js';
import { evaluate, setFiles, sleep, waitFor, focusEnd, focusSelectAll, typeLines, send } from '../../../vendor/maitian-publisher/lib/cdp.js';

const BOX = `document.querySelector('[data-testid=tweetTextarea_0]')`;
const FAILURE = 'X 正文未填入发帖框，请手动粘贴正文';

export function normalizeXText(value) {
  return String(value ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00a0/g, ' ').split(/\r\n|\r|\n/).map(line => line.trim()).join('');
}

async function readText(T) {
  return evaluate(T, `(${BOX})?.innerText ?? null`);
}

async function verify(ctx) {
  const text = await readText(ctx.tabId);
  return typeof text === 'string' && normalizeXText(text) === normalizeXText(ctx.p.text);
}

async function type(ctx, clear = false) {
  await ctx.withFocus(async () => {
    const found = clear ? await focusSelectAll(ctx.tabId, BOX) : await focusEnd(ctx.tabId, BOX);
    if (!found) throw new Error(FAILURE);
    if (clear) {
      const key = { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 };
      await send(ctx.tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
      await send(ctx.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
    }
    await typeLines(ctx.tabId, ctx.p.text);
  });
}

// 定时：发帖框的日历按钮 → 月、日、年、时（24 小时）、分五个下拉框 → Confirm
async function schedule(ctx) {
  const T = ctx.tabId, s = ctx.schedule;
  if (!await evaluate(T, `(()=>{const b=document.querySelector('[data-testid=scheduleOption]'); if(!b) return false; b.click(); return true})()`)) { ctx.fail('找不到定时按钮'); return; }
  if (!await waitFor(T, `document.querySelectorAll('[role=dialog] select').length>=5`, 15000)) { ctx.fail('定时弹窗没打开'); return; }
  await sleep(500);
  await evaluate(T, `(()=>{const v=['${s.m}','${s.d}','${s.y}','${s.hh}','${s.mm}']; const ss=[...document.querySelectorAll('[role=dialog] select')].slice(0,5);
    const set=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set;
    ss.forEach((el,i)=>{set.call(el,v[i]); el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true}));}); return 1})()`);
  // 回读下拉框，没设上就报异常（2026-11-12 出现过小时/分钟没生效、停在默认时间）
  const vals = await evaluate(T, `[...document.querySelectorAll('[role=dialog] select')].slice(0,5).map(s=>s.value).join(',')`);
  // 按数字比：页面上分钟是「0」，期望值可能写成「00」（2026-11-12 第 37 期因此误报）
  const want = [s.m, s.d, s.y, s.hh, s.mm].map(Number).join(',');
  if (vals.split(',').map(Number).join(',') !== want) { ctx.fail(`定时下拉框没设上：页面 ${vals}，应为 ${want}`); return; }
  await sleep(500);
  await evaluate(T, `document.querySelector('[data-testid=scheduledConfirmationPrimaryAction]').click()`);
  await sleep(1500);
  const got = await evaluate(T, `([...document.querySelectorAll('*')].find(e=>e.childElementCount===0&&/Will send on/.test(e.textContent))||{}).textContent||''`);
  if (got) ctx.log(`定时发布：${got.trim()}`);
  else ctx.fail('定时没设上，请在发帖框里手动设置');
}

// 定时设置逻辑沿用 vendor/maitian-publisher/lib/platforms/x.js。
export default {
  ...vendor,
  async fill(ctx) {
    await type(ctx);
    await setFiles(ctx.tabId, `document.querySelector('input[data-testid=fileInput]')`, [ctx.video]);
    ctx.log('视频开始上传');
    await sleep(3000);
    if (!await verify(ctx)) {
      await type(ctx, true);
      if (!await verify(ctx)) { ctx.fail(FAILURE); return; }
    }
    ctx.log(`正文：${ctx.p.text.length} 字，已回读确认`);
    if (ctx.schedule) await schedule(ctx);
    ctx.note('不要关掉发帖框，关掉会丢失');
  },
  async afterUpload(ctx) {
    if (!await verify(ctx)) ctx.fail(FAILURE);
  },
};
