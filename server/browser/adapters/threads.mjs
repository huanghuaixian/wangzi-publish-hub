import { evaluate, focusEnd, setFiles, typeLines } from '../../../vendor/maitian-publisher/lib/cdp.js';

// 未经真实页面验证，P4 真实验收时只校准此常量。
export const SELECTORS = Object.freeze({ file: 'input[type="file"][accept*="video"]', editor: '[contenteditable="true"][role="textbox"]', identity: 'header a[href^="/@"], [data-pressable-container] a[href^="/@"]', work: 'article' });

const upload = 'https://www.threads.net/';
const worksUrl = 'https://www.threads.net/me';
const identity = `(()=>{const a=document.querySelector(${JSON.stringify(SELECTORS.identity)});const id=(a?.getAttribute('href')?.match(/^\\/@([^/?#]+)/)||[])[1];return id?{id,name:'@'+id}:null})()`;
async function collect(T, p) { return evaluate(T, `(()=>{const n=${JSON.stringify(String(p.body || '').slice(0, 60))};const c=[...document.querySelectorAll(${JSON.stringify(SELECTORS.work)})].find(x=>(x.innerText||'').includes(n));if(!c)return null;const a=c.querySelector('a[href*="/post/"]');return {id:(a?.href.match(/post\\/([^/?#]+)/)||[])[1]||null,status:'已发布',url:a?.href||null,time:c.querySelector('time')?.dateTime||null}})()`); }

export default { id: 'threads', name: 'Threads', upload, url: upload, ready: `!!document.querySelector(${JSON.stringify(SELECTORS.editor)})`, identity,
  async fill(ctx) { const T = ctx.tabId; await setFiles(T, `document.querySelector(${JSON.stringify(SELECTORS.file)})`, [ctx.video]); const editor = `document.querySelector(${JSON.stringify(SELECTORS.editor)})`; if (!await focusEnd(T, editor)) throw new Error('找不到 Threads 正文编辑器'); await typeLines(T, [ctx.p.body, ...(ctx.p.topics || []).map((item) => `#${String(item).replace(/^#/, '')}`)].filter(Boolean).join(' ')); ctx.log('Threads 正文与视频已填写'); },
  listWorks: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect }, links: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect } };
