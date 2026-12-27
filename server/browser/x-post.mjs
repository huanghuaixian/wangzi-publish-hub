import { openAccountSession } from './chrome.mjs';
import { identityUrl, readIdentity } from './identity.mjs';
import { cdpClick, evaluate, selectAll, send, waitFor, waitOptional } from './human-input.mjs';
import { normalizeXText, insertLines } from './text-lines.mjs';
export { normalizeXText } from './text-lines.mjs';
export const SELECTORS = Object.freeze({ body:'[data-testid="tweetTextarea_0"]', file:'input[data-testid="fileInput"]', attachment:'[data-testid="attachments"] img' }); // 附件选择器待现场核验
export const FORBIDDEN = Object.freeze(['Post','发布','定时','Schedule','tweetButton','tweetButtonInline']);
const FAILURE='X 正文未填入发帖框，请手动粘贴正文';
export async function fillXPost(input,options={}) {
  let session, identityTab, typingStarted=false;
  try {
    session=await (options.sessionFactory || openAccountSession)(input.account,options.chromeOptions || {});
    identityTab=await session.open(identityUrl('x'),true);
    const identity=await (options.readIdentity || readIdentity)(session,'x',identityTab,{sleep:options.sleep,timeoutMs:options.identityTimeoutMs ?? 45000});
    if(!identity?.id) {
      const page=await session.evaluate(identityTab,`({href:location.href,hasIdentity:!!document.querySelector(${JSON.stringify('a[data-testid=AppTabBar_Profile_Link],a[aria-label*="Profile"][href^="/"]')})})`);
      const needsLogin=/login|signin|passport|i\/flow/i.test(page?.href || '') || page?.hasIdentity===false;
      const e=new Error(needsLogin ? 'X 未登录，请在 AI 自媒体共享浏览器里登录 X 后重试' : '无法确认 X 账号身份（页面未显示账号信息），请稍后重试或先体检');
      e.knownFailure=true; if(needsLogin) e.code='NEEDS_LOGIN'; throw e;
    }
    if(String(identity.id)!==String(input.account.remote_id)) { const e=new Error('X 登录的不是绑定账号，请切换账号后重试'); e.knownFailure=true; throw e; }
    const tab=await session.open('https://x.com/compose/post',true);
    await send(session,tab,'Page.bringToFront');
    await waitFor(()=>evaluate(session,tab,`!!document.querySelector(${JSON.stringify(SELECTORS.body)})`),options,'X 发帖框未就绪',options.elementTimeoutMs ?? 60000);
    for(let attempt=0;attempt<2;attempt++) {
      await cdpClick(session,tab,SELECTORS.body,options);
      if(attempt) { await selectAll(session,tab); await send(session,tab,'Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace'}); await send(session,tab,'Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace'}); }
      typingStarted=true;
      await insertLines(session,tab,input.text,options);
      const value=await evaluate(session,tab,`document.querySelector(${JSON.stringify(SELECTORS.body)})?.innerText ?? null`);
      if(typeof value==='string' && normalizeXText(value)===normalizeXText(input.text)) break;
      if(attempt===1) { const e=new Error(FAILURE); e.knownFailure=true; throw e; }
    }
    let note='';
    if(input.images?.length) {
      const el=await evaluate(session,tab,`document.querySelector(${JSON.stringify(SELECTORS.file)})`,false);
      if(!el?.objectId) { const e=new Error('X 图片上传框未找到'); e.knownFailure=true; throw e; }
      await send(session,tab,'DOM.setFileInputFiles',{files:input.images,objectId:el.objectId});
      const found=await waitOptional(()=>evaluate(session,tab,`document.querySelectorAll(${JSON.stringify(SELECTORS.attachment)}).length`).then(n=>Number(n)>=input.images.length ? n : null),options,options.attachmentWaitMs ?? 5000,250);
      if(Number(found)<input.images.length) note='图片是否全部上传请在页面上确认。';
    }
    return {state:'filled',message:`${note}请在 X 页面检查后自己点发布，不要关掉发帖框`};
  } catch(error) { if(!typingStarted) error.knownFailure=true; throw error; } finally { if(identityTab!=null) await session?.closeTab?.(identityTab).catch(()=>{}); session?.close?.(); }
}
