import { evaluate, focusEnd, setFiles, typeLines } from '../../../vendor/maitian-publisher/lib/cdp.js';

// 未经真实页面验证，P4 真实验收时只校准此常量。
export const SELECTORS = Object.freeze({
  file: 'input[type="file"][accept*="video"]', editor: '[contenteditable="true"][role="textbox"]',
  identity: '[class*="profile-card"], [class*="identity-module"]', work: '[data-urn*="activity"], [class*="content-list-item"]',
});

const upload = 'https://www.linkedin.com/feed/?shareActive=true';
const worksUrl = 'https://www.linkedin.com/in/me/recent-activity/all/';
const identity = `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.identity)});const a=e?.querySelector('a[href*="/in/"],a[href*="/company/"]');const id=(a?.href.match(/\\/(?:in|company)\\/([^/?#]+)/)||[])[1]||e?.getAttribute('data-member-id');return id?{id:String(id),name:(e?.innerText||'').split('\\n')[0].trim()}:null})()`;

async function collect(T, p) {
  return evaluate(T, `(()=>{const cards=[...document.querySelectorAll(${JSON.stringify(SELECTORS.work)})];const needle=${JSON.stringify(String(p.body || '').slice(0, 60))};const c=cards.find(x=>(x.innerText||'').includes(needle));if(!c)return null;const a=c.querySelector('a[href*="/posts/"],a[href*="/feed/update/"]');return {id:c.getAttribute('data-urn')||null,status:'已发布',url:a?.href||null,time:c.querySelector('time')?.dateTime||null}})()`);
}

export default {
  id: 'linkedin', name: 'LinkedIn', upload, url: upload, ready: `!!document.querySelector(${JSON.stringify(SELECTORS.editor)})`, identity,
  async fill(ctx) {
    const T = ctx.tabId;
    const input = `document.querySelector(${JSON.stringify(SELECTORS.file)})`;
    if (!await evaluate(T, `!!${input}`)) throw new Error('找不到 LinkedIn 视频上传框');
    await setFiles(T, input, [ctx.video]);
    const editor = `document.querySelector(${JSON.stringify(SELECTORS.editor)})`;
    if (!await focusEnd(T, editor)) throw new Error('找不到 LinkedIn 正文编辑器');
    await typeLines(T, [ctx.p.body, ctx.p.link].filter(Boolean).join('\n\n'));
    ctx.log('LinkedIn 视频与正文已填写');
  },
  listWorks: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect },
  links: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect },
};
