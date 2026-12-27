import { articleSourceDir, findArticle } from './articles.mjs';
import { prepareArticleMarkdown } from './zhihu-markdown.mjs';
import { openAccountSession } from './browser/chrome.mjs';
import { readIdentity, assertBoundIdentity, LOGIN_URLS } from './browser/identity.mjs';
import { acquireAccountLock, releaseAccountLock } from './browser/account-lock.mjs';
import { cdpClick, evaluate, send, waitFor, selectAll } from './browser/human-input.mjs';

const accountId = 'ai-csdn-main';
const editor = 'pre.editor__inner[contenteditable=true]';
const titleInput = 'input.article-bar__title--input';

const editorUrl = 'https://editor.csdn.net/md/';
const isEditor = url => /^https:\/\/editor\.csdn\.net\/md(?:[/?#]|$)/.test(url);
const draftSnapshot = `(()=> {
  const body = document.querySelector('${editor}');
  if (!body) return null;
  return {url:location.href, title:document.querySelector('${titleInput}')?.value ?? document.querySelector('.article-bar__title-display')?.innerText ?? '',
    body:body.innerText ?? '', hasMedia:!!body.querySelector('img,video,iframe')};
})()`;

export function draftId(url) {
  try { const u = new URL(url); if (u.origin !== 'https://editor.csdn.net') return null;
    return u.searchParams.get('articleId')?.match(/^\d+$/)?.[0] || u.pathname.match(/^\/md\/(\d+)\/?$/)?.[1] || null;
  } catch { return null; }
}
export function imageLinks(value) {
  return [...value.matchAll(/!\[[^\]]*\]\((https:\/\/[^\s)]+)\)/g)].filter(m => { try { return /(^|\.)csdnimg\.cn$/i.test(new URL(m[1]).hostname); } catch { return false; } }).map(m => ({markdown:m[0],url:m[1]}));
}
export function verifyDraft(snapshot, expected, title, id, images) {
  const normalize = value => value.replace(/\r\n/g,'\n').replace(/\s+/g,' ').trim();
  const normUrl = url => { try { const u = new URL(url); return u.origin + u.pathname; } catch { return ''; } };
  return draftId(snapshot.url) === id && snapshot.title.trim() === title && normalize(snapshot.body) === normalize(expected)
    && snapshot.images.length === images.length
    && images.every((image, i) => snapshot.images[i].loaded && normUrl(snapshot.images[i].url) === normUrl(image.csdn_url));
}
export function classifyCsdnDraft({url, title, body, hasMedia}, {expectedTitle, recordedDraftId} = {}) {
  const id = draftId(url);
  const cleanTitle = String(title ?? '').replace(/[\u200b\ufeff]/g, '').trim();
  const cleanBody = String(body ?? '').replace(/[\u200b\ufeff]/g, '').trim();
  if ((id && recordedDraftId && id === String(recordedDraftId)) || (expectedTitle && cleanTitle === String(expectedTitle).trim())) return 'same_article';
  if (!cleanBody && !hasMedia && (!cleanTitle || cleanTitle === '【无标题】')) return 'blank';
  if (!id && !hasMedia && cleanBody.includes('欢迎使用Markdown编辑器')) return 'default_template';
  return 'existing_other';
}

async function backspace(session, tab) {
  await send(session, tab, 'Input.dispatchKeyEvent', {type:'keyDown', key:'Backspace', code:'Backspace', windowsVirtualKeyCode:8});
  await send(session, tab, 'Input.dispatchKeyEvent', {type:'keyUp', key:'Backspace', code:'Backspace', windowsVirtualKeyCode:8});
}

export async function selectCsdnDraft(session, options = {}) {
  for (const page of (await session.tabs()).filter(page => isEditor(page.url) && !draftId(page.url))) {
    const snapshot = await session.evaluate(page.id, draftSnapshot).catch(() => null);
    if (snapshot && classifyCsdnDraft(snapshot, options) === 'blank') { await session.focus(page.id); return page.id; }
  }
  const tab = await session.open(editorUrl + '?not_checkout=1', true);
  await waitFor(() => session.evaluate(tab, `!!document.querySelector('${editor}')`), options, '未找到 CSDN Markdown 编辑器');
  const readDraft = async () => {
    const snapshot = await session.evaluate(tab, draftSnapshot);
    if (!snapshot) throw new Error('未找到 CSDN Markdown 编辑器');
    return snapshot;
  };
  let snapshot = await readDraft();
  let kind = classifyCsdnDraft(snapshot, options);
  if (kind === 'default_template') {
    await cdpClick(session, tab, editor);
    await selectAll(session, tab);
    await backspace(session, tab);
    snapshot = await readDraft();
    kind = classifyCsdnDraft(snapshot, options);
  }
  if (kind === 'blank' && !draftId(snapshot.url)) return tab;
  if (kind === 'same_article') throw new Error('检测到同篇已有草稿，已保护草稿，未覆盖');
  throw new Error('未能取得空白 Markdown 文章，已保留现有草稿');
}

async function fillEditor(session, account, article, prepared, onStep, recordedDraftId) {
  const home = await session.open(LOGIN_URLS.csdn);
  let identity;
  try {
    identity = await readIdentity(session, 'csdn', home);
    if (identity) assertBoundIdentity(account, identity);
  } finally { await session.closeTab(home); }
  const tab = await selectCsdnDraft(session, {expectedTitle:article.title, recordedDraftId});
  if (!identity) assertBoundIdentity(account, await readIdentity(session, 'csdn', tab));
  const read = expr => evaluate(session, tab, expr);
  const body = () => read(`document.querySelector('${editor}')?.innerText`);
  await waitFor(async () => typeof await body() === 'string', {}, '未找到 CSDN Markdown 编辑器');
  const insert = async text => {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i) {
        await send(session, tab, 'Input.dispatchKeyEvent', {type:'keyDown', key:'Enter', code:'Enter', windowsVirtualKeyCode:13});
        await send(session, tab, 'Input.dispatchKeyEvent', {type:'keyUp', key:'Enter', code:'Enter', windowsVirtualKeyCode:13});
      }
      if (lines[i]) await send(session, tab, 'Input.insertText', {text:lines[i]});
    }
  };
  await cdpClick(session, tab, editor);
  let cursor = prepared.start;
  let expected = '';
  const uploaded = [];
  for (const [i, image] of prepared.images.entries()) {
    const text = prepared.markdown.slice(cursor, image.index);
    await insert(text + '\n\n');
    expected += text + '\n\n';
    onStep('image_' + (i + 1));
    const before = imageLinks(await body());
    const chooser = '.modal .uploadPicture input[type=file]:not(.cfw-file-input)';
    await cdpClick(session, tab, 'button[data-title^="图片"]');
    const input = await waitFor(async () => {
      const el = await evaluate(session, tab, `document.querySelector('${chooser}')`, false);
      return el?.subtype === 'node' && el.objectId;
    }, {}, '第 ' + (i + 1) + ' 张图片未找到上传入口', 8000);
    await send(session, tab, 'DOM.setFileInputFiles', {objectId:input, files:[image.path]});
    const added = await waitFor(async () => {
      const links = imageLinks(await body());
      return links.length === before.length + 1 && links.at(-1);
    }, {}, '第 ' + (i + 1) + ' 张图片未确认上传，请核对当前草稿');
    uploaded.push({index:i+1, local_file:image.path, csdn_url:added.url, markdown:added.markdown});
    expected += added.markdown + '\n\n';
    await waitFor(async () => !await read(`!!document.querySelector('.modal .uploadPicture')`), {}, '图片上传面板未关闭', 15000);
    await read(`(()=>{const e=document.querySelector('${editor}');e.focus();const r=document.createRange();r.selectNodeContents(e);r.collapse(false);const s=getSelection();s.removeAllRanges();s.addRange(r)})()`);
    await insert('\n\n');
    cursor = image.index + image.length;
  }
  const tail = prepared.markdown.slice(cursor);
  await insert(tail);
  const normalize = value => value.replace(/\r\n/g,'\n').replace(/\s+/g,' ').trim();
  if (normalize(await body()) !== normalize(expected + tail)) throw new Error('正文回读与终审稿不一致，请核对当前草稿');
  const titleField = await waitFor(async () => read(`(()=>{const input=document.querySelector('${titleInput}'); if(input?.getClientRects().length)return '${titleInput}'; document.querySelector('.article-bar__title-display')?.click(); return null})()`), {}, '未找到标题输入框');
  await cdpClick(session, tab, titleField);
  await selectAll(session, tab);
  await backspace(session, tab);
  await insert(article.title);
  if (await read(`document.querySelector('${titleInput}').value`) !== article.title) throw new Error('标题写入失败');
  await cdpClick(session, tab, editor);
  onStep('title');
  onStep('saving_draft');
  const saved = await read(`(() => {
    const button = [...document.querySelectorAll('button,[role="button"]')].find(el =>
      el.getClientRects().length && !el.disabled && ['保存草稿','存草稿','保存为草稿'].includes((el.innerText.trim() || el.getAttribute('data-title')?.trim())));
    if (!button) return false;
    button.click();
    return true;
  })()`);
  if (!saved) throw new Error('已填入正文，请在当前页手动保存草稿；尚未验证重开结果');
  onStep('reopening_draft');
  const id = await waitFor(async () => draftId(await read('location.href')), {}, '已点击保存草稿，未取得草稿 ID', 30000);
  const draftUrl = `${editorUrl}?articleId=${id}`;
  const result = {draft_article_id:id,draft_url:draftUrl,title:article.title,image_count:uploaded.length,images:uploaded};
  onStep('draft_saved', result);
  const reopened = await session.open(draftUrl, true);
  onStep('verifying_images');
  await waitFor(async () => {
    const snapshot = await session.evaluate(reopened, `(() => {
      const preview = document.querySelector('.layout__panel--preview .preview__inner-1');
      const images = [...(preview?.querySelectorAll('img') || [])];
      for (const img of images) img.loading = 'eager';
      return {url:location.href,title:document.querySelector('${titleInput}')?.value ?? document.querySelector('.article-bar__title-display')?.innerText ?? '', body:document.querySelector('${editor}')?.innerText || '',
        images:images.map(img => ({url:img.currentSrc || img.src, loaded:img.complete && img.naturalWidth > 0})) };
    })()`);
    return verifyDraft(snapshot, expected + tail, article.title, id, uploaded);
  }, {}, '草稿已重新打开，标题、正文或预览图片未通过核对');
  return result;

}

export async function startCsdnArticleFill(db, id, fields, options = {}) {
  const account = db.prepare("SELECT * FROM accounts WHERE id=? AND platform='csdn' AND business_id='ai_media' AND driver='browser'").get(accountId);
  if (!account?.remote_id) throw new Error('请先绑定 CSDN 主号');
  const article = findArticle(id, {sourceDir:articleSourceDir(db, options)});
  if (!article.fillable || fields.reviewed !== true) throw new Error('请选择已审核的发布候选稿');
  const prepared = prepareArticleMarkdown(article, article.sourceRoot);
  const previous = db.prepare("SELECT fields_json FROM article_fill_tasks WHERE article_id=? AND account_id=? AND platform='csdn' ORDER BY id DESC").all(id, accountId);
  const recordedDraftId = previous.map(row => { try { return JSON.parse(row.fields_json || '{}').draft_article_id; } catch { return null; } }).find(Boolean);
  acquireAccountLock(db, accountId);
  let session, taskId, modified = false;
  try {
    taskId = db.prepare("INSERT INTO article_fill_tasks(article_id,account_id,title,state,step,fields_json,platform) VALUES(?,?,?,'uploading','opening','{}','csdn')").run(id, accountId, article.title).lastInsertRowid;
    session = await (options.sessionFactory || openAccountSession)(account);
    const result = await fillEditor(session, account, article, prepared, (step, details) => {
      modified = true;
      db.prepare('UPDATE article_fill_tasks SET step=?,fields_json=COALESCE(?,fields_json),updated_at=CURRENT_TIMESTAMP WHERE id=?').run(step, details ? JSON.stringify(details) : null, taskId);
    }, recordedDraftId);
    const currentFields = (() => { try { return JSON.parse(db.prepare('SELECT fields_json FROM article_fill_tasks WHERE id=?').get(taskId)?.fields_json || '{}') || {}; } catch { return {}; } })();
    const filledFields = { ...currentFields, ...(article.htmlSha256 ? { html_sha256: article.htmlSha256 } : {}), ...(article.markdownSha256 ? { markdown_sha256: article.markdownSha256 } : {}) };
    db.prepare("UPDATE article_fill_tasks SET state='filled',step='complete',fields_json=?,completed_at=CURRENT_TIMESTAMP WHERE id=?").run(JSON.stringify(filledFields), taskId);
    return {...result,task_id:Number(taskId),message:`已重开保存的草稿，正文和 ${prepared.images.length} 张图片的顺序及加载状态均已核对`};
  } catch (error) {
    if (taskId) db.prepare('UPDATE article_fill_tasks SET state=?,failure_reason=?,completed_at=CURRENT_TIMESTAMP WHERE id=?').run(modified?'unknown':'failed',error.message,taskId);
    throw error;
  } finally {
    try { await session?.close(); } finally { releaseAccountLock(accountId); }
  }
}
