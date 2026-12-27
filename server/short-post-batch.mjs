import { getShortPost, preflight, imagePath } from './short-posts.mjs';
import { acquireAccountLock, releaseAccountLock } from './browser/account-lock.mjs';
import { fillXPost } from './browser/x-post.mjs';
import { fillZhihuIdea } from './browser/zhihu-idea.mjs';
export const SHORT_POST_PLATFORMS=Object.freeze({zhihu_idea:{label:'知乎想法',enabled:true,accountId:'ai-zhihu-main'},x:{label:'X',enabled:true,accountId:'ai-x-main'}});
export async function runShortPostBatch(db,id,targets,options={}) {
  const post=getShortPost(db,id); const platformTable=options.platforms || SHORT_POST_PLATFORMS;
  if(!Array.isArray(targets) || !targets.length || targets.length>2) throw new Error('请选择平台');
  const seen=new Set(); for(const t of targets) { if(!t || !Object.hasOwn(platformTable,t.platform) || seen.has(t.platform)) throw new Error('平台无效或重复'); if(t.reviewed!==true) throw new Error('请先审核每个平台'); seen.add(t.platform); }
  const results=[];
  for(const t of targets) {
    const spec=platformTable[t.platform];
    if(!spec.enabled) { results.push({platform:t.platform,state:'unavailable',message:'编辑器尚未现场验收'}); continue; }
    let locked=false,taskId;
    try {
      const account=db.prepare('SELECT * FROM accounts WHERE id=?').get(spec.accountId);
      if(!account || account.business_id!==post.business_id) throw new Error('账号与文案业务线不一致');
      const status=post.platforms[t.platform]?.state;
      if(['filled','published','uploading','unknown'].includes(status)) { results.push({platform:t.platform,state:'skipped',message:`当前状态${({filled:'已填写',published:'已发布',uploading:'填写中',unknown:'待核实'})[status]}，未重复填写`}); continue; }
      const failed=preflight(post,{...options,checkFiles:true})[t.platform].filter(c=>c.status==='fail');
      if(failed.length) { results.push({platform:t.platform,state:'failed',message:failed.map(x=>x.detail).join('；')}); continue; }
      acquireAccountLock(db,spec.accountId); locked=true;
      taskId=Number(db.prepare("INSERT INTO short_post_fill_tasks(short_post_id,account_id,platform,state) VALUES(?,?,?,'uploading')").run(id,spec.accountId,t.platform).lastInsertRowid);
      const result=await (options.fillers?.[t.platform] || (t.platform==='x'?fillXPost:fillZhihuIdea))({account,text:post.overrides[t.platform] || post.text,images:post.images.map(n=>imagePath(id,n,options))},options.browserOptions || {});
      db.prepare("UPDATE short_post_fill_tasks SET state='filled',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(taskId);
      results.push({platform:t.platform,state:'filled',message:result.message,task_id:taskId});
    } catch(e) { if(e.code==='NEEDS_LOGIN') db.prepare("UPDATE accounts SET status='needs_login',login_required=1 WHERE id=?").run(spec.accountId); const state=taskId && !e.knownFailure?'unknown':'failed'; if(taskId) db.prepare('UPDATE short_post_fill_tasks SET state=?,failure_reason=?,updated_at=CURRENT_TIMESTAMP WHERE id=?').run(state,e.message,taskId); results.push({platform:t.platform,state,message:e.message}); }
    finally { if(locked) releaseAccountLock(spec.accountId); }
  }
  return {results};
}
