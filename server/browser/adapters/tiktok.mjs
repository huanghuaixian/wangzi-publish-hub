import { evaluate, focusEnd, setFiles, setValue, typeLines } from '../../../vendor/maitian-publisher/lib/cdp.js';

// 未经真实页面验证，P4 真实验收时只校准此常量。
export const SELECTORS = Object.freeze({
  file: 'input[type="file"][accept*="video"]', caption: '[contenteditable="true"][data-e2e*="caption"], [contenteditable="true"][aria-label*="caption"]',
  scheduleToggle: 'input[type="checkbox"][name*="schedule"]', scheduleTime: 'input[type="datetime-local"], input[placeholder*="Schedule"]',
  identity: '[data-e2e*="account"], [class*="account-info"], [class*="user-info"]', work: '[data-e2e*="video-card"], [class*="video-card"]',
});

const upload = 'https://www.tiktok.com/tiktokstudio/upload';
const worksUrl = 'https://www.tiktok.com/tiktokstudio/content';
const identity = `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.identity)});const t=e?.innerText||'';const id=e?.getAttribute('data-user-id')||(t.match(/@([\\w.-]+)/)||[])[1];return id?{id:String(id),name:t.split('\\n')[0].trim()}:null})()`;

async function collect(T, p) {
  return evaluate(T, `(()=>{const cards=[...document.querySelectorAll(${JSON.stringify(SELECTORS.work)})];const needle=${JSON.stringify(String(p.body || '').slice(0, 60))};const c=cards.find(x=>(x.innerText||'').includes(needle));if(!c)return null;const a=c.querySelector('a[href*="/video/"]');return {id:(a?.href.match(/video\\/(\\d+)/)||[])[1]||null,status:/scheduled/i.test(c.innerText)?'定时':'已发布',url:a?.href||null,time:(c.innerText.match(/\\d{4}[-/]\\d{2}[-/]\\d{2}[^\\n]*/)||[])[0]||null}})()`);
}

export default {
  id: 'tiktok', name: 'TikTok', upload, url: upload, ready: `!!document.querySelector(${JSON.stringify(SELECTORS.file)})`, identity,
  async fill(ctx) {
    const T = ctx.tabId;
    await setFiles(T, `document.querySelector(${JSON.stringify(SELECTORS.file)})`, [ctx.video]);
    const editor = `document.querySelector(${JSON.stringify(SELECTORS.caption)})`;
    if (!await focusEnd(T, editor)) throw new Error('找不到 TikTok 描述编辑器');
    const text = [ctx.p.body, ...(ctx.p.topics || []).map((item) => `#${String(item).replace(/^#/, '')}`)].filter(Boolean).join(' ');
    await typeLines(T, text);
    if (ctx.schedule) {
      await evaluate(T, `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.scheduleToggle)});if(!e)return false;if(!e.checked)e.dispatchEvent(new MouseEvent('click',{bubbles:true}));return true})()`);
      await setValue(T, `document.querySelector(${JSON.stringify(SELECTORS.scheduleTime)})`, ctx.schedule.text);
    }
    ctx.log(`TikTok 描述已填写，${[...text].length} 字符`);
  },
  listWorks: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect },
  links: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect },
};
