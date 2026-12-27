import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAccountSession } from './chrome.mjs';
import { identityUrl, readIdentity } from './identity.mjs';
import {
  cdpClick, clickPoint, evaluate, insertHumanText, paste, pause, selectAll, send,
  waitFor, writeHtmlClipboard,
} from './human-input.mjs';

// 2026-11-27 真实页面只读探查校准：writeTitle、writeBody、coverFile；其余仍待正式验收校准。
// 写文章页 zhuanlan.zhihu.com/write：标题是 textarea「请输入标题（最多 100 个字）」，正文是 Draft.js 编辑区；
// 「发布设置」（添加封面、专栏收录、定时发布）直接在编辑页底部；编辑页没有赞赏、付费开关，也没有话题输入框。
// 赞赏、付费开关由发布者在知乎页面自行开启，工作台只提醒、不自动操作。
// 图片：知乎不接收粘贴进来的 base64 内嵌图，统一换成「图片导入失败」占位（同一张 240px 图）。
// 做法（2026-11-27 实测 14/14 成功）：逐张选中失败占位 → 经编辑器图片入口上传对应原图 → 原位替换；
// 偶发「上传失败」时点该行文字即重新上传；图片已选中时再点会取消选中，所以先判断再点。
export const SELECTORS = Object.freeze({
  writeTitle: 'textarea[placeholder*="请输入标题"]',
  writeBody: '.public-DraftEditor-content[contenteditable="true"]',
  // 知乎给每张图自动加的「添加图片注释，不超过140字（可选）」占位，不是正文，核对时排除。
  captionPlaceholder: 'figcaption.is-placeholder',
  // 编辑器「图片」入口背后的上传框（accept 以 image/ 开头，可多选）；文档导入框 accept 以 .pdf 开头，封面框为 .jpeg。
  imageFile: 'input[type="file"][accept^="image/"]',
  coverEntry: 'label:has(input.UploadPicture-input)',
  // 封面上传框：发布设置「添加文章封面」里的隐藏 input，accept 为 .jpeg, .jpg, .png。
  coverFile: 'input.UploadPicture-input[type="file"]',
  coverCropConfirm: '[class*="crop"] button[class*="primary"]',
  topicInput: 'input[placeholder*="话题"]',
  topicOption: '[role="option"]',
  identity: 'a[href*="/people/"]',
});

export const ZHIHU_STEPS = Object.freeze({ opening: '打开写文章页', title: '标题', body: '正文粘贴', images: '图片上传', verify: '正文核对', cover: '封面', topics: '话题', complete: '已填好' });
// 知乎「图片导入失败」占位图的文件指纹（2026-11-27 实测 14 张粘贴图全部是它）。
export const ZHIHU_FAILED_IMAGE = '4f89913ab376925632be5823a038f938';
const REAL_IMAGE = '^https://(?:pic-private\\.zhihu\\.com|pic\\d\\.zhimg\\.com)/';
const FORBIDDEN = ['发布', '发布文章', '预览', '定时发布', '创作声明', '投稿', '专栏', '评论', '开通', '同意'];
const FORBIDDEN_SELECTORS = /(?:publish|submit|preview)/i;

export function compactVisibleText(value) { return String(value || '').replace(/\s+/g, ''); }
export function firstTextDifference(expected, actual) {
  const left = compactVisibleText(expected); const right = compactVisibleText(actual);
  let index = 0; while (index < left.length && index < right.length && left[index] === right[index]) index += 1;
  if (index === left.length && index === right.length) return null;
  return { index, expected: left.slice(Math.max(0, index - 20), index + 21), actual: right.slice(Math.max(0, index - 20), index + 21) };
}

async function replaceText(session, tabId, selector, value, options) {
  await cdpClick(session, tabId, selector, options); await selectAll(session, tabId); await insertHumanText(session, tabId, value, options);
  const actual = await evaluate(session, tabId, `(()=>{const e=document.querySelector(${JSON.stringify(selector)});return String(e?.value??e?.innerText??'')})()`);
  if (actual !== value) throw new Error('知乎标题与输入不一致');
}

const delay = (options, ms) => (options.sleep || ((value) => new Promise((resolve) => setTimeout(resolve, value))))(ms);

export function extractInlineImages(html) {
  return [...String(html || '').matchAll(/<img\b[^>]*\bsrc\s*=\s*["']data:image\/([a-z0-9.+-]+);base64,([^"']+)["']/gi)]
    .map((match) => ({ ext: match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase().replace(/[^a-z0-9]/g, ''), data: match[2] }));
}

function figureExpression(index) {
  return `(()=>{const f=document.querySelectorAll(${JSON.stringify(SELECTORS.writeBody + ' figure')})[${index}];if(!f)return{exists:false};const im=f.querySelector('img');const s=String(im?.currentSrc||im?.src||'');const r=im?im.getBoundingClientRect():null;const t=String(f.innerText||'');return{exists:true,ok:new RegExp(${JSON.stringify(REAL_IMAGE)}).test(s)&&!s.includes(${JSON.stringify(ZHIHU_FAILED_IMAGE)})&&im.naturalWidth>0,failed:s.includes(${JSON.stringify(ZHIHU_FAILED_IMAGE)}),pending:/^(data:|blob:)/.test(s)||/上传中/.test(t),error:/上传失败/.test(t),focused:/FocusPlugin--focused/.test(String(im?.className||'')),inView:!!r&&r.width>0&&r.top>=0&&r.bottom<=innerHeight,x:r?r.left+r.width/2:0,y:r?r.top+r.height/2:0}})()`;
}

async function settledFigures(session, tabId, expected, options) {
  const started = Date.now(); const timeout = options.pasteSettleMs ?? 60_000;
  let last = [];
  for (;;) {
    const states = await evaluate(session, tabId, `[...Array(document.querySelectorAll(${JSON.stringify(SELECTORS.writeBody + ' figure')}).length).keys()].map(i=>${figureExpression('i').replace('[${index}]', '[i]')})`);
    const list = Array.isArray(states) ? states : [];
    last = list;
    if (list.length === expected && list.every((item) => item.ok || item.failed || item.error)) return list;
    if (Date.now() - started > timeout) {
      if (options.tolerateImageErrors) {
        options.log?.(list.length !== expected ? `粘贴后图片数量 ${list.length} 与定稿 ${expected} 不一致，继续处理已有图片` : '粘贴后部分图片仍在处理中，继续处理');
        return last;
      }
      throw new Error(list.length !== expected ? `粘贴后图片数量 ${list.length} 与定稿 ${expected} 不一致` : '粘贴后图片仍在处理中');
    }
    await delay(options, options.imagePollMs ?? 3000);
  }
}

async function uploadFailedImages(session, tabId, html, options) {
  const images = extractInlineImages(html);
  if (!images.length) return 0;
  const states = await settledFigures(session, tabId, images.length, options);
  const directory = await mkdtemp(join(options.tempDir || tmpdir(), 'pubhub-zhihu-images-'));
  let uploaded = 0;
  try {
    for (let index = 0; index < images.length; index += 1) {
      if (states[index]?.ok) { uploaded += 1; continue; }
      if (!states[index]) {
        const reason = `第 ${index + 1} 张图片占位不存在`;
        options.log?.(`${reason}，已跳过并继续后续内容`);
        options.onImageFailed?.({ imageNo: index + 1, reason, removed: false });
        continue;
      }
      try {
        const file = join(directory, `img${String(index + 1).padStart(2, '0')}.${images[index].ext || 'png'}`);
        await writeFile(file, Buffer.from(images[index].data, 'base64'));
        // 滚到可见处，等滚动停稳后重新定位；已选中就不再点（再点会取消选中）。
        await evaluate(session, tabId, `document.querySelectorAll(${JSON.stringify(SELECTORS.writeBody + ' figure')})[${index}]?.querySelector('img')?.scrollIntoView({block:'center'})`);
        await delay(options, 1200);
        let state = await evaluate(session, tabId, figureExpression(index));
        if (!state?.exists || !state.inView) throw new Error(`第 ${index + 1} 张图片无法定位`);
        if (!state.focused) {
          await clickPoint(session, tabId, state, options); // ZHIHU_CLICK_WHITELIST image-select
          for (let tries = 0; tries < 10 && !state.focused; tries += 1) { await delay(options, 300); state = await evaluate(session, tabId, figureExpression(index)); }
        }
        if (!state.focused) throw new Error(`第 ${index + 1} 张图片选中失败`);
        const input = await evaluate(session, tabId, `document.querySelector(${JSON.stringify(SELECTORS.imageFile)})`, false);
        if (!input?.objectId) throw new Error('知乎图片上传入口不可用');
        await send(session, tabId, 'DOM.setFileInputFiles', { files: [file], objectId: input.objectId });
        const started = Date.now(); let retries = 0;
        for (;;) {
          await delay(options, options.imagePollMs ?? 3000);
          state = await evaluate(session, tabId, figureExpression(index));
          if (state?.ok) break;
          if (state?.error) {
            if (retries >= 2) throw new Error(`第 ${index + 1} 张图片上传失败（已重试 2 次）`);
            retries += 1;
            const label = await evaluate(session, tabId, `(()=>{const f=document.querySelectorAll(${JSON.stringify(SELECTORS.writeBody + ' figure')})[${index}];const e=[...(f?.querySelectorAll('div')||[])].find(d=>!d.children.length&&d.textContent.trim()==='上传失败');if(!e)return null;const r=e.getBoundingClientRect();return{x:r.left+r.width/2,y:r.top+r.height/2}})()`);
            if (!label) throw new Error(`第 ${index + 1} 张图片上传失败，找不到重新上传入口`);
            await clickPoint(session, tabId, label, options); // ZHIHU_CLICK_WHITELIST image-retry
            options.log?.(`第 ${index + 1} 张图片上传失败，已点击重新上传（第 ${retries} 次）`);
          }
          if (Date.now() - started > (options.imageTimeoutMs ?? 60_000)) throw new Error(`第 ${index + 1} 张图片上传超时`);
        }
        uploaded += 1;
        options.log?.(`第 ${index + 1} 张图片已上传`);
        await delay(options, 500 + Math.floor((options.random || Math.random)() * 1500));
      } catch (error) {
        options.log?.(`${error.message}，已跳过并继续后续内容`);
        options.onImageFailed?.({ imageNo: index + 1, reason: error.message, removed: false });
      }
    }
    return uploaded;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// 只观察本次粘贴后新增的提示，短暂 toast 可能在下一轮轮询前消失。
export const imageSizeError = /(?:图片|图像|文件|尺寸|分辨率|像素|宽度|高度).{0,24}(?:过大|太大|过高|超出限制|超过限制|超限|(?:不能超过|不得超过|超过了?|小于|上限为?|最大支持)\s*\d+\s*(?:[kmg]b?|像素|px|×|x|\*))|(?:file|image|payload) too large/i;
function watchImage(ed, inst, pattern) {
  ed.pubhubWatch?.observer.disconnect();
  const before = inst._latestEditorState;
  const watch = { before, inst, oversized:false };
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.type === 'characterData' ? [record.target] : record.addedNodes) {
        const el = node.nodeType === 1 ? node : node.parentElement;
        if (!el || !el.closest('figure,[role="alert"],[role="status"],[class*="toast" i],[class*="notification" i],[class*="message" i]')) continue;
        const text = node.textContent || '';
        if (text.length < 200 && pattern.test(text)) watch.oversized = true;
      }
    }
  });
  watch.observer = observer;
  ed.pubhubWatch = watch;
  observer.observe(document.body,{subtree:true,childList:true,characterData:true});
  setTimeout(() => { observer.disconnect(); if (ed.pubhubWatch === watch) delete ed.pubhubWatch; }, 125000);
}

// 只撤回本次粘贴新增的末尾空图片块。已有块被修改时保留草稿并停止。
function discardOversized(ed) {
  const watch = ed?.pubhubWatch;
  if (!watch) return false;
  watch.observer.disconnect();
  delete ed.pubhubWatch;
  const {before, inst} = watch;
  const old = before.getCurrentContent().getBlocksAsArray();
  const current = inst._latestEditorState.getCurrentContent().getBlocksAsArray();
  // Draft.js 可能把末尾空段落直接替换成图片块。
  const last = old.at(-1);
  const prefix = last?.getType() === 'unstyled' && !last.getText() ? old.slice(0,-1) : old;
  if (!prefix.every((block,i) => block === current[i] || block.equals?.(current[i]))) return false;
  const extra = current.slice(prefix.length);
  if (extra.filter(b => b.getType() === 'atomic').length > 1 ||
      extra.some(b => b.getText().trim() || !['atomic','unstyled'].includes(b.getType()))) return false;
  if (extra.length && inst._latestEditorState !== before) inst.update(before);
  return true;
}

export async function insertMarkdownSegments(session, tabId, segments, options = {}) {
  let imageIndex = options.initialImages ?? 0;
  let originalImageNo = options.initialImages ?? 0;
  let skipped = 0;
  const failedFigures = new Set();
  for (const [original,segment] of segments.entries()) {
    const index = original - skipped;
    await options.beforeSegment?.(index);
    if (segment.type !== 'text' && segment.type !== 'image') throw new Error('未知 Markdown 片段');
    const expression = `(async()=>{const ed=document.querySelector(${JSON.stringify(SELECTORS.writeBody)});if(!ed)return 'no-editor';let fiber;for(const k in ed){if(k.startsWith('__reactFiber$')||k.startsWith('__reactInternalInstance$')){fiber=ed[k];break}}let inst;for(let i=0;fiber&&i<40;i++,fiber=fiber.return){if(fiber.stateNode?._latestEditorState){inst=fiber.stateNode;break}}if(!inst)return 'no-state';try{const st=inst._latestEditorState;inst.update(st.constructor.moveFocusToEnd(st));ed.focus();await new Promise(r=>setTimeout(r,100));if(${segment.type === 'text'}){if(inst._latestEditorState.getCurrentContent().getLastBlock().getLength()>0){ed.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));await new Promise(r=>setTimeout(r,250));}}const dt=new DataTransfer();const data=${JSON.stringify(segment)};if(data.type==='text'){dt.setData('text/html',data.html+'<p><br></p>')}else{const bytes=Uint8Array.from(atob(data.data),c=>c.charCodeAt(0));dt.items.add(new File([bytes],'image',{type:data.mime}))}if(data.type==='image')(${watchImage})(ed,inst,${imageSizeError});ed.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));return 'sent'}catch(e){return 'error:'+e.message}})()`;
    options.onDispatch?.(session.getTargetId?.(tabId), (options.initialOffset ?? 0) + index + 1);
    const sent = await evaluate(session, tabId, expression);
    if (sent === 'no-editor' || sent === 'no-state') {
      // 编辑器在粘贴前就已退出，最后写入点仍在上一片段。
      options.onDispatch?.(session.getTargetId?.(tabId), (options.initialOffset ?? 0) + index);
    }
    if (sent !== 'sent') throw new Error(`Markdown 粘贴失败：${sent || '编辑器不可用'}`);
    if (segment.type === 'text') { await delay(options, options.markdownTextDelayMs ?? 500); continue; }
    originalImageNo += 1;
    imageIndex += 1;
    const states = () => evaluate(session, tabId, `[...Array(document.querySelectorAll(${JSON.stringify(SELECTORS.writeBody + ' figure')}).length).keys()].map(i=>${figureExpression('i').replace('[${index}]', '[i]')})`);
    const editor = `document.querySelector(${JSON.stringify(SELECTORS.writeBody)})`;
    const isPriorOk = (list, upto) => list.slice(0, upto).every((item, i) => failedFigures.has(i) || item.ok);
    const maxQuickRetries = options.imageQuickRetries ?? 1;
    const figureAppearMs = options.figureAppearMs ?? 15_000;
    const pasteStarted = (options.now || Date.now)();
    let quickRetries = 0;
    let status = 'ok';
    try {
      status = await waitFor(async () => {
        const result = await evaluate(session, tabId, `(()=>{
          const ed=${editor};
          const list=[...Array(ed.querySelectorAll('figure').length).keys()].map(i=>${figureExpression('i')});
          return {list, oversized:ed.pubhubWatch?.oversized};
        })()`);
        const list = result?.list ?? result;
        if (result?.oversized && Array.isArray(list) && [imageIndex - 1,imageIndex].includes(list.length)
            && isPriorOk(list, imageIndex - 1) && !list[imageIndex - 1]?.ok) return 'oversized';
        if (!Array.isArray(list)) return false;
        const state = list[imageIndex - 1];
        if (!state) {
          // 粘贴图片后若长时间未生成新的 figure 占位，说明被编辑器直接拒收/忽略，不必干等整段上传超时。
          if ((options.now || Date.now)() - pasteStarted >= figureAppearMs) return 'failed';
          return false;
        }
        if (state?.ok) return list.length === imageIndex && isPriorOk(list, imageIndex) ? 'ok' : false;
        if (state?.error) {
          if (quickRetries < maxQuickRetries) {
            quickRetries += 1;
            const point = await evaluate(session, tabId, `(()=>{const f=document.querySelectorAll(${JSON.stringify(SELECTORS.writeBody + ' figure')})[${imageIndex - 1}];const e=[...(f?.querySelectorAll('div')||[])].find(d=>!d.children.length&&d.textContent.trim()==='上传失败');if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null})()`);
            if (point) {
              await clickPoint(session, tabId, point, options); // ZHIHU_CLICK_WHITELIST image-retry
              options.log?.(`第 ${originalImageNo} 张图片上传失败，已尝试快速重传（第 ${quickRetries} 次）`);
              return false;
            }
          }
          return 'failed';
        }
        if (state?.failed) return 'failed';
        return false;
      }, options, `第 ${originalImageNo} 张图片上传超时`, options.imageTimeoutMs ?? 60_000, options.imagePollMs ?? 3000);
    } catch (error) {
      if (error.message === `第 ${originalImageNo} 张图片上传超时`) status = 'timeout';
      else throw error;
    }

    if (status !== 'ok') {
      const reason = status === 'oversized' ? '大小或尺寸超限' : status === 'timeout' ? '上传超时' : '上传失败';
      const offset = (options.initialOffset ?? 0) + index;
      let removed = false;
      try {
        if (await evaluate(session, tabId, `(${discardOversized})(${editor})`) === true) {
          await waitFor(async () => {
            const list = await states();
            return Array.isArray(list) && list.length === imageIndex - 1 && isPriorOk(list, imageIndex - 1);
          }, options, '失败图片占位清理超时', 3000, 300);
          removed = true;
        }
      } catch {
        removed = false;
      }
      if (!removed) {
        // 如果知乎根本没把 figure 插进编辑器，同样按已移除处理，避免后续 figure 索引错位。
        const current = await states().catch(() => null);
        if (Array.isArray(current) && current.length === imageIndex - 1) removed = true;
      }
      if (removed) {
        options.log?.(`第 ${originalImageNo} 张图片${reason}，已跳过并继续填写后续内容`);
        options.onSkipImage?.(offset, { imageNo: originalImageNo, reason, oversized: status === 'oversized', removed: true });
        options.onDispatch?.(session.getTargetId?.(tabId), offset);
        skipped++;
        imageIndex--;
      } else {
        failedFigures.add(imageIndex - 1);
        options.log?.(`第 ${originalImageNo} 张图片${reason}，已保留失败占位并继续填写后续内容`);
        options.onImageFailed?.({ imageNo: originalImageNo, reason, oversized: status === 'oversized', removed: false });
      }
      continue;
    }
    options.log?.(`第 ${originalImageNo} 张图片已上传`);
  }
  if (imageIndex) {
    const final = await evaluate(session, tabId, `[...Array(document.querySelectorAll(${JSON.stringify(SELECTORS.writeBody + ' figure')}).length).keys()].map(i=>${figureExpression('i').replace('[${index}]', '[i]')})`);
    if (!Array.isArray(final) || final.length !== imageIndex || !final.every((item, i) => failedFigures.has(i) || item.ok)) {
      options.log?.('最终图片状态存在异常，已保留草稿并继续完成后续步骤，请在知乎编辑页检查图片');
    }
  }
  return imageIndex - failedFigures.size;
}

async function setTopics(session, tabId, topics, options) {
  if (!topics.length) return;
  const available = await evaluate(session, tabId, `!!document.querySelector(${JSON.stringify(SELECTORS.topicInput)})`);
  if (!available) { options.log?.('话题入口只在发布面板中，请自行选择'); return; }
  for (const raw of topics) {
    const topic = String(raw).replace(/^#/, '').trim();
    await replaceText(session, tabId, SELECTORS.topicInput, topic, options);
    const point = await waitFor(() => evaluate(session, tabId, `(()=>{const e=[...document.querySelectorAll(${JSON.stringify(SELECTORS.topicOption)})].find(x=>String(x.innerText||'').replace(/^#/,'').trim()===${JSON.stringify(topic)});if(!e)return null;e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null})()`), options, `知乎未找到精确话题「${topic}」，请人工检查`);
    await clickPoint(session, tabId, point, options); // ZHIHU_CLICK_WHITELIST topic-option
  }
}

export function resumeOffset(segments, parts) {
  const chunks = [''];
  for (const [i, segment] of segments.entries()) {
    if (segment.type === 'image') chunks.push('');
    else chunks[chunks.length - 1] += compactVisibleText(segment.text);
    if (chunks.length === parts.length && chunks.every((s,j) => s === compactVisibleText(parts[j]))) {
      if (chunks.length > 1 || chunks[0]) return i + 1;
    }
  }
  throw new Error('草稿正文或图片位置与原稿不符，已停止续填');
}

export async function inspectDraft(session, input, { allowFailed = false } = {}) {
  const matches = [];
  for (const tab of await session.tabs()) {
    if (!URL.canParse(tab.url)) continue;
    const url = new URL(tab.url);
    if (url.origin !== 'https://zhuanlan.zhihu.com' || !/^\/(write|p\/\d+\/edit)\/?$/.test(url.pathname)) continue;
    if (await evaluate(session,tab.id,`document.querySelector(${JSON.stringify(SELECTORS.writeTitle)})?.value===${JSON.stringify(input.title)} && !!document.querySelector(${JSON.stringify(SELECTORS.writeBody)})?.textContent.trim()`)) matches.push(tab.id);
  }
  if (matches.length !== 1) throw new Error('请在知乎专用浏览器中只打开一份同标题原草稿');
  const tabId = matches[0];
  const snapshot = await evaluate(session,tabId,`(()=>{
    const e=document.querySelector(${JSON.stringify(SELECTORS.writeBody)})?.cloneNode(true);
    if(!e)return null;
    const states=Array.from(e.querySelectorAll('figure'),(_,i)=>${figureExpression('i')});
    e.querySelectorAll(${JSON.stringify(SELECTORS.captionPlaceholder)}).forEach(x=>x.remove());
    e.querySelectorAll('figure').forEach(f=>f.replaceWith((f.querySelector('figcaption')?.textContent||'')+'\\u0000'));
    return {states,parts:e.textContent.split('\\u0000')};
  })()`);
  if (!snapshot || (!allowFailed && snapshot.states.some(x=>!x.ok || x.error || x.pending))) throw new Error('请先在原草稿中完成图片上传，再继续填写');
  return { tabId, offset:resumeOffset(input.resumeSegments,snapshot.parts), imageIndex:snapshot.states.length };
}

export async function fillZhihuArticle(input, options = {}) {
  const failedImages = [];
  const recordFailed = (info) => {
    if (!info) return;
    failedImages.push(info);
    options.onImageFailed?.(info);
  };
  if (!input.checkpoints) {
    return fillOnce({ ...input, failedImages }, { ...options, onImageFailed: recordFailed });
  }
  input = { ...input, skippedImages: 0, failedImages };
  let checkpoint;
  const run = options.runAttempt || fillOnce;
  for (let attempt = 0; ; attempt++) {
    try {
      if (attempt) input = { ...input, resumeSegments: input.checkpoints, checkpoint };
      return await run(input, {
        ...options,
        onSkipImage(offset, info) {
          input.markdownSegments = input.markdownSegments.toSpliced(offset, 1);
          input.checkpoints = input.checkpoints.toSpliced(offset, 1);
          if (input.resumeSegments) input.resumeSegments = input.checkpoints;
          input.imageCount--;
          input.skippedImages++;
          recordFailed(info || { imageNo: input.skippedImages, reason: '上传失败', removed: true });
        },
        onImageFailed: recordFailed,
        onDispatch(target, offset) { checkpoint = { target, offset }; },
      });
    } catch (error) {
      // 只重新连接并读取草稿。已发出的粘贴必须在原页完整可见，绝不重发。
      const recoverable = /^(本地 Chrome CDP (已断开|连接已关闭)|Runtime\.evaluate 超时|第 \d+ 张图片等待处理超时|最终图片核对未通过|请先在原草稿中完成图片上传，再继续填写|Markdown 粘贴失败：no-(editor|state))$/.test(error.message);
      if (attempt && (!error.step || error.step === 'opening')) {
        error.step = 'images';
        if (/fetch failed|ECONNREFUSED/.test(error.message)) error.message = '无法重新连接原浏览器，请保留草稿后手动继续填写';
      }
      if (!checkpoint?.target || attempt >= 2 || !recoverable || !['images','verify'].includes(error.step)) throw error;
      const message = `正在核对原草稿，准备自动续填（${attempt + 1}/2），请保留编辑页`;
      options.log?.(message);
      await options.onRecovery?.(message);
      await delay(options, attempt ? 15000 : 5000);
    }
  }
}

export function verifyCheckpoint(session, draft, checkpoint) {
  if (checkpoint && (session.getTargetId?.(draft.tabId) !== checkpoint.target || draft.offset !== checkpoint.offset))
    throw new Error('原标签页或已写入的图文片段无法确认，已停止自动续填');
}

async function fillOnce(input, options) {
  const session = await (options.sessionFactory || openAccountSession)(input.account, input.resumeSegments ? { ...options.chromeOptions, reuseOnly:true } : options.chromeOptions || {});
  let currentStep = 'opening';
  let creatorTab = null;
  let tabId = null;
  const step = async (name) => { currentStep = name; await options.onStep?.(name, ZHIHU_STEPS[name]); if (name !== 'opening') await pause(options); };
  try {
    await step('opening');
    // 写文章页没有自己的身份链接（2026-11-27 实测），先在创作中心按体检同一口径核对身份，再新开写文章页。
    creatorTab = await session.open(identityUrl('zhihu'), true);
    const login = await evaluate(session, creatorTab, `/signin|login/.test(location.href)`);
    if (login === true) throw new Error('知乎登录已失效，请重新登录');
    const identity = await (options.readIdentity || readIdentity)(session, 'zhihu', creatorTab, { sleep: options.sleep });
    if (!identity?.id || String(identity.id) !== String(input.account.remote_id)) throw new Error('账号身份不符');
    options.log?.(`知乎身份核验通过：${identity.name || identity.id}`);
    let uploaded;
    if (input.resumeSegments) {
      await step('images');
      const draft = await inspectDraft(session, input);
      if (input.checkpoint) await options.onRecovery?.(null);
      verifyCheckpoint(session, draft, input.checkpoint);
      tabId = draft.tabId;
      await send(session, tabId, 'Page.bringToFront');
      uploaded = await insertMarkdownSegments(session, tabId, input.markdownSegments.slice(draft.offset), {
        ...options, initialImages: draft.imageIndex, initialOffset: draft.offset,
        async beforeSegment(index) {
          const current = await inspectDraft(session, input, { allowFailed: (input.failedImages?.length || 0) > 0 });
          if (current.tabId !== tabId || current.offset !== draft.offset + index)
            throw new Error('续填期间草稿发生变化，已停止');
        },
      });
      const check = await inspectDraft(session, input, { allowFailed: (input.failedImages?.length || 0) > 0 });
      if (check.tabId !== tabId || check.offset !== input.markdownSegments.length) throw new Error('续填后图文核对失败');
    } else {
      tabId = await session.open('https://zhuanlan.zhihu.com/write', true);
      await send(session, tabId, 'Page.bringToFront');
      await waitFor(() => evaluate(session, tabId, `!!document.querySelector(${JSON.stringify(SELECTORS.writeTitle)})&&!!document.querySelector(${JSON.stringify(SELECTORS.writeBody)})`), options, '知乎写文章页未就绪');

      await step('title'); await replaceText(session, tabId, SELECTORS.writeTitle, input.title, options);
      await step('body'); await cdpClick(session, tabId, SELECTORS.writeBody, options);
      const focused = await evaluate(session, tabId, `(()=>{const b=document.querySelector(${JSON.stringify(SELECTORS.writeBody)});return !!b&&b.contains(document.activeElement)&&!document.activeElement.matches(${JSON.stringify(SELECTORS.writeTitle)})})()`);
      if (!focused) throw new Error('正文编辑区焦点核验失败');
      if (input.markdownSegments) {
        await step('images');
        uploaded = await insertMarkdownSegments(session, tabId, input.markdownSegments, options);
      } else {
        await (options.writeClipboard || writeHtmlClipboard)(input.html); await paste(session, tabId);
        await step('images');
        uploaded = await uploadFailedImages(session, tabId, input.html, options);
      }
      const failedCount = input.failedImages?.length || 0;
      if (uploaded && !failedCount) options.log?.(`正文 ${uploaded} 张图片已全部上传为知乎图片`);
      else if (failedCount) options.log?.(`正文图片处理完成：成功 ${uploaded} 张，失败/跳过 ${failedCount} 张（第 ${input.failedImages.map((x) => x.imageNo).join('、')} 张）`);
    }
    await step('verify');
    const editorText = await evaluate(session, tabId, `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.writeBody)})?.cloneNode(true);if(!e)return '';e.querySelectorAll(${JSON.stringify(SELECTORS.captionPlaceholder)}).forEach(x=>x.remove());e.querySelectorAll('figure').forEach(f=>f.replaceWith(f.querySelector('figcaption')?.textContent||''));return String(e.innerText||'')})()`);
    const difference = firstTextDifference(input.visibleText, editorText);
    if (difference) { options.log?.(`正文首个差异 ${JSON.stringify(difference)}`); throw new Error('知乎正文与公众号定稿不一致，请人工检查'); }
    await step('cover');
    if (input.coverPath && (!input.resumeSegments || await evaluate(session, tabId,
      `document.querySelector(${JSON.stringify(SELECTORS.coverFile)})?.parentNode.parentNode.innerText.includes('添加文章封面')`))) {
      // 封面入口的隐藏上传框常驻页面：等同人在「添加文章封面」里选文件，直接给它设定文件。
      try {
        const coverObjectId = await evaluate(session, tabId, `document.querySelector(${JSON.stringify(SELECTORS.coverFile)})`, false).then((x) => x?.objectId);
        if (!coverObjectId) throw new Error('封面上传入口不可用');
        await send(session, tabId, 'DOM.setFileInputFiles', { files: [input.coverPath], objectId: coverObjectId });
        const crop = await evaluate(session, tabId, `(()=>{const e=document.querySelector(${JSON.stringify(SELECTORS.coverCropConfirm)});if(!e)return null;const r=e.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null})()`);
        if (crop) await clickPoint(session, tabId, crop, options); // ZHIHU_CLICK_WHITELIST cover-crop-confirm
      } catch (error) {
        options.log?.(`封面上传失败（${error.message}），已跳过，请在知乎编辑页自行添加封面`);
      }
    } else options.log?.('没有封面，已跳过');
    await step('topics'); await setTopics(session, tabId, input.topics || [], options);
    await step('complete');
    const failedList = input.failedImages || [];
    const failedSummary = failedList.length
      ? failedList.every((x) => x.oversized)
        ? `已跳过 ${failedList.length} 张超限图片（第 ${failedList.map((x) => x.imageNo).join('、')} 张）；`
        : `有 ${failedList.length} 张图片上传失败已跳过（原稿第 ${failedList.map((x) => x.imageNo).join('、')} 张，请在知乎编辑页自行补传）；`
      : input.skippedImages ? `已跳过 ${input.skippedImages} 张超限图片；` : '';
    return { state: 'filled', tabId, failedImages: failedList, message: `${failedSummary}已填好，请在 Chrome 检查后自行点发布；发布时请自己打开赞赏和付费；知乎会自动保存草稿${input.markdownSegments ? '' : '；系统剪贴板已被文章内容覆盖'}` };
  } catch (error) { error.step = currentStep; throw error; }
  finally {
    if (creatorTab != null) await session.closeTab?.(creatorTab).catch(() => {});
    // 写文章页无论成败都保留：失败时已填内容和知乎自动保存的草稿要留给人检查
    session.close?.();
  }
}

export function scanZhihuArticleSource(source = fileURLToPath(import.meta.url)) {
  const code = typeof source === 'string' && existsSync(source) ? readFileSync(source, 'utf8') : String(source || '');
  const violations = [];
  for (const [index, line] of code.split(/\r?\n/).entries()) {
    if (line.includes('violations.push')) continue;
    if (/\.click\s*\(|\b(?:page|context)\.mouse\b/.test(line)) violations.push({ line: index + 1, reason: '禁止页面点击或 Playwright 鼠标' });
    if (/from ['"].*server\/ai\//.test(line) || /from ['"].*\/ai\//.test(line)) violations.push({ line: index + 1, reason: '禁止引用 AI 模块' });
    if (/(?:cdpClick|clickPoint)\s*\(/.test(line) && (FORBIDDEN.some((word) => line.includes(word)) || FORBIDDEN_SELECTORS.test(line)) && !/ZHIHU_CLICK_WHITELIST/.test(line)) violations.push({ line: index + 1, reason: '禁止点击最终或未授权设置' });
    if (/ZHIHU_CLICK_WHITELIST/.test(line) && !/(cover-crop-confirm|topic-option|image-select|image-retry)/.test(line)) violations.push({ line: index + 1, reason: '未知点击白名单' });
  }
  return violations;
}
