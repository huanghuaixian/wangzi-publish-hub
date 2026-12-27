import { basename } from 'node:path';
import { openAccountSession } from './chrome.mjs';
import { identityUrl, readIdentity } from './identity.mjs';
import { cdpClick, clickPoint, evaluate, pause, selectAll, send, waitFor, waitOptional } from './human-input.mjs';
import { insertLines, normalizeXText } from './text-lines.mjs';

// 2026-12-12 现场实测，只有上传面板内的文件框会触发图片处理。
export const SELECTORS=Object.freeze({
  entry:'https://www.zhihu.com/',
  body:'[data-pubhub-idea="1"] .DraftEditor-root .public-DraftEditor-content',
  imageButton:'[data-pubhub-idea="1"] button:has(svg.ZDI--Image24)',
  modal:'.Modal-wrapper',
  file:'input[type="file"][accept="image/*"][multiple]',
  thumbnails:'[data-pubhub-idea="1"] .DraggableTags-tag-drag img',
});
const emptyEditor=`(()=>{
  const body=document.querySelector(${JSON.stringify(SELECTORS.body)});
  return !!body && !body.innerText.trim() && !document.querySelector(${JSON.stringify(SELECTORS.thumbnails)});
})()`;
const imagePanel=`[...document.querySelectorAll('${SELECTORS.modal}')].find(m=>m.innerText.includes('上传图片'))`;

// 在页面内执行。由失败文字向上找与图片总数相符的同级缩略格。
function uploadStatus(panel,total,canRetry) {
  if(!panel) return false;
  const text=panel.innerText;
  const uploaded=Number(text.match(/已上传\s*(\d+)\s*张/)?.[1] ?? 0);
  const failed=Number(text.match(/(\d+)\s*张上传失败/)?.[1] ?? 0);
  if(uploaded+failed<total) return false;
  if(!failed) {
    const insertImageButton=[...panel.querySelectorAll('button')].find(b=>b.innerText.trim()==='插入图片');
    if(!insertImageButton || insertImageButton.disabled) return false;
    insertImageButton.click();
    return {inserted:true};
  }
  if(canRetry) {
    const retry=[...panel.querySelectorAll('div')].reverse().find(el=>el.innerText.trim()==='批量重新上传');
    if(retry) {
      const r=retry.getBoundingClientRect();
      const x=r.left+r.width/2,y=r.top+r.height/2;
      if(r.width && r.height && retry.contains(document.elementFromPoint(x,y))) return {retry:{x,y}};
    }
  }
  const labels=[...panel.querySelectorAll('*')].filter(el=>el.innerText?.trim()==='上传失败');
  for(let grid=labels.at(-1)?.parentElement;grid && grid!==panel;grid=grid.parentElement){
    const cells=[...grid.children];
    if(cells.length!==total) continue;
    const indices=cells.flatMap((cell,i)=>labels.some(label=>cell.contains(label))?[i]:[]);
    if(indices.length===failed) return {failed,indices};
  }
  return {failed,indices:[]};
}

async function insertImages(session,tab,images,options) {
  await waitFor(()=>evaluate(session,tab,`(()=>{
    const imageButton=document.querySelector(${JSON.stringify(SELECTORS.imageButton)});
    if(!imageButton || imageButton.disabled) return false;
    imageButton.click();
    return true;
  })()`),options,'找不到知乎想法图片按钮',options.elementTimeoutMs);
  const objectId=await waitFor(async()=>{
    const el=await evaluate(session,tab,`${imagePanel}?.querySelector('${SELECTORS.file}')`,false);
    return el?.objectId;
  },options,'知乎想法图片上传框未找到',options.elementTimeoutMs);
  await send(session,tab,'DOM.setFileInputFiles',{files:images,objectId});
  for(let retries=0;;retries++){
    // 给面板时间清除上一轮计数，避免连续点击。
    if(retries) await pause(options,750,1000);
    const expression=`(${uploadStatus})(${imagePanel},${images.length},${retries<2})`;
    const result=await waitFor(()=>evaluate(session,tab,expression),options,
      '知乎想法图片上传或插入超时，请在页面上核实',options.imageUploadMs ?? 60000);
    if(result.inserted) break;
    if(!result.retry){
      const names=result.indices.map(i=>`第 ${i+1} 张图（${basename(images[i])}）`).join('、');
      const reason=retries===2?'已重试 2 次':'无法定位批量重新上传';
      const error=new Error(`${names || result.failed+' 张图'}上传到知乎失败，${reason}。正文已填好，请在知乎上传面板里点『批量重新上传』或换图后再点『插入图片』`);
      error.knownFailure=true;
      throw error;
    }
    await clickPoint(session,tab,result.retry,options);
  }
  return waitOptional(()=>evaluate(session,tab,String.raw`(()=>{
    const images=[...document.querySelectorAll(${JSON.stringify(SELECTORS.thumbnails)})];
    return images.length===${images.length} && images.every(img=>
      /^https:\/\/pic-private\.zhihu\.com\//i.test(img.src) && img.naturalWidth>0);
  })()`),options,options.attachmentWaitMs ?? 8000);
}
export const FORBIDDEN=Object.freeze(['发布','发布设置','同步到圈子','定时','匿名','预览']);
const entryExpression=`(()=>{const el=[...document.querySelectorAll('button')].find(b=>String(b.innerText||b.textContent||'').trim()==='发想法');if(!el)return null;el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();return r.width&&r.height?{x:r.left+r.width/2,y:r.top+r.height/2}:null})()`;
const containerExpression=`(()=>{const body=document.querySelector('.DraftEditor-root .public-DraftEditor-content');if(!body)return false;let el=body.parentElement;while(el){if([...el.querySelectorAll('button')].some(b=>String(b.innerText||b.textContent||'').trim()==='发布')){document.querySelectorAll('[data-pubhub-idea="1"]').forEach(n=>n.removeAttribute('data-pubhub-idea'));el.setAttribute('data-pubhub-idea','1');return true}el=el.parentElement}return false})()`;
async function required(action,options,message) {
  try { return await waitFor(action,options,message,options.elementTimeoutMs ?? 60000); }
  catch(error) { if(error.message===message) error.knownFailure=true; throw error; }
}
export async function fillZhihuIdea(input,options={}) {
 let session, identityTab, typingStarted=false;
 try {
  session=await (options.sessionFactory || openAccountSession)(input.account,options.chromeOptions || {});
  identityTab=await session.open(identityUrl('zhihu'),true);
  const identity=await (options.readIdentity || readIdentity)(session,'zhihu',identityTab,{sleep:options.sleep,timeoutMs:options.identityTimeoutMs ?? 45000});
    if(!identity?.id) {
      const page=await session.evaluate(identityTab,`({href:location.href,hasIdentity:!!document.querySelector(${JSON.stringify('a.AppHeader-profileAvatar[href*="/people/"]')})})`);
      const needsLogin=/login|signin|passport|i\/flow/i.test(page?.href || '') || page?.hasIdentity===false;
      const e=new Error(needsLogin ? '知乎未登录，请在 AI 自媒体共享浏览器里登录知乎后重试' : '无法确认知乎账号身份（页面未显示账号信息），请稍后重试或先体检');
      e.knownFailure=true; if(needsLogin) e.code='NEEDS_LOGIN'; throw e;
    }
    if(String(identity.id)!==String(input.account.remote_id)) { const e=new Error('知乎登录的不是绑定账号，请切换账号后重试'); e.knownFailure=true; throw e; }
  const tab=await session.open(SELECTORS.entry,true); await send(session,tab,'Page.bringToFront');
  await required(()=>evaluate(session,tab,"document.readyState === 'complete'"),options,'知乎首页加载超时');
  await pause(options,1000,2000);
  const markEditor=()=>evaluate(session,tab,containerExpression);
  let expanded=await markEditor();
  for(let attempt=0;!expanded && attempt<3;attempt++){
    const entry=await required(()=>evaluate(session,tab,entryExpression),options,'找不到知乎『发想法』入口');
    await clickPoint(session,tab,entry,options);
    expanded=await waitOptional(markEditor,options,options.entryRetryMs ?? 5000);
  }
  if(!expanded) throw new Error('知乎想法编辑器未展开');
  if(!await evaluate(session,tab,emptyEditor)) throw new Error('知乎首页想法编辑器里已有草稿内容，请先在知乎清空或处理后再填写');
  for(let attempt=0;attempt<2;attempt++) {
    await cdpClick(session,tab,SELECTORS.body,options);
    if(attempt){await selectAll(session,tab);await send(session,tab,'Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace'});await send(session,tab,'Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace'});}
    typingStarted=true;
    await insertLines(session,tab,input.text,options);
    const text=await evaluate(session,tab,`document.querySelector(${JSON.stringify(SELECTORS.body)})?.innerText ?? null`);
    if(typeof text==='string' && normalizeXText(text)===normalizeXText(input.text)) break;
    if(attempt===1){const e=new Error('知乎想法正文未填入，请手动粘贴');e.knownFailure=true;throw e;}
  }
  let note='';
  if(input.images?.length && !await insertImages(session,tab,input.images,options)){
    note='图片是否全部上传请在页面上确认。';
  }
  return {state:'filled',message:`${note}已填好知乎想法（首页编辑器），知乎会自动存草稿；请检查后自己点发布，不要刷新首页`};
 } catch(error) {if(!typingStarted) error.knownFailure=true; throw error;} finally {if(identityTab!=null) await session?.closeTab?.(identityTab).catch(()=>{});session?.close?.();}
}
