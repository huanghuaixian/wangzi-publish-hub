import { evaluate, focusEnd, setFiles, setValue, typeLines } from '../../../vendor/maitian-publisher/lib/cdp.js';

// 以下选择器全部待真实页面校准；校准只改这里，不在流程中散落选择器。
export const SELECTORS = Object.freeze({
  file: 'input[type="file"][accept*="video"]',
  cover: 'input[type="file"][accept*="image"]',
  editor: '[contenteditable="true"][role="textbox"], textarea[aria-label*="post" i], textarea[aria-label*="帖子"]',
  scheduleToggle: 'input[type="checkbox"][name*="schedule" i], input[role="switch"][aria-label*="schedule" i]',
  scheduleTime: 'input[type="datetime-local"], input[aria-label*="schedule" i][type="text"]',
  identity: '[data-page-id][data-page-name], [data-testid*="page-selector"], [class*="page-selector"]',
  work: '[data-testid*="post-row"], [class*="content-card"], [class*="post-card"]',
  uploading: '[role="progressbar"], [data-testid*="upload-progress"], [class*="upload-progress"]',
  uploadComplete: '[data-testid*="upload-complete"], [class*="upload-complete"], video[src]',
});

const upload = 'https://business.facebook.com/latest/composer';
const worksUrl = 'https://business.facebook.com/latest/content';
const identity = `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.identity)});const text=e?.innerText||'';const id=e?.getAttribute('data-page-id')||(text.match(/(?:Page ID|主页 ID)[:：\\s]*(\\d+)/i)||[])[1];const name=e?.getAttribute('data-page-name')||text.split(/\\n/).map(x=>x.trim()).find(Boolean)||'';return id?{id:String(id),name}:null})()`;

async function collect(T, p) {
  return evaluate(T, `(()=>{const needle=${JSON.stringify(String(p.body || '').slice(0, 60))};const card=[...document.querySelectorAll(${JSON.stringify(SELECTORS.work)})].find(e=>(e.innerText||'').includes(needle));if(!card)return null;const a=card.querySelector('a[href*="/posts/"],a[href*="/reel/"],a[href*="/videos/"]');const href=a?.href||'';const id=(href.match(/\\/(?:posts|reel|videos)\\/([^/?#]+)/)||[])[1]||card.getAttribute('data-post-id');return {id:id||null,status:/scheduled|已定时|已排期/i.test(card.innerText)?'定时':'已发布',url:href||null,time:card.querySelector('time')?.dateTime||null}})()`);
}

export default {
  id: 'facebook', name: 'Facebook', upload, url: upload,
  ready: `!!document.querySelector(${JSON.stringify(SELECTORS.file)})&&!!document.querySelector(${JSON.stringify(SELECTORS.editor)})`,
  identity,
  async fill(ctx) {
    const T = ctx.tabId;
    const selectedPage = await evaluate(T, identity);
    if (!selectedPage?.id) throw new Error('无法读取 Facebook composer 当前主页，请人工检查');
    if (!ctx.remoteId || String(selectedPage.id) !== String(ctx.remoteId)) throw new Error('Facebook composer 当前主页与已绑定主页不一致');
    await setFiles(T, `document.querySelector(${JSON.stringify(SELECTORS.file)})`, [ctx.video]);
    const cover = ctx.cover('16x9');
    if (cover) {
      const coverInput = await evaluate(T, `!!document.querySelector(${JSON.stringify(SELECTORS.cover)})`);
      if (!coverInput) throw new Error('任务要求 16:9 封面，但找不到 Facebook 封面上传入口');
      await setFiles(T, `document.querySelector(${JSON.stringify(SELECTORS.cover)})`, [cover]);
    }
    const editor = `document.querySelector(${JSON.stringify(SELECTORS.editor)})`;
    if (!await focusEnd(T, editor)) throw new Error('找不到 Facebook 正文编辑器');
    await typeLines(T, ctx.p.body || '');
    if (ctx.schedule) {
      await evaluate(T, `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.scheduleToggle)});if(!e)return false;if(!e.checked)e.dispatchEvent(new MouseEvent('click',{bubbles:true}));return true})()`);
      await setValue(T, `document.querySelector(${JSON.stringify(SELECTORS.scheduleTime)})`, ctx.schedule.text);
    }
    ctx.log(`Facebook 正文已填写，${[...(ctx.p.body || '')].length} 字符`);
    ctx.note('已停在发布或排期按钮前，最终操作由你完成');
  },
  uploadDone: `(()=>{const done=document.querySelector(${JSON.stringify(SELECTORS.uploadComplete)});const active=[...document.querySelectorAll(${JSON.stringify(SELECTORS.uploading)})].some(e=>{const v=Number(e.getAttribute('aria-valuenow'));return !Number.isFinite(v)||v<100});return !!done&&!active})()`,
  listWorks: { url: worksUrl, ready: `document.readyState==='complete'`, collect },
  links: { url: worksUrl, ready: `document.readyState==='complete'`, collect },
};
