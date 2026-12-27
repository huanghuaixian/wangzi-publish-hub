import { evaluate, focusEnd, setFiles, setValue, typeLines } from '../../../vendor/maitian-publisher/lib/cdp.js';

// 未经真实页面验证，P4 真实验收时只校准此常量。
export const SELECTORS = Object.freeze({ file: 'input[type="file"][accept*="video"]', title: 'input[placeholder*="标题"], textarea[placeholder*="标题"]', summary: 'textarea[placeholder*="摘要"]', editor: '[contenteditable="true"][role="textbox"], .ProseMirror', identity: '[class*="account-info"], [class*="weui-desktop-account"]', work: '[class*="publish-item"], [class*="appmsg-item"]' });
const upload = 'https://mp.weixin.qq.com/cgi-bin/appmsg';
const worksUrl = 'https://mp.weixin.qq.com/cgi-bin/appmsgpublish';
const identity = `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.identity)});const t=e?.innerText||'';const id=e?.getAttribute('data-fakeid')||(t.match(/(?:原始ID|微信号)[:：\\s]*([\\w.-]+)/)||[])[1];return id?{id:String(id),name:t.split('\\n')[0].trim()}:null})()`;
async function collect(T, p) { return evaluate(T, `(()=>{const c=[...document.querySelectorAll(${JSON.stringify(SELECTORS.work)})].find(x=>(x.innerText||'').includes(${JSON.stringify(String(p.title || ''))}));if(!c)return null;const a=c.querySelector('a[href]');return {id:c.getAttribute('data-id')||null,status:'已发布',url:a?.href||null,time:(c.innerText.match(/\\d{4}[-/]\\d{2}[-/]\\d{2}[^\\n]*/)||[])[0]||null}})()`); }
// 2026-11-25 真实页面校准：公众号后台各页需带登录 token，固定地址会判为未登录；体检改用后台首页判断登录。
// 文章发布流程待单独方案重做（公众号用于发文章，不是视频）。
const healthUrl = 'https://mp.weixin.qq.com/';
const healthReady = '!!(window.wx&&window.wx.data&&window.wx.data.uin)';
export default { id: 'wechat_mp', name: '公众号', upload, url: upload, healthUrl, healthReady, ready: `!!document.querySelector(${JSON.stringify(SELECTORS.title)})`, identity,
  async fill(ctx) { const T = ctx.tabId; const file = `document.querySelector(${JSON.stringify(SELECTORS.file)})`; if (await evaluate(T, `!!${file}`)) await setFiles(T, file, [ctx.video]); await setValue(T, `document.querySelector(${JSON.stringify(SELECTORS.title)})`, ctx.p.title || ''); const summary = `document.querySelector(${JSON.stringify(SELECTORS.summary)})`; if (await evaluate(T, `!!${summary}`)) await setValue(T, summary, ctx.p.summary || ''); const editor = `document.querySelector(${JSON.stringify(SELECTORS.editor)})`; if (ctx.p.body && await focusEnd(T, editor)) await typeLines(T, ctx.p.body); ctx.log('公众号编辑器已填写，页面保持打开等待人工处理'); },
  listWorks: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect }, links: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect } };
