import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase, migrate } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import * as s from '../server/short-posts.mjs';
import { runShortPostBatch } from '../server/short-post-batch.mjs';
import { fillXPost } from '../server/browser/x-post.mjs';
import { scanShortPostFinalActions } from '../server/browser/vendor-guard.mjs';
function setup(t){const root=mkdtempSync(join(tmpdir(),'short-post-test-')); const db=openDatabase(join(root,'db.sqlite'));syncAccounts(db,join(process.cwd(),'config/accounts.example.json'));t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});return {root,db};}
test('迁移幂等、CRUD、图片排序及安全限制',t=>{const {db,root}=setup(t); migrate(db);const p=s.createShortPost(db,{text:'首行\n正文'}); assert.equal(p.title,'首行'); assert.equal(s.updateShortPost(db,p.id,{text:'新正文'}).text,'新正文');s.addImage(db,p.id,'a.png',Buffer.from('a'),{root});s.addImage(db,p.id,'b.jpg',Buffer.from('b'),{root});assert.deepEqual(s.orderImages(db,p.id,['b.jpg','a.png']).images,['b.jpg','a.png']); assert.throws(()=>s.addImage(db,p.id,'../a.png',Buffer.from('x'),{root}),/无效/);s.removeImage(db,p.id,'a.png',{root});assert.equal(s.getShortPost(db,p.id).images.length,1);s.deleteShortPost(db,p.id,{root});});
test('加权长度、引用和配图规则',()=>{assert.equal(s.xWeightedLength('中'.repeat(140)),280);assert.equal(s.xWeightedLength('中'.repeat(141)),282);assert.equal(s.xWeightedLength('a https://x.com/abc 😀'),28);assert.deepEqual(s.parseImport('![](a.png) ![[b.png]]','a.md').images,['a.png','b.png']); const p={text:'中'.repeat(141)+' ![](missing.png)',overrides:{},images:['a.gif','b.png','c.png','d.png','e.png']};const checks=s.preflight(p).x;assert.equal(checks.filter(x=>x.status==='fail').length,4);});
test('批次审核、关闭平台、状态跳过与隔离',async t=>{const {db,root}=setup(t);const p=s.createShortPost(db,{text:'hello'});await assert.rejects(runShortPostBatch(db,p.id,[{platform:'x'}],{root}),/审核/);let out=await runShortPostBatch(db,p.id,[{platform:'zhihu_idea',reviewed:true},{platform:'x',reviewed:true}],{root,platforms:{x:{enabled:true,accountId:'ai-x-main'},zhihu_idea:{enabled:false}},fillers:{x:async()=>({message:'ok'})}});assert.deepEqual(out.results.map(r=>r.state),['unavailable','filled']);out=await runShortPostBatch(db,p.id,[{platform:'x',reviewed:true}],{root});assert.equal(out.results[0].state,'skipped');s.confirmPost(db,p.id,{platform:'x'});assert.throws(()=>s.deleteShortPost(db,p.id,{root}),/不可删除/);const p2=s.createShortPost(db,{text:'x'});db.prepare("UPDATE accounts SET business_id='trade' WHERE id='ai-x-main'").run();out=await runShortPostBatch(db,p2.id,[{platform:'x',reviewed:true}],{root});assert.match(out.results[0].message,/业务线/);});
test('X 假会话回读及重输，绝不操作发布按钮',async()=>{for(const sequence of [['hello'],['bad','hello'],['bad','bad']]){let read=0, inserted=0;const events=[];const session={open:async()=>1,closeTab:async()=>{},close(){},evaluate:async (_t,expr)=>expr.includes('getBoundingClientRect')?{x:10,y:10}:expr.includes('innerText')?sequence[read++]:true,command:async (_t,method,params)=>{events.push({method,params});if(method==='Input.insertText')inserted++;return {};}};const run=fillXPost({account:{remote_id:'123'},text:'hello',images:[]},{sessionFactory:async()=>session,readIdentity:async()=>({id:'123'}),sleep:async()=>{},random:()=>0});if(sequence.at(-1)==='bad')await assert.rejects(run,/未填入/);else assert.equal((await run).state,'filled');assert.ok(inserted>=1);assert.equal(events.filter(e=>e.method==='Input.dispatchMouseEvent' && e.params.type==='mousePressed').length,sequence.length);}});
test('新浏览器文件受守卫扫描，导航兼容旧入口',()=>{assert.deepEqual(scanShortPostFinalActions(),[]);const nav=readFileSync('src/pages/PublishCenterPage.tsx','utf8');const routes=readFileSync('src/lib/routes.ts','utf8');assert.match(nav,/短文案发布/);assert.match(routes,/'short', 'ideas'/);assert.doesNotMatch(readFileSync('src/pages/ShortPostsPage.tsx','utf8'),/window\.prompt/);});
test('预检失败不启动填写，异常结果保留待核实且后续平台仍报告',async t=>{const {db,root}=setup(t);let p=s.createShortPost(db,{text:'中'.repeat(141)});let calls=0;let out=await runShortPostBatch(db,p.id,[{platform:'x',reviewed:true},{platform:'zhihu_idea',reviewed:true}],{root,platforms:{x:{enabled:true,accountId:'ai-x-main'},zhihu_idea:{enabled:false}},fillers:{x:async()=>{calls++;}}});assert.deepEqual(out.results.map(x=>x.state),['failed','unavailable']);assert.equal(calls,0);p=s.createShortPost(db,{text:'ok'});out=await runShortPostBatch(db,p.id,[{platform:'x',reviewed:true},{platform:'zhihu_idea',reviewed:true}],{root,platforms:{x:{enabled:true,accountId:'ai-x-main'},zhihu_idea:{enabled:false}},fillers:{x:async()=>{throw new Error('连接中断');}}});assert.deepEqual(out.results.map(x=>x.state),['unknown','unavailable']);assert.equal(s.getShortPost(db,p.id).platforms.x.state,'unknown');assert.deepEqual(s.clearUnknown(db,p.id,{platform:'x',confirmed:true}),{cleared:true});});
test('模拟两个已验收平台时单个平台失败不影响另一平台',async t=>{const {db,root}=setup(t);const p=s.createShortPost(db,{text:'正文'});const platforms={x:{enabled:true,accountId:'ai-x-main'},zhihu_idea:{enabled:true,accountId:'ai-zhihu-main'}};const calls=[];const result=await runShortPostBatch(db,p.id,[{platform:'x',reviewed:true},{platform:'zhihu_idea',reviewed:true}],{root,platforms,fillers:{x:async()=>{calls.push('x');throw new Error('中断');},zhihu_idea:async()=>{calls.push('zhihu_idea');return {message:'ok'};}}});assert.deepEqual(calls,['x','zhihu_idea']);assert.deepEqual(result.results.map(r=>r.state),['unknown','filled']);});


test('X 多行回读保留空行，丢失换行后重新输入', async () => {
  for (const sequence of [['第一行\n\n第二行'], ['第一行第二行','第一行\n\n第二行'], ['第一行第二行','第一行第二行']]) {
    let read=0; const events=[];
    const session={open:async()=>1,closeTab:async()=>{},close(){},evaluate:async (_t,expr)=>expr.includes('getBoundingClientRect')?{x:1,y:1}:expr.includes('innerText')?sequence[read++]:true,command:async (_t,method,params)=>{events.push({method,params});return {};}};
    const run=fillXPost({account:{remote_id:'123'},text:'第一行\n\n第二行',images:[]},{sessionFactory:async()=>session,readIdentity:async()=>({id:'123'}),sleep:async()=>{},random:()=>0});
    if(sequence.at(-1)==='第一行第二行') await assert.rejects(run,/未填入/); else assert.equal((await run).state,'filled');
    for(const type of ['rawKeyDown','char','keyUp']) assert.equal(events.filter(e=>e.method==='Input.dispatchKeyEvent' && e.params.code==='Enter' && e.params.type===type && e.params.windowsVirtualKeyCode===13).length,2*sequence.length);
    assert.ok(events.filter(e=>e.method==='Input.insertText').every(e=>!/[\r\n]/.test(e.params.text)));
    assert.equal(events.filter(e=>e.method==='Input.dispatchMouseEvent' && e.params.type==='mousePressed').length,sequence.length);
  }
});


test('待办路由选中文案，结果与预检显示中文',()=>{
  const page=readFileSync('src/pages/ShortPostsPage.tsx','utf8');
  const center=readFileSync('src/pages/PublishCenterPage.tsx','utf8');
  const workbench=readFileSync('src/pages/WorkbenchPage.tsx','utf8');
  assert.match(center,/<ShortPostsPage[^>]*project=\{route\.project\}/);
  assert.match(page,/short-\(\[a-f0-9\]/);
  assert.match(page,/mutateGet\(id\)/);
  assert.match(workbench,/project: item\.project_id/);
  for(const label of ['已填写','跳过','失败','待核实','未启用','通过','提醒','不通过']) assert.ok(page.includes(label));
  assert.match(page,/\['failed','unknown'\]\.includes\(r\.state\)/);
});

test('知乎想法假会话入口、换行回读、重输',async()=>{
  const {fillZhihuIdea}=await import('../server/browser/zhihu-idea.mjs');
  for(const scenario of ['missing','ok','retry','bad']){
    const events=[]; let read=0;
    const session={open:async()=>1,closeTab:async()=>{},close(){},evaluate:async(_t,expr)=>{
      if(expr.includes('document.readyState')) return true;
      if(expr.includes("querySelectorAll('button')") && expr.includes('发想法')) return scenario==='missing'?null:{x:1,y:1};
      if(expr.includes('setAttribute')) return events.some(e=>e.params.type==='mouseReleased');
      if(expr.includes('getBoundingClientRect')) return {x:2,y:2};
      if(expr.includes('?.innerText ?? null')) return scenario==='bad'||(scenario==='retry' && read++===0)?'甲乙':'甲\n\n乙';
      if(expr.includes('!body.innerText.trim()')) return true;
      throw new Error('意外表达式');
    },command:async(_t,method,params)=>{events.push({method,params});return method==='Runtime.evaluate'?{result:{objectId:'image'}}:{};}};
    const run=fillZhihuIdea({account:{remote_id:'id'},text:'甲\n\n乙',images:[]},{sessionFactory:async()=>session,readIdentity:async()=>({id:'id'}),sleep:async()=>{},elementTimeoutMs:0,attachmentWaitMs:0,random:()=>0});
    if(scenario==='missing') await assert.rejects(run,e=>e.knownFailure && /找不到知乎/.test(e.message));
    else if(scenario==='bad') await assert.rejects(run,e=>e.knownFailure && /正文未填入/.test(e.message));
    else {const result=await run;assert.equal(result.state,'filled');}
    const attempts=scenario==='missing'?0:['retry','bad'].includes(scenario)?2:1;
    for(const type of ['rawKeyDown','char','keyUp']) assert.equal(events.filter(e=>e.method==='Input.dispatchKeyEvent' && e.params.code==='Enter' && e.params.type===type).length,2*attempts);
    assert.equal(events.filter(e=>e.method==='Input.dispatchMouseEvent' && e.params.type==='mousePressed').length,attempts+(attempts?1:0));
  }
});

test('身份失败与输入后异常按阶段记录，未登录同步账号状态',async t=>{
  const {db,root}=setup(t);
  for(const [platform,accountId] of [['x','ai-x-main'],['zhihu_idea','ai-zhihu-main']]) {
    db.prepare('UPDATE accounts SET remote_id=? WHERE id=?').run('bound',accountId);
    for(const scenario of ['login','missing','uncertain','mismatch','before','typing']) {
      db.prepare("UPDATE accounts SET status='configured',login_required=0 WHERE id=?").run(accountId);
      const post=s.createShortPost(db,{text:'正文'}); let timeout;
      const session={open:async()=>1,closeTab:async()=>{},close(){},evaluate:async(_tab,expr)=>{
        if(expr.includes('location.href')) return {href:scenario==='login'?'https://example.test/login':'https://example.test/home',hasIdentity:scenario==='uncertain'};
        if(scenario==='before') throw new Error('编辑器连接中断');
        if(expr.includes('发想法') || expr.includes('getBoundingClientRect')) return {x:1,y:1};
        return true;
      },command:async(_tab,method)=>{if(scenario==='typing' && method==='Input.insertText') throw new Error('输入中断');return {};}};
      const out=await runShortPostBatch(db,post.id,[{platform,reviewed:true}],{root,browserOptions:{sessionFactory:async()=>session,readIdentity:async(_s,_p,_t,opts)=>{timeout=opts.timeoutMs;return ['login','missing','uncertain'].includes(scenario)?null:{id:scenario==='mismatch'?'other':'bound'};},sleep:async()=>{},random:()=>0}});
      const result=out.results[0];
      assert.equal(result.state,scenario==='typing'?'unknown':'failed',`${platform} ${scenario}`);
      assert.equal(s.getShortPost(db,post.id).platforms[platform].state,result.state);
      assert.equal(timeout,45000);
      const account=db.prepare('SELECT status,login_required FROM accounts WHERE id=?').get(accountId);
      assert.equal(account.status,['login','missing'].includes(scenario)?'needs_login':'configured');
      assert.equal(account.login_required,['login','missing'].includes(scenario)?1:0);
      if(scenario==='uncertain') assert.match(result.message,/无法确认/);
      if(scenario==='mismatch') assert.match(result.message,/不是绑定账号/);
    }
  }
});

for(const [scenario,threshold] of [['第三次展开',3],['始终未展开',Infinity],['首页已展开',0]]){
  test('知乎想法入口 '+scenario,async t=>{
    const {db,root}=setup(t);
    db.prepare("UPDATE accounts SET remote_id='bound' WHERE id='ai-zhihu-main'").run();
    const post=s.createShortPost(db,{text:'正文'});
    const clicks=[],inputs=[],delays=[];
    let locations=0;
    const session={
      open:async()=>1,closeTab:async()=>{},close(){},
      async evaluate(_tab,expr){
        if(expr==="document.readyState === 'complete'") return true;
        if(expr.includes('setAttribute')) return clicks.length>=threshold;
        if(expr.includes('!body.innerText.trim()')) return true;
        if(expr.includes('发想法')) return {x:++locations,y:1};
        if(expr.includes('getBoundingClientRect')) return {x:100,y:2};
        if(expr.includes('?.innerText ?? null')) return '正文';
        throw new Error('意外表达式');
      },
      async command(_tab,method,params){
        if(params.type==='mousePressed' && params.y===1) clicks.push(params.x);
        if(method.startsWith('Input.') && method!=='Input.dispatchMouseEvent') inputs.push(method);
        return {};
      }
    };
    const browserOptions={sessionFactory:async()=>session,readIdentity:async()=>({id:'bound'}),
      sleep:async ms=>{delays.push(ms);},random:()=>0,entryRetryMs:2,elementTimeoutMs:10};
    const {results:[result]}=await runShortPostBatch(db,post.id,[{platform:'zhihu_idea',reviewed:true}],{root,browserOptions});
    assert.equal(result.state,threshold===Infinity?'failed':'filled',result.message);
    assert.equal(delays[0],1000);
    assert.deepEqual(clicks,threshold===0?[]:[1,2,3]);
    assert.equal(locations,clicks.length);
    if(threshold===Infinity){
      assert.equal(result.message,'知乎想法编辑器未展开');
      assert.deepEqual(inputs,[]);
    }
  });
}

test('知乎想法允许 18 张图，19 张预检失败',()=>{
  const check=n=>s.preflight({text:'正文',overrides:{},images:Array.from({length:n},(_,i)=>i+'.png')})
    .zhihu_idea.find(c=>c.id==='images');
  assert.equal(check(18).status,'pass');
  assert.deepEqual(check(19),{id:'images',status:'fail',detail:'知乎想法最多 18 张图'});
});

for(const scenario of ['正文草稿','图片草稿','正常','重试成功','持续失败','第二张失败','计数不足','缺图','错误域名','未加载']){
  test('知乎想法上传面板 '+scenario,async t=>{
    const {db,root}=setup(t);
    db.prepare("UPDATE accounts SET remote_id='bound' WHERE id='ai-zhihu-main'").run();
    const post=s.createShortPost(db,{text:'正文'});
    const names=['1-green.png','2-orange.png'];
    for(const name of names) s.addImage(db,post.id,name,Buffer.from(name),{root});
    const actions=[],body={innerText:scenario==='正文草稿'?'旧稿':''};
    const button=innerText=>({innerText,click:()=>actions.push(innerText)});
    let retries=0,pending=false;
    const retry={innerText:'批量重新上传',getBoundingClientRect:()=>({left:10,top:20,width:20,height:20}),contains:el=>el===retry};
    const label={innerText:'上传失败'};
    const cells=[{contains:el=>el===label},{contains:()=>false}];
    if(scenario==='第二张失败') cells.reverse();
    label.parentElement={children:[label],parentElement:{children:cells}};
    const panel={
      get innerText(){
        if(!actions.includes('设文件')) return '上传图片';
        if(pending){pending=false;return '上传图片 已上传 1 张图片';}
        if(['持续失败','第二张失败'].includes(scenario)||(scenario==='重试成功'&&!retries)) return '上传图片 1 张上传失败 批量重新上传 上传失败 已上传 1 张图片';
        return scenario==='计数不足'?'上传图片 已上传 1 张图片 2 /18':'上传图片 已上传 2 张图片';
      },
      querySelector:sel=>sel==='input[type="file"][accept="image/*"][multiple]'?{objectId:'panel-file'}:null,
      querySelectorAll:sel=>sel==='div'?[retry]:sel==='*'?[label]:sel==='button'?['发布','发布设置','同步到圈子','预览','插入图片'].map(button):[]
    };
    const document={
      elementFromPoint:(x,y)=>x===20&&y===30?retry:null,
      querySelector(sel){
        if(sel.endsWith('.public-DraftEditor-content')) return body;
        if(sel==='[data-pubhub-idea="1"] .DraggableTags-tag-drag img') return scenario==='图片草稿'?{}:null;
        if(sel==='[data-pubhub-idea="1"] button:has(svg.ZDI--Image24)') return button('图片');
        throw new Error(sel);
      },
      querySelectorAll(sel){
        if(sel==='.Modal-wrapper') return actions.includes('图片')?[panel]:[];
        assert.equal(sel,'[data-pubhub-idea="1"] .DraggableTags-tag-drag img');
        assert.equal(actions.at(-1),'插入图片');
        return names.slice(0,scenario==='缺图'?1:2).map(name=>({
          src:(scenario==='错误域名'?'https://pic-private.zhihu.com.example.org/':'https://pic-private.zhihu.com/')+name,
          naturalWidth:scenario==='未加载'?0:100
        }));
      }
    };
    const evaluate=expr=>Function('document','return '+expr)(document);
    const session={
      open:async()=>1,closeTab:async()=>{},close(){},
      async evaluate(tab,expr){
        if(expr.includes('readyState') || expr.includes('setAttribute')) return true;
        if(expr.includes('getBoundingClientRect') && expr.includes('public-DraftEditor-content')) return {x:1,y:1};
        return evaluate(expr);
      },
      async command(tab,method,params){
        if(method==='Runtime.evaluate') return {result:evaluate(params.expression)};
        if(method==='Input.insertText'){actions.push('输入');body.innerText=params.text;}
        if(params.type==='mousePressed' && params.x===20 && params.y===30){
          retries++;pending=true;actions.push('重试');return {};
        }
        if(method==='Input.dispatchKeyEvent' || params.type==='mousePressed') actions.push(params.type);
        if(method==='DOM.setFileInputFiles'){
          assert.deepEqual(params,{objectId:'panel-file',files:names.map(n=>s.imagePath(post.id,n,{root}))});
          actions.push('设文件');
        }
        return {};
      }
    };
    const browserOptions={sessionFactory:async()=>session,readIdentity:async()=>({id:'bound'}),
      sleep:async()=>{},random:()=>0,elementTimeoutMs:10,imageUploadMs:10,attachmentWaitMs:10};
    const {results:[result]}=await runShortPostBatch(db,post.id,[{platform:'zhihu_idea',reviewed:true}],{root,browserOptions});
    assert.equal(s.getShortPost(db,post.id).platforms.zhihu_idea.state,result.state);
    if(scenario.endsWith('草稿')){
      assert.equal(result.state,'failed');
      assert.match(result.message,/已有草稿内容/);
      assert.deepEqual(actions,[]);
      return;
    }
    if(['持续失败','第二张失败'].includes(scenario)){
      assert.equal(result.state,'failed',result.message);
      const n=scenario==='第二张失败'?2:1;
      assert.equal(result.message,`第 ${n} 张图（${names[n-1]}）上传到知乎失败，已重试 2 次。正文已填好，请在知乎上传面板里点『批量重新上传』或换图后再点『插入图片』`);
      assert.deepEqual(actions,['mousePressed','输入','图片','设文件','重试','重试']);
      return;
    }
    const timeout=scenario==='计数不足';
    assert.equal(result.state,timeout?'unknown':'filled',result.message);
    assert.deepEqual(actions,['mousePressed','输入','图片','设文件',...scenario==='重试成功'?['重试']:[],...timeout?[]:['插入图片']]);
    if(timeout) assert.match(result.message,/超时/);
    else assert.equal(result.message.includes('图片是否全部上传请在页面上确认'),!['正常','重试成功'].includes(scenario));
  });
}
