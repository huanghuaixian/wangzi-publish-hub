import { evaluate, focusEnd, insertText, pressKey, send, setFiles, setValue, typeLines, waitFor } from '../../../vendor/maitian-publisher/lib/cdp.js';

// 未经真实页面验证，P4 真实验收时只校准此常量。
export const SELECTORS = Object.freeze({ file: 'input[type="file"][accept*=".mp4"]', title: 'input[placeholder*="标题"], textarea[placeholder*="标题"]', editor: '[contenteditable="true"][role="textbox"], .public-DraftEditor-content', topic: 'input[placeholder*="话题"]', identity: '[class*="CreatorProfile"], [class*="UserInfo"]', work: '.CreationManage-CreationCard' });
// 2026-11-25 真实页面校准：发视频页为 /upload-video，上传框 accept 列的是 .mp4 等扩展名。
const upload = 'https://www.zhihu.com/upload-video';
const worksUrl = 'https://www.zhihu.com/creator/manage/creation/zvideo';
const identity = `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.identity)});const a=e?.querySelector('a[href*="/people/"]');const id=(a?.href.match(/people\\/([^/?#]+)/)||[])[1]||e?.getAttribute('data-id');return id?{id:String(id),name:(e?.innerText||'').split('\\n')[0].trim()}:null})()`;
async function collect(T, p) {
  const body = String(p.body || '').trim().replace(/\s+/g, ' ');
  if (body.length < 30) return null;
  return evaluate(T, `(()=>{const body=${JSON.stringify(body)};const cards=[...document.querySelectorAll('.CreationManage-CreationCard')].filter(c=>(c.innerText||'').replace(/\\s+/g,' ').includes(body));if(cards.length!==1)return null;const a=cards[0].querySelector('a[href*="/pin/"]');if(!a)return null;const id=(a.href.match(/\\/pin\\/(\\d+)/)||[])[1];return id?{id,status:'已发布',url:a.href,time:null}:null})()`);
}

async function chooseControl(T, expression) {
  const point = await evaluate(T, `(()=>{const e=${expression};if(!e||!e.getClientRects().length)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  if (!point || typeof point.x !== 'number' || typeof point.y !== 'number') throw new Error('知乎封面控件不可用');
  for (const type of ['mousePressed', 'mouseReleased']) await send(T, 'Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
}
export async function setCover(T, path) {
  const previous = await evaluate(T, `document.querySelector('.VideoUploadForm-image')?.src || ''`);
  await chooseControl(T, `[...document.querySelectorAll('.VideoUploadForm-imageContainer button')].find(e=>e.innerText.trim()==='选封面')`);
  if (!await waitFor(T, `!![...document.querySelectorAll('.Modal-title div')].find(e=>e.textContent.trim()==='本地上传'&&e.getClientRects().length)`)) throw new Error('知乎封面弹窗未出现');
  await chooseControl(T, `[...document.querySelectorAll('.Modal-title div')].find(e=>e.textContent.trim()==='本地上传'&&e.getClientRects().length)`);
  const input = `document.querySelector('input[type="file"][accept="image/png,image/jpeg,image/jpg"]')`;
  if (!await waitFor(T, `!!${input}`)) throw new Error('知乎封面上传框未出现');
  await setFiles(T, input, [path]);
  const confirm = `[...document.querySelectorAll('button')].find(e=>e.innerText.trim()==='确认选择'&&e.getClientRects().length&&!e.disabled)`;
  if (!await waitFor(T, `!!(${confirm})`)) throw new Error('知乎封面上传未完成');
  await chooseControl(T, confirm);
  if (!await waitFor(T, `(()=>{const src=document.querySelector('.VideoUploadForm-image')?.src;return !!src&&src!==${JSON.stringify(previous)}})()`)) throw new Error('知乎封面未确认，请人工检查');
}
export async function setTopics(T, topics, bodyEndsInNewline) {
  if (!topics.length) return;
  if (!bodyEndsInNewline) await pressKey(T, 'Enter');
  for (let index = 0; index < topics.length; index++) {
    const topic = String(topics[index]).replace(/^#/, '').trim();
    if (!topic) throw new Error('知乎话题不能为空');
    await insertText(T, `#${topic}`);
    const target = `[...document.querySelectorAll('[role="option"] .topic-name')].find(e=>e.textContent===${JSON.stringify(`#${topic}`)}&&e.getClientRects().length)?.closest('[role="option"]')`;
    if (!await waitFor(T, `!!(${target})`, 12000)) throw new Error(`知乎未找到精确话题「${topic}」，请人工检查`);
    await chooseControl(T, target);
    const expected = `#${topic}`.toLowerCase();
    const linked = `(()=>{const a=[...document.querySelectorAll('.public-DraftEditor-content a.zed-topic[data-topic-id]')];return a.length===${index + 1}&&a.at(-1).innerText.toLowerCase()===${JSON.stringify(expected)}})()`;
    if (!await waitFor(T, linked, 12000)) throw new Error(`知乎话题「${topic}」未正确关联，请人工检查`);
  }
}
export default { id: 'zhihu', name: '知乎', upload, url: upload, ready: `!!document.querySelector(${JSON.stringify(SELECTORS.file)})`, identity,
  async fill(ctx) { await setFiles(ctx.tabId, `document.querySelector(${JSON.stringify(SELECTORS.file)})`, [ctx.video]); ctx.log('知乎视频开始上传'); },
  // 上传后页面才渲染编辑器。仅在显示成功且标题、简介均出现时继续填写。
  uploadDone: `document.body.innerText.includes('上传成功') && !!document.querySelector(${JSON.stringify(SELECTORS.title)}) && !!document.querySelector(${JSON.stringify(SELECTORS.editor)})`,
  async afterUpload(ctx) {
    const T = ctx.tabId;
    const title = await setValue(T, `document.querySelector(${JSON.stringify(SELECTORS.title)})`, ctx.p.title || '');
    if (title !== (ctx.p.title || '')) throw new Error('知乎标题填写失败');
    const editor = `document.querySelector(${JSON.stringify(SELECTORS.editor)})`;
    if (!await focusEnd(T, editor)) throw new Error('找不到知乎简介编辑器');
    await typeLines(T, ctx.p.body || '');
    const body = await evaluate(T, `(${editor}?.innerText || '').replace(/\\r/g,'').trim()`);
    if (body !== String(ctx.p.body || '').replace(/\r/g, '').trim()) throw new Error('知乎简介校验失败，请检查页面');
    await setTopics(T, ctx.p.topics || [], String(ctx.p.body || '').endsWith('\n'));
    if (ctx.p.topics?.length) ctx.log(`知乎话题已关联 ${ctx.p.topics.length} 个`);
    const cover = ctx.cover('16:9');
    if (cover) { await setCover(T, cover); ctx.log('知乎 16:9 封面已设置'); }
    else if (ctx.p.cover_ratios?.some(r => r === '16:9' || r === '16x9')) throw new Error('知乎要求 16:9 封面，但素材版本未提供');
    ctx.log('知乎标题与简介已填写并校验');
  },
  listWorks: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect }, links: { url: worksUrl, ready: `document.querySelectorAll(${JSON.stringify(SELECTORS.work)}).length>0`, collect } };
