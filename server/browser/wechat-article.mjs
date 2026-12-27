import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openAccountSession } from './chrome.mjs';
import {
  cdpClick, cdpClickMatchingText, clickPoint, delayMs, evaluate, insertHumanText,
  locate, paste, pause, rectExpression, selectAll, send, waitFor, waitOptional,
  writeHtmlClipboard,
} from './human-input.mjs';

export { writeHtmlClipboard } from './human-input.mjs';

// 待真实验收校准：封面入口、原创弹窗、赞赏弹窗的页面结构可能随公众号后台更新。
export const SELECTORS = Object.freeze({
  homeBody: '#app, .weui-desktop-layout__main, body',
  createEntry: '.new_creation, [class*="new_creation"], [class*="create_entry"]',
  articleEntry: 'a[href*="appmsg_edit"], [class*="create"] [data-type="article"], [class*="create"] li:nth-child(1)',
  title: '.ProseMirror[data-placeholder*="标题"]',
  author: '#author',
  body: '.ProseMirror:not([data-placeholder*="标题"])',
  summary: '#js_description',
  coverArea: '.js_cover_btn_area',
  coverLocal: '.js_imagedialog',
  coverFile: '.weui-desktop-dialog__wrp input[type="file"]',
  coverCropConfirm: '[class*="crop"] [class*="dialog"] .weui-desktop-btn_primary, [class*="crop"] [class*="confirm"]',
  // 2026-11-26 实测：可点的是设置区「原创」整行；#js_original_open 是隐藏元素。
  // 该行类名在不同编辑页里是 js_original_apply 或 js_original_apply_cell（未声明时也可能是后者），按可见行和文字判断状态。
  originalEntry: '.origined__setting-group.js_original_apply, .origined__setting-group.js_original_apply_cell',
  originalTextType: '[class*="original"] [data-type="text"], [class*="original"] [class*="text_original"]',
  originalAuthor: '[class*="original"] input[maxlength="8"], [class*="original"] input[name*="author"]',
  originalQuickReprint: '[class*="original"] [class*="reprint"] input, [class*="original"] [class*="reprint"] [role="switch"]',
  originalAcknowledge: '[class*="original"] [class*="agreement"] input[type="checkbox"]',
  originalConfirm: '[class*="original"] [class*="dialog"] .weui-desktop-btn_primary, [class*="original"] [class*="confirm"]',
  // 声明原创后出现的「赞赏 不开启」整行；.js_reward_setting_title 是隐藏元素
  rewardEntry: '.js_reward_open_cell',
  rewardAccount: '[class*="reward"] [class*="account"], [class*="reward"] [role="radio"]',
  rewardConfirm: '[class*="reward"] [class*="dialog"] .weui-desktop-btn_primary, [class*="reward"] [class*="confirm"]',
});

const STEP_LABELS = Object.freeze({
  opening: '打开编辑页', title: '标题', author: '作者', body: '正文与图片转存',
  summary: '摘要', cover: '封面', original: '原创', reward: '赞赏', complete: '已填好',
});

// 网络较慢时适当放宽页面与转存等待超时
const DEFAULT_TIMEOUT = 60_000;
const FORBIDDEN_CLICK_WORDS = ['保存为草稿', '预览', '发表', '群发', 'AI 生成内容', '付费', '合集', '留言'];
const FORBIDDEN_CLICK_SELECTORS = /(?:js_submit|js_send|publish|preview|save[_-]?(?:draft)?|mass[_-]?send)/i;

async function tabs(session) {
  if (session.listTabs) return session.listTabs();
  if (session.client?.tabs?.query) return session.client.tabs.query({});
  throw new Error('CDP 会话不能读取标签页');
}

async function tab(session, tabId) {
  if (session.getTab) return session.getTab(tabId);
  if (session.client?.tabs?.get) return session.client.tabs.get(tabId);
  return (await tabs(session)).find((item) => item.id === tabId);
}

async function locateMatchingText(session, tabId, selector, text, options) {
  const expression = `(()=>{const el=[...document.querySelectorAll(${JSON.stringify(selector)})].find(item=>String(item.innerText||item.textContent||'').trim().includes(${JSON.stringify(text)}));if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();if(!r.width||!r.height)return null;return{x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height}})()`;
  return waitFor(() => evaluate(session, tabId, expression), options, `页面选项未出现：${text}`, options.elementTimeoutMs ?? DEFAULT_TIMEOUT);
}

// 2026-11-26 实测：摘要框只在键盘事件时更新页面内部计数/数据，Input.insertText 分段输入后计数停在旧值（显示 32/120，实际 93 字）。
// 输完后像人一样按一下 End，页面即按完整内容重新计数（79/120）。
async function pressEnd(session, tabId) {
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', modifiers: 4, commands: ['moveToEndOfDocument'] });
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', modifiers: 4 });
}

async function replaceText(session, tabId, selector, value, options) {
  await cdpClick(session, tabId, selector, options);
  await selectAll(session, tabId);
  await insertHumanText(session, tabId, value, options);
  await pause(options, 200, 500);
  await pressEnd(session, tabId);
}

// 公众号摘要计数：英文字母、数字、半角符号按半个字计
export function wechatSummaryCount(text) {
  let total = 0;
  for (const char of String(text || '')) total += char.charCodeAt(0) < 128 ? 0.5 : 1;
  return total;
}

async function verifySummaryCounter(session, tabId, summary, options) {
  const shown = await evaluate(session, tabId, `(()=>{const d=document.querySelector(${JSON.stringify(SELECTORS.summary)});if(!d)return null;const box=d.closest('.frm_textarea_box,.weui-desktop-form__textarea-box')||d.parentElement;const m=String(box.innerText||'').match(/(\\d+)\\/120/);return {count:m?Number(m[1]):null,value:d.value}})()`);
  if (!shown || typeof shown !== 'object' || shown.count === null) return;
  if (shown.value !== summary) throw new Error('摘要内容与终审稿不一致（输入时丢字），已停止');
  const expected = wechatSummaryCount(summary);
  if (Math.abs(shown.count - expected) > 1) options.log?.(`摘要计数显示 ${shown.count}/120，按全文应约为 ${Math.round(expected)}，请人工检查摘要`);
  else options.log?.(`摘要已填写：计数 ${shown.count}/120`);
}

async function pressEscape(session, tabId) {
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape' });
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape' });
}

// 粘贴后编辑器会把原有的空段落留在正文末尾（真实页面 2026-11-26：<section><br class="ProseMirror-trailingBreak"></section>）。
// 真实页面实测：在空段落里按退格会删掉上一段最后一个字（「……」变「…」），不能用退格。
// 可行做法（2026-11-26 实测）：光标到文末空段落 → 按 ← 回到上一段末尾 → 按 Delete 向前删除，把空段落并掉；
// 每次删除后核对正文字数与图片数不变、段落数减少，否则立刻撤销并停止。
const TRAILING_EMPTY_EXPRESSION = (bodySelector, titleSelector) => `(()=>{const ed=[...document.querySelectorAll(${JSON.stringify(bodySelector)})].find(e=>!e.matches(${JSON.stringify(titleSelector)}));if(!ed)return {empty:false};const content=String(ed.textContent||'').length;const imgs=ed.querySelectorAll('img:not(.ProseMirror-separator)').length;if(ed.children.length<2)return {empty:false,content,imgs,blocks:ed.children.length};const last=ed.lastElementChild;const empty=!String(last.textContent||'').trim()&&!last.querySelector('img:not(.ProseMirror-separator),video,iframe,mp-common-profile,hr');const sel=getSelection();const ok=!!sel&&sel.rangeCount>0&&sel.isCollapsed;const caret=ok&&last.contains(sel.anchorNode);const before=ok&&!caret&&ed.contains(sel.anchorNode);return {empty,caret,before,content,imgs,blocks:ed.children.length}})()`;

async function removeTrailingEmptyParagraphs(session, tabId, options) {
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', modifiers: 4, commands: ['moveToEndOfDocument'] });
  await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', modifiers: 4 });
  let removed = 0;
  for (let index = 0; index < 3; index += 1) {
    const state = await evaluate(session, tabId, TRAILING_EMPTY_EXPRESSION(SELECTORS.body, SELECTORS.title));
    if (!state?.empty) break;
    if (!state.caret) { options.log?.('正文末尾有空行，但光标不在该处，未自动删除'); break; }
    await pause(options, 200, 600);
    await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', commands: ['moveLeft'] });
    await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowLeft', code: 'ArrowLeft' });
    await pause(options, 200, 500);
    const moved = await evaluate(session, tabId, TRAILING_EMPTY_EXPRESSION(SELECTORS.body, SELECTORS.title));
    if (!moved?.before) { options.log?.('正文末尾有空行，但光标没能回到上一段末尾，未自动删除'); break; }
    await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', commands: ['deleteForward'] });
    await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete' });
    await pause(options, 300, 700);
    const after = await evaluate(session, tabId, TRAILING_EMPTY_EXPRESSION(SELECTORS.body, SELECTORS.title));
    if (after && (after.content !== state.content || after.imgs !== state.imgs || (after.blocks ?? 0) >= state.blocks)) {
      // 删除碰到了正文文字或图片，或空段落没被并掉：立刻撤销并停止，不再继续删
      await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', key: 'z', code: 'KeyZ', modifiers: 4, commands: ['undo'] });
      await send(session, tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: 'z', code: 'KeyZ', modifiers: 4 });
      options.log?.('删除末尾空行时碰到了正文内容，已撤销，请人工检查文末');
      break;
    }
    removed += 1;
  }
  if (removed) options.log?.(`已删除正文末尾空行 ${removed} 处`);
  return removed;
}

// 2026-11-26 真实页面校准（只在当前可见弹窗内按文字定位，避免点到页面其他同样式按钮）
// 同一弹窗内各步骤的按钮都在 DOM 里（如选择图片步骤里藏着裁剪步骤的「确定/完成」），只取看得见的那个。
const DIALOG = `[...document.querySelectorAll('.weui-desktop-dialog__wrp')].filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0}).pop()`;
const pointOf = (expr) => `(()=>{const el=(${expr});if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();if(!r.width||!r.height)return null;return{x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height}})()`;
const inDialogText = (selector, texts) => pointOf(`(()=>{const d=${DIALOG};if(!d)return null;const want=${JSON.stringify(texts)};return [...d.querySelectorAll(${JSON.stringify(selector)})].find(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&want.includes(String(e.innerText||e.textContent||'').trim())})})()`);

async function clickInDialog(session, tabId, selector, texts, options, message) {
  const point = await waitFor(() => evaluate(session, tabId, inDialogText(selector, texts)), options, message, options.elementTimeoutMs ?? DEFAULT_TIMEOUT);
  await clickPoint(session, tabId, point, options);
  await pause(options);
}

// 弹窗内「我已阅读并同意…协议」：未勾选时点一下
async function ensureDialogAgreement(session, tabId, options) {
  const state = await evaluate(session, tabId, `(()=>{const d=${DIALOG};if(!d)return 'none';const l=[...d.querySelectorAll('label')].find(e=>/我已阅读并同意/.test(e.innerText||''));if(!l)return 'none';const i=l.querySelector('input[type=checkbox]')||l.parentElement.querySelector('input[type=checkbox]');if(!i)return 'none';return i.checked?'checked':'unchecked'})()`);
  if (state === 'unchecked') await clickInDialog(session, tabId, 'label', [await evaluate(session, tabId, `(()=>{const d=${DIALOG};const l=[...d.querySelectorAll('label')].find(e=>/我已阅读并同意/.test(e.innerText||''));return String(l.innerText||'').trim()})()`)], options, '没有找到协议勾选框');
}

async function uploadCover(session, tabId, path, options) {
  // 悬停封面区出现小菜单（从正文选择 / 从图片库选择 / 微信扫码上传 / 一键生成封面），本地图片走「从图片库选择 → 上传文件」
  // 页面上可能有多个 .js_imagedialog（如正文插图），只取悬停后可见的那个；悬停菜单易因滚动收起，最多重试 5 次。
  const area = await locate(session, tabId, SELECTORS.coverArea, options);
  const visibleEntry = `(()=>{const el=[...document.querySelectorAll(${JSON.stringify(SELECTORS.coverLocal)})].find(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility!=='hidden'});if(!el)return null;const r=el.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height}})()`;
  let entry = null;
  for (let attempt = 0; attempt < 5 && !entry; attempt += 1) {
    await send(session, tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: area.x - 6 + attempt * 3, y: area.y, button: 'none', buttons: 0 });
    entry = await waitOptional(() => evaluate(session, tabId, visibleEntry), options, 1500);
  }
  if (!entry) throw new Error('封面区悬停后没有出现「从图片库选择」');
  // 从封面区平移到菜单项上，不经过别处，避免菜单收起
  await send(session, tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: (area.x + entry.x) / 2, y: (area.y + entry.y) / 2, button: 'none', buttons: 0 });
  await clickPoint(session, tabId, entry, options);
  const input = await waitFor(() => evaluate(session, tabId, `document.querySelector(${JSON.stringify(SELECTORS.coverFile)})`, false), options, '没有找到封面文件输入框');
  if (!input?.objectId) throw new Error('封面文件输入框不可用');
  await send(session, tabId, 'DOM.setFileInputFiles', { objectId: input.objectId, files: [path] });
  await pause(options, 3000, 6000);
  // 只点「选择图片」对话框里的下一步/确定，再处理可能出现的裁剪框
  // 封面约 1–2MB，网速慢时上传超过 1 分钟；等图片库里出现已选中的图片且「下一步」可点再点
  const nextPoint = await waitFor(() => evaluate(session, tabId, `(()=>{const d=${DIALOG};if(!d||!d.querySelector('.weui-desktop-img-picker__item.selected'))return null;return ${inDialogText('.weui-desktop-btn:not(.weui-desktop-btn_disabled):not([disabled])', ['下一步', '确定'])}})()`), options, '封面上传后「下一步」一直不可点（可能网络太慢）', options.imageTimeoutMs ?? 180_000);
  await clickPoint(session, tabId, nextPoint, options); // ARTICLE_CLICK_WHITELIST cover-next
  await pause(options);
  // 2026-11-26 真实页面：下一步后进入「编辑封面」裁剪步骤（2.35:1 / 1:1），按钮为「上一步 / 确认」
  const crop = await waitOptional(() => evaluate(session, tabId, inDialogText('.weui-desktop-btn', ['确认', '完成', '确定'])), options, options.coverCropWaitMs ?? 30_000);
  if (crop) { await clickPoint(session, tabId, crop, options); await pause(options); } // ARTICLE_CLICK_WHITELIST cover-crop-confirm
  // 等对话框真正关闭（封面处理完）再进行下一步，否则后续弹窗定位会落到这个对话框上
  await waitFor(() => evaluate(session, tabId, `!(${DIALOG})`), options, '封面对话框没有关闭（裁剪未确认）', options.imageTimeoutMs ?? 180_000);
}

async function setOriginal(session, tabId, defaults, options) {
  if (!defaults.original.enabled) return;
  const visibleEntry = `[...document.querySelectorAll(${JSON.stringify(SELECTORS.originalEntry)})].find(g=>g.getBoundingClientRect().width>0)`;
  const done = await evaluate(session, tabId, `(()=>{const g=${visibleEntry};return g?String(g.innerText||'').replace(/\\s+/g,' ').trim():null})()`);
  if (typeof done === 'string' && done.includes('文字原创')) { options.log?.(`原创已声明，保持不变：${done}`); return; }
  const entryPoint = await waitFor(() => evaluate(session, tabId, pointOf(visibleEntry)), options, '没有找到「原创」设置行', options.elementTimeoutMs ?? DEFAULT_TIMEOUT);
  await clickPoint(session, tabId, entryPoint, options);
  await pause(options);
  await clickInDialog(session, tabId, 'label', ['文字原创'], options, '原创弹窗没有「文字原创」选项');
  // 原创弹窗里唯一可见的文本框通常是「白名单」；作者在「作者」那一行，常为不可编辑文字（取自赞赏账户）。只读取/填写作者行，绝不碰白名单。
  const authorRow = `(()=>{const d=${DIALOG};const l=d&&d.querySelector('.js_customerauthor_label');return l&&(l.closest('.weui-desktop-form__control-group')||l.parentElement)})()`;
  const author = await evaluate(session, tabId, `(()=>{const row=${authorRow};if(!row)return null;const vis=e=>e&&e.getBoundingClientRect().width>0;const fixed=row.querySelector('.js_reward_author_uneditable');if(vis(fixed))return {value:String(fixed.innerText||'').trim(),editable:false};const input=[...row.querySelectorAll('input[type=text]')].find(vis);return input?{value:input.value.trim(),editable:true}:null})()`);
  if (author && author.value !== defaults.original.author) {
    if (!author.editable) options.log?.(`原创作者显示为「${author.value}」（由赞赏账户决定，页面不可改），与默认「${defaults.original.author}」不同，请人工确认`);
    else {
      const point = await evaluate(session, tabId, pointOf(`(()=>{const row=${authorRow};return row&&[...row.querySelectorAll('input[type=text]')].find(e=>e.getBoundingClientRect().width>0)})()`));
      if (!point) throw new Error('原创弹窗作者输入框不可用');
      await clickPoint(session, tabId, point, options);
      await selectAll(session, tabId);
      await insertHumanText(session, tabId, defaults.original.author, options);
    }
  }
  if (defaults.original.quick_reprint) {
    const on = await evaluate(session, tabId, `(()=>{const d=${DIALOG};const i=d&&d.querySelector('.weui-desktop-switch__input');return !!(i&&i.checked)})()`);
    if (!on) {
      const point = await evaluate(session, tabId, pointOf(`(()=>{const d=${DIALOG};return d&&d.querySelector('.weui-desktop-switch')})()`));
      if (point) { await clickPoint(session, tabId, point, options); await pause(options); }
    }
  }
  if (defaults.original.acknowledge) await ensureDialogAgreement(session, tabId, options);
  await clickInDialog(session, tabId, '.weui-desktop-btn', ['确定'], options, '原创弹窗没有「确定」'); // ARTICLE_CLICK_WHITELIST original-confirm
  options.log?.('已按账号默认设置声明原创');
}

async function setReward(session, tabId, defaults, options) {
  if (!defaults.reward.enabled) return;
  const current = await evaluate(session, tabId, `(()=>{const g=document.querySelector(${JSON.stringify(SELECTORS.rewardEntry)});return g&&g.getBoundingClientRect().width>0?String(g.innerText||'').replace(/\\s+/g,' ').trim():null})()`);
  if (typeof current === 'string' && current.includes(`账户: ${defaults.reward.account}`)) { options.log?.(`赞赏已开启，保持不变：${current}`); return; }
  const entry = await waitFor(() => evaluate(session, tabId, pointOf(`(()=>{const g=document.querySelector(${JSON.stringify(SELECTORS.rewardEntry)});return g&&g.getBoundingClientRect().width>0?g:null})()`)), options, '没有找到赞赏设置（需先声明原创）');
  await clickPoint(session, tabId, entry, options);
  await pause(options);
  await clickInDialog(session, tabId, 'label', ['赞赏作者'], options, '赞赏弹窗没有「赞赏作者」选项');
  const account = await evaluate(session, tabId, `(()=>{const d=${DIALOG};const i=d&&[...d.querySelectorAll('input[placeholder*="赞赏账户"]')].find(e=>e.getBoundingClientRect().width>0);return i?i.value.trim():null})()`);
  if (account !== defaults.reward.account) {
    await clickInDialog(session, tabId, '*', [defaults.reward.account], options, `赞赏账户列表里没有「${defaults.reward.account}」`);
  }
  await ensureDialogAgreement(session, tabId, options);
  await clickInDialog(session, tabId, '.weui-desktop-btn', ['确定'], options, '赞赏弹窗没有「确定」'); // ARTICLE_CLICK_WHITELIST reward-confirm
  options.log?.(`已按账号默认设置选择赞赏账户 ${defaults.reward.account}`);
}

async function ensureHome(session, options) {
  // 2026-11-26 实测：编辑页自动保存后地址会变成 appmsg?t=media/appmsg_edit&…（不带 _v2），不能被当成首页。
  // 优先用后台首页 /cgi-bin/home；其次任何不是图文编辑（appmsg）的后台页；都没有就新开首页。
  const all = await tabs(session);
  const onMp = (item) => { try { return new URL(item.url).hostname === 'mp.weixin.qq.com'; } catch { return false; } };
  const existing = all.find((item) => onMp(item) && item.url.includes('/cgi-bin/home'))
    || all.find((item) => onMp(item) && !item.url.includes('appmsg'));
  const created = existing?.id == null;
  const tabId = existing?.id ?? await session.open('https://mp.weixin.qq.com/', true);
  await send(session, tabId, 'Page.bringToFront');
  let bodyLength = Number(await evaluate(session, tabId, `String(document.body?.innerText||'').trim().length`));
  if (bodyLength < (options.homeTextMinimum ?? 80)) {
    await send(session, tabId, 'Page.reload', { ignoreCache: false });
    bodyLength = Number(await waitFor(async () => {
      const count = Number(await evaluate(session, tabId, `String(document.body?.innerText||'').trim().length`));
      return count >= (options.homeTextMinimum ?? 80) ? count : 0;
    }, options, '公众号后台主体未渲染', options.pageTimeoutMs ?? DEFAULT_TIMEOUT));
  }
  const info = await tab(session, tabId);
  const pageUrl = new URL(info.url);
  const token = pageUrl.searchParams.get('token');
  if (!token) throw new Error('公众号后台地址缺少登录 token');
  const identity = await evaluate(session, tabId, `(()=>{const d=(window.wx&&window.wx.data)||{};return d.uin?{id:String(d.uin),name:String(d.nick_name_decode||d.nick_name||'').trim()}:null})()`);
  if (!identity?.id) throw new Error('无法确认公众号身份');
  return { tabId, token, identity, created };
}

// 2026-11-26 真实页面校准：首页「新的创作」面板下各入口是纯文字项，点文字正好为「文章」的那一项，会新开 appmsg_edit_v2 标签。
const ARTICLE_ENTRY_EXPRESSION = `(()=>{const h=[...document.querySelectorAll('h2,h3,div,span')].find(e=>e.childElementCount===0&&e.textContent.trim()==='新的创作');if(!h)return null;let panel=h;for(let i=0;i<6&&panel;i++){panel=panel.parentElement;if(panel&&/选择已有内容|贴图|转载/.test(panel.innerText||''))break;}if(!panel)return null;const el=[...panel.querySelectorAll('*')].filter(e=>(e.innerText||'').trim()==='文章').sort((a,b)=>a.querySelectorAll('*').length-b.querySelectorAll('*').length)[0];if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();if(!r.width||!r.height)return null;return{x:r.left+r.width/2,y:r.top+r.height/2,width:r.width,height:r.height}})()`;

async function openEditor(session, homeTabId, options) {
  const before = new Set((await tabs(session)).map((item) => item.id));
  const point = await waitFor(() => evaluate(session, homeTabId, ARTICLE_ENTRY_EXPRESSION), options, '首页没有找到「新的创作 → 文章」入口', options.elementTimeoutMs ?? DEFAULT_TIMEOUT);
  await pause(options);
  const random = options.random || Math.random;
  for (let index = 0; index < 3; index += 1) {
    await send(session, homeTabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x + (random() - 0.5) * 8, y: point.y + (random() - 0.5) * 6, button: 'none', buttons: 0 });
  }
  await send(session, homeTabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 });
  await send(session, homeTabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 });
  // 只认本次点击后新出现的编辑页，绝不复用已打开的旧编辑页（可能是别的草稿）。
  const editor = await waitFor(async () => (await tabs(session)).find((item) => !before.has(item.id) && item.url.includes('appmsg_edit_v2')),
    options, '公众号文章编辑页没有打开', options.pageTimeoutMs ?? DEFAULT_TIMEOUT);
  await send(session, editor.id, 'Page.bringToFront');
  // 编辑器脚本偶发加载失败（如 VPN 下 res.wx.qq.com 断连）时页面只剩页脚：等不到标题框就刷新一次再等。
  let ready = await waitOptional(() => evaluate(session, editor.id, rectExpression(SELECTORS.title)), options, options.editorFirstWaitMs ?? 40000);
  for (let reload = 1; !ready && reload <= 2; reload += 1) {
    options.log?.(`编辑器未加载完整，第 ${reload} 次刷新`);
    await send(session, editor.id, 'Page.reload', { ignoreCache: false });
    await pause(options, 2000, 3500);
    ready = await waitOptional(() => evaluate(session, editor.id, rectExpression(SELECTORS.title)), options, options.elementTimeoutMs ?? DEFAULT_TIMEOUT);
  }
  if (!ready) throw new Error('编辑器刷新 2 次后仍未加载完整（网络较慢或 VPN 分流问题，可稍后重试）');
  return editor.id;
}

export function expectedImageCount(html) {
  return (String(html || '').match(/<img\b/gi) || []).length;
}

// 2026-11-26 真实页面：粘贴后编辑器要几秒才渲染出内容，过早检查会得到「0 张图、无待转存」而误判完成。
// 必须等到图片数达到定稿 HTML 里的数量、全部转为图床地址，且正文字数连续两次不变。
async function waitForImages(session, tabId, options, expected = 0) {
  const timeoutMs = options.imageTimeoutMs ?? 180_000;
  const intervalMs = options.imagePollMs ?? 5_000;
  const started = Date.now();
  let lastText = -1;
  while (Date.now() - started <= timeoutMs) {
    const result = await evaluate(session, tabId, `(()=>{const root=[...document.querySelectorAll(${JSON.stringify(SELECTORS.body)})].find(el=>!el.matches(${JSON.stringify(SELECTORS.title)}));if(!root)return{missing:true,pending:0,count:0,text:0};const imgs=[...root.querySelectorAll('img:not(.ProseMirror-separator)')];return{missing:false,count:imgs.length,text:String(root.textContent||'').length,pending:imgs.filter(img=>/^(data:|blob:)/i.test(img.currentSrc||img.src||'')).length}})()`);
    const text = Number(result?.text ?? 0);
    const stable = text > 0 && text === lastText;
    lastText = text;
    if (!result?.missing && result.pending === 0 && result.count >= expected && stable) return result.count;
    await (options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(intervalMs);
  }
  throw new Error('图片未全部转存');
}

export async function fillWechatArticle(input, options = {}) {
  const session = await (options.sessionFactory || openAccountSession)(input.account, options.chromeOptions || {});
  let currentStep = 'opening';
  let homeTabId = null;
  let editorTabId = null;
  const step = async (name) => {
    currentStep = name;
    await options.onStep?.(name, STEP_LABELS[name]);
    if (name !== 'opening') await pause(options);
  };
  try {
    await step('opening');
    const home = await ensureHome(session, options);
    if (home.created) homeTabId = home.tabId; // 只关自己新开的首页，用户原本开着的后台页不动
    if (String(home.identity.id) !== String(input.account.remote_id)) throw new Error('账号身份不符');
    options.log?.(`公众号身份核验通过：${home.identity.name || home.identity.id}`);
    editorTabId = await openEditor(session, home.tabId, options);

    await step('title');
    await replaceText(session, editorTabId, SELECTORS.title, input.title, options);

    await step('author');
    await replaceText(session, editorTabId, SELECTORS.author, input.author, options);
    await pressEscape(session, editorTabId);

    await step('body');
    await cdpClick(session, editorTabId, SELECTORS.body, options);
    const focused = await evaluate(session, editorTabId, `(()=>{const el=document.activeElement;return !!el&&el.matches(${JSON.stringify(SELECTORS.body)})&&!el.matches(${JSON.stringify(SELECTORS.title)})})()`);
    if (!focused) throw new Error('正文编辑区焦点核验失败');
    await (options.writeClipboard || writeHtmlClipboard)(input.html);
    await paste(session, editorTabId);
    const imageCount = await waitForImages(session, editorTabId, options, expectedImageCount(input.html));
    options.log?.(`正文图片已转存：${imageCount} 张`);
    await removeTrailingEmptyParagraphs(session, editorTabId, options);

    await step('summary');
    await replaceText(session, editorTabId, SELECTORS.summary, input.summary, options);
    await verifySummaryCounter(session, editorTabId, input.summary, options);

    await step('cover');
    await uploadCover(session, editorTabId, input.coverPath, options);

    await step('original');
    await setOriginal(session, editorTabId, input.defaults, options);

    await step('reward');
    await setReward(session, editorTabId, input.defaults, options);

    await step('complete');
    return {
      state: 'filled', tabId: editorTabId, tokenRead: true,
      message: '已填好，请在 Chrome 检查后自行点保存为草稿；编辑器可能已自动保存过部分内容',
      clipboardNotice: '系统剪贴板已被文章内容覆盖',
    };
  } catch (error) {
    error.step = currentStep;
    throw error;
  } finally {
    // 编辑页无论成败都保留：失败时已粘贴的内容要留给人检查
    if (homeTabId != null && homeTabId !== editorTabId) await session.closeTab?.(homeTabId).catch(() => {});
    session.close?.();
  }
}

export function scanWechatArticleSource(source = fileURLToPath(import.meta.url)) {
  const code = typeof source === 'string' && existsSync(source) ? readFileSync(source, 'utf8') : String(source || '');
  const violations = [];
  for (const [index, line] of code.split(/\r?\n/).entries()) {
    if (line.includes('violations.push') && line.includes('test(line)')) continue;
    if (/\.click\s*\(|\b(?:page|context)\.mouse\b/.test(line)) violations.push({ line: index + 1, reason: '禁止使用页面点击或 Playwright 鼠标', source: line.trim() });
    if (/cdpClick(?:MatchingText)?\s*\(/.test(line) && (FORBIDDEN_CLICK_WORDS.some((word) => line.includes(word)) || FORBIDDEN_CLICK_SELECTORS.test(line))) violations.push({ line: index + 1, reason: '禁止点击最终或未授权设置', source: line.trim() });
    if (/cdpClick(?:MatchingText)?\s*\([^\n]*(?:coverCropConfirm|originalConfirm|rewardConfirm)/.test(line) && !/ARTICLE_CLICK_WHITELIST (?:cover-crop-confirm|original-confirm|reward-confirm)/.test(line)) violations.push({ line: index + 1, reason: '弹窗确认点击不在精确白名单', source: line.trim() });
    if (/ARTICLE_CLICK_WHITELIST/.test(line) && !/(cover-next|cover-crop-confirm|original-confirm|reward-confirm)/.test(line)) violations.push({ line: index + 1, reason: '未知点击白名单', source: line.trim() });
    if (/clickInDialog\s*\([^\n]*\[[^\]]*'(?:确定|完成|下一步)'/.test(line) && !/ARTICLE_CLICK_WHITELIST (?:cover-next|cover-crop-confirm|original-confirm|reward-confirm)/.test(line)) violations.push({ line: index + 1, reason: '弹窗确认点击不在精确白名单', source: line.trim() });
  }
  return violations;
}
