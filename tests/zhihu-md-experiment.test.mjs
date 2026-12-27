import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareMarkdown } from '../server/zhihu-markdown-prepare.mjs';
import { prepareZhihuMarkdown } from '../server/zhihu-markdown.mjs';
import { insertMarkdownSegments } from '../server/browser/zhihu-article.mjs';

test('Markdown 图片预检保留顺序，忽略代码并拒绝缺失或越界图片', t => {
  const root = mkdtempSync(join(tmpdir(), 'pubhub-md-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const attachments = join(root, '附件'); mkdirSync(attachments);
  const file = join(root, '文章.md');
  writeFileSync(join(root, 'a.png'), 'a'); writeFileSync(join(attachments, 'b.png'), 'b');
  writeFileSync(file, '前 ![[b.png]] 中 ![描述](a.png)\n\n```md\n![例子](missing.png)\n```\n`![例子](missing.png)`');
  const result = prepareMarkdown(file, [root, attachments]);
  assert.deepEqual(result.images.map(x => x.path), [realpathSync(join(attachments, 'b.png')), realpathSync(join(root, 'a.png'))]);
  assert.equal(result.images[1].alt, '描述');
  writeFileSync(file, '![[missing.png]]'); assert.throws(() => prepareMarkdown(file, [root, attachments]), /找不到图片/);
  writeFileSync(file, '![x](https://example.com/x.png)'); assert.throws(() => prepareMarkdown(file, [root, attachments]), /暂不支持外部图片/);
  // 标准 Markdown 含空格路径（如 Obsidian Pasted image *.png）不能静默漏图
  writeFileSync(join(attachments, 'Pasted image 20261226.png'), 'p');
  writeFileSync(file, '![粘贴图](附件/Pasted image 20261226.png) ![带标题](附件/Pasted image 20261226.png "图注") ![尖括号](<附件/Pasted image 20261226.png>)');
  const spaced = prepareMarkdown(file, [root, attachments]);
  assert.equal(spaced.images.length, 3);
  assert.deepEqual(spaced.images.map(x => x.path), Array(3).fill(realpathSync(join(attachments, 'Pasted image 20261226.png'))));
});

test('Markdown 转换移除元数据和重复标题，图文顺序不变', t => {
  const root = mkdtempSync(join(tmpdir(), 'pubhub-md-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, '文章.md');
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  writeFileSync(join(root, 'a.png'), png);
  writeFileSync(file, '---\ntitle: 标题\n---\n# 标题\n\n第一段\n\n![[a.png]]\n\n**第二段**');
  const result = prepareZhihuMarkdown({ markdownPath: file, title: '标题' }, root);
  assert.deepEqual(result.segments.map(x => x.type), ['text', 'image', 'text']);
  assert.equal(result.imageCount, 1);
  assert.match(result.segments[0].html, /第一段/); assert.doesNotMatch(result.segments[0].html, /标题/);
  assert.match(result.segments[2].html, /<strong>第二段<\/strong>/);
});

test('顺序粘贴图片失败时跳过并继续写完后续文字与图片', async () => {
  const calls = []; const skipped = []; const logs = [];
  let figures = [];
  const session = { async evaluate(_tab, expr) {
    if (expr.includes('new ClipboardEvent')) {
      const type = expr.includes('"type":"image"') ? 'image' : 'text';
      calls.push(type);
      if (type === 'image') figures.push(calls.filter(x => x === 'image').length === 2 ? { error: true, ok: false } : { ok: true });
      return 'sent';
    }
    if (expr.includes('function discardOversized')) { figures.pop(); return true; }
    if (expr.includes('.keys()')) return figures.slice();
    if (expr.includes('scrollIntoView')) return null;
    throw new Error('意外操作');
  } };
  const segments = [{type:'text',html:'a'}, {type:'image',data:'AA==',mime:'image/png'}, {type:'text',html:'b'}, {type:'image',data:'AA==',mime:'image/png'}, {type:'text',html:'c'}, {type:'image',data:'AA==',mime:'image/png'}, {type:'text',html:'d'}];
  const uploaded = await insertMarkdownSegments(session, 1, segments, {
    sleep: async()=>{}, markdownTextDelayMs: 0, imageQuickRetries: 0,
    onSkipImage: (offset, info) => skipped.push({ offset, info }),
    log: (m) => logs.push(m),
  });
  assert.equal(uploaded, 2);
  assert.deepEqual(calls, ['text','image','text','image','text','image','text']);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].info.imageNo, 2);
  assert.ok(logs.some(m => m.includes('第 2 张图片上传失败，已跳过并继续填写后续内容')));
});

test('图片依次成功后再次核验全部图片', async () => {
  let images = 0; let checks = 0;
  const session = { async evaluate(_tab, expr) {
    if (expr.includes('new ClipboardEvent')) { if (expr.includes('"type":"image"')) images++; return 'sent'; }
    if (expr.includes('.keys()')) { checks++; return Array.from({length:images}, () => ({ok:true})); }
    throw new Error('意外操作');
  } };
  assert.equal(await insertMarkdownSegments(session, 1, [{type:'text',html:'正文'}, {type:'image',data:'AA==',mime:'image/png'}], {sleep:async()=>{}, markdownTextDelayMs:0}), 1);
  assert.equal(checks, 2);
});

test('图片失败时快速重试 1 次成功后继续，仍失败或超时则跳过继续', async () => {
  // 场景 1：快速重试 1 次后成功
  let retried = 0; const events = [];
  const flakySession = {
    async evaluate(_tab, expr) {
      if (expr.includes('new ClipboardEvent')) { events.push(expr.includes('"type":"image"') ? '图片' : '文字'); return 'sent'; }
      if (expr.includes('.keys()')) return [{ ok: retried >= 1, error: retried < 1 }];
      if (expr.includes('scrollIntoView')) return { x: 10, y: 10 };
      throw new Error('意外操作');
    },
    async command(_tab, _method, params) { if (params.type === 'mousePressed') retried += 1; },
  };
  const okCount = await insertMarkdownSegments(flakySession, 1, [{type:'image',data:'AA==',mime:'image/png'},{type:'text',html:'后续'}], { sleep:async()=>{}, imagePollMs: 1, markdownTextDelayMs: 0 });
  assert.equal(okCount, 1);
  assert.equal(retried, 1);
  assert.deepEqual(events, ['图片','文字']);

  // 场景 2：超时且撤回失败（保留占位）时依然继续写完后续正文与图片
  let time = 0; const failed = []; const calls = [];
  const figures = [];
  const timeoutSession = {
    async evaluate(_tab, expr) {
      if (expr.includes('new ClipboardEvent')) {
        const type = expr.includes('"type":"image"') ? 'image' : 'text';
        calls.push(type);
        if (type === 'image') figures.push(calls.filter(x => x === 'image').length === 1 ? { ok: false, pending: true } : { ok: true });
        return 'sent';
      }
      if (expr.includes('function discardOversized')) return false;
      if (expr.includes('.keys()')) return figures.slice();
      throw new Error('意外操作');
    },
  };
  const count = await insertMarkdownSegments(timeoutSession, 1, [
    {type:'image',data:'AA==',mime:'image/png'},
    {type:'text',html:'中段'},
    {type:'image',data:'AA==',mime:'image/png'},
    {type:'text',html:'结尾'},
  ], {
    sleep: async ms => { time += ms; },
    imageTimeoutMs: 5, imagePollMs: 3, markdownTextDelayMs: 0,
    onImageFailed: (info) => failed.push(info),
  });
  assert.equal(count, 1);
  assert.deepEqual(calls, ['image','text','image','text']);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].imageNo, 1);
  assert.equal(failed[0].removed, false);

  // 场景 3：粘贴后编辑器静默拒收（不生成新 figure），超过 figureAppearMs 后快速跳过继续
  let silentTime = 0; const silentSkipped = []; const silentCalls = [];
  let silentOkImages = 0;
  const silentSession = {
    async evaluate(_tab, expr) {
      if (expr.includes('new ClipboardEvent')) {
        const type = expr.includes('"type":"image"') ? 'image' : 'text';
        silentCalls.push(type);
        // 第 1 张图静默吞掉不生成 figure，第 2 张图正常生成
        if (type === 'image' && silentCalls.filter(x => x === 'image').length === 2) silentOkImages += 1;
        return 'sent';
      }
      if (expr.includes('function discardOversized')) return true;
      if (expr.includes('.keys()')) return Array.from({ length: silentOkImages }, () => ({ ok: true }));
      throw new Error('意外操作');
    },
  };
  const silentCount = await insertMarkdownSegments(silentSession, 1, [
    {type:'image',data:'AA==',mime:'image/png'},
    {type:'text',html:'中段'},
    {type:'image',data:'AA==',mime:'image/png'},
    {type:'text',html:'结尾'},
  ], {
    now: () => silentTime,
    sleep: async ms => { silentTime += ms; },
    figureAppearMs: 15_000, imageTimeoutMs: 60_000, imagePollMs: 5_000, markdownTextDelayMs: 0,
    onSkipImage: (offset, info) => silentSkipped.push({ offset, info }),
  });
  assert.equal(silentCount, 1);
  assert.deepEqual(silentCalls, ['image','text','image','text']);
  assert.equal(silentSkipped.length, 1);
  assert.equal(silentSkipped[0].info.imageNo, 1);
  assert.ok(silentTime < 30_000, '静默吞图应在 figureAppearMs 附近快速跳过，不必等满 60 秒');
});

test('续填只接受完整图文片段边界，拒绝空白、改文或图片错位', async () => {
  const { resumeOffset, inspectDraft } = await import('../server/browser/zhihu-article.mjs');
  const segments = [{type:'text',text:'第一段'},{type:'image'},{type:'text',text:'末段'}];
  assert.equal(resumeOffset(segments,['第一段','']),2);
  assert.equal(resumeOffset(segments,['第一段','末段']),3);
  for (const parts of [[''],['第一段','末'],['第一','段'],['第一段','','']])
    assert.throws(()=>resumeOffset(segments,parts),/不符/);
  const tab = {id:1,url:'https://zhuanlan.zhihu.com/p/123/edit'};
  await assert.rejects(inspectDraft({tabs:()=>[tab,tab], evaluate:()=>true},{title:'标题'}),/一份/);
  const session = {evaluate:(_,expr)=>expr.includes('.keys()') ? [{ok:true},{ok:true}] : 'sent'};
  assert.equal(await insertMarkdownSegments(session,1,[{type:'image'}],{initialImages:1}),2);
});

test('断线后复用原任务，确认同一标签及最后一次写入才继续', async () => {
  const {fillZhihuArticle,verifyCheckpoint} = await import('../server/browser/zhihu-article.mjs');
  const checkpoints = [{type:'image'}];
  const waits = [];
  let calls = 0;
  const result = await fillZhihuArticle({checkpoints}, {
    sleep:async ms=>waits.push(ms),
    async runAttempt(input, options) {
      if (++calls === 1) {
        options.onDispatch('original',1);
        throw Object.assign(new Error('本地 Chrome CDP 已断开'),{step:'images'});
      }
      assert.equal(input.resumeSegments,checkpoints);
      const session = {getTargetId:()=> 'original'};
      verifyCheckpoint(session,{offset:1},input.checkpoint);
      assert.throws(()=>verifyCheckpoint(session,{offset:0},input.checkpoint),/无法确认/);
      assert.throws(()=>verifyCheckpoint({getTargetId:()=> 'other'},{offset:1},input.checkpoint),/无法确认/);
      return 'ok';
    },
  });
  assert.equal(result,'ok');
  assert.deepEqual(waits,[5000]);
});

test('自动续填最多两次，正文变化、身份异常、封面阶段不重试', async () => {
  const {fillZhihuArticle} = await import('../server/browser/zhihu-article.mjs');
  for (const [step,message,expected] of [['images','第 18 张图片等待处理超时',3],['images','人工处理期间正文发生变化，请人工检查',1],['opening','账号身份不符',1],['cover','Runtime.evaluate 超时',1]]) {
    let calls = 0;
    await assert.rejects(fillZhihuArticle({checkpoints:[{}]}, {sleep:async()=>{},async runAttempt(input,options){
      calls++;
      options.onDispatch('original',1);
      throw Object.assign(new Error(message),{step});
    }}),{message});
    assert.equal(calls,expected);
  }
});

test('超限图跳过后继续写入图文，断线按剩余片段核对', async () => {
  const { imageSizeError, fillZhihuArticle } = await import('../server/browser/zhihu-article.mjs');
  for (const msg of ['图片过大', '图片大小不能超过 10MB', '图片宽度超过 8000 像素', '文件太大']) assert.match(msg,imageSizeError);
  assert.doesNotMatch('上传失败，请重试',imageSizeError);
  const img = {type:'image',data:'AA==',mime:'image/png'};
  const segments = [{type:'text',html:'前'},img,{type:'text',html:'后'},img];
  let n = 0;
  const session = {getTargetId:()=> 'tab', async evaluate(_,expr) {
    new Function('return '+expr);
    if (expr.includes('new ClipboardEvent')) { n++; return 'sent'; }
    if (expr.includes('function discardOversized')) {
      const state = blocks => ({getCurrentContent:()=>({getBlocksAsArray:()=>blocks})});
      const block = (type,text) => ({getType:()=>type,getText:()=>text});
      const first = block('unstyled','前');
      const before = state([first,block('unstyled','')]);
      const inst = {_latestEditorState:state([first,block('atomic',' ')]), update(value){this._latestEditorState=value;}};
      const run = new Function('document','return '+expr);
      const discard = () => run({querySelector:()=>({pubhubWatch:{before,inst,observer:{disconnect(){}}}})});
      assert.equal(discard(),true);
      assert.equal(inst._latestEditorState,before);
      inst._latestEditorState = state([first,block('unstyled','人工修改')]);
      assert.equal(discard(),false);
      return true;
    }
    if (expr.includes('oversized:') && n === 2) return {list:[{error:true}], oversized:true};
    if (expr.includes('.keys()')) return n === 4 ? [{ok:true}] : [];
    throw new Error('意外操作');
  }};
  await fillZhihuArticle({markdownSegments:segments,checkpoints:segments,imageCount:2}, {
    sleep:async()=>{}, async runAttempt(input, options) {
      if (!input.checkpoint) {
        assert.equal(await insertMarkdownSegments(session,1,input.markdownSegments,options),1);
        throw Object.assign(new Error('本地 Chrome CDP 已断开'),{step:'images'});
      }
      assert.equal(input.imageCount,1);
      assert.equal(input.checkpoint.offset,3);
      assert.deepEqual(input.resumeSegments, [segments[0],segments[2],img]);
    }
  });
  assert.equal(n,4);
  assert.equal(segments.length,4);
});

test('指定图片在生成续填片段前跳过，保留前后正文及其他 GIF，同名换图恢复上传', async t => {
  const {createHash} = await import('node:crypto');
  const root = mkdtempSync(join(tmpdir(),'pubhub-skip-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const article = {markdownPath:join(root,'文章.md')};
  writeFileSync(article.markdownPath,'前文\n\n![[1.gif]]\n\n中段\n\n![[2.gif]]\n\n结尾');
  writeFileSync(join(root,'1.gif'),'GIF89a1');
  writeFileSync(join(root,'2.gif'),'GIF89a2');
  const excluded = [createHash('sha256').update('GIF89a1').digest('hex')];
  const result = prepareZhihuMarkdown(article,root,excluded);
  assert.deepEqual(result.skipped,[1]);
  assert.equal(result.imageCount,1);
  assert.deepEqual(result.segments.map(s=>s.type),['text','text','image','text']);
  assert.match(result.segments.map(s=>s.html).join(''),/前文.*中段.*结尾/s);
  writeFileSync(join(root,'1.gif'),'GIF89a3');
  assert.equal(prepareZhihuMarkdown(article,root,excluded).imageCount,2);
});
