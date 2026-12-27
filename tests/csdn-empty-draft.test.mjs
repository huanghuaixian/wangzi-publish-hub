import test from 'node:test';
import assert from 'node:assert/strict';
import { selectCsdnDraft, draftId, imageLinks } from '../server/csdn-article.mjs';
const page = (body = '', title = '【无标题】', url = 'https://editor.csdn.net/md/') => ({url,title,body,hasMedia:false});
function browser(pages, fresh) {
  const log=[];
  return { log, tabs:async()=>pages.map((p,id)=>({id:id+1,url:p.url})),
    async open(){pages.push({...fresh});return pages.length}, async focus(id){this.focused=id},
    async evaluate(id,expr){if(expr.startsWith('!!'))return true;if(expr.includes('getBoundingClientRect'))return {x:1,y:1};return {...pages[id-1]}},
    async command(id,method,p){log.push([method,p]);if(p.key==='Backspace' && p.type==='keyDown')pages[id-1].body=''} };
}
test('分类空白、模板、同篇和其他草稿', async()=>{
  const {classifyCsdnDraft:c}=await import('../server/csdn-article.mjs');
  assert.equal(c(page('', '')),'blank'); assert.equal(c(page()),'blank');
  assert.equal(c(page('欢迎使用Markdown编辑器')),'default_template');
  assert.equal(c(page('正文','标题'),{expectedTitle:'标题'}),'same_article');
  assert.equal(c(page('正文','其他','https://editor.csdn.net/md/123'),{recordedDraftId:'123'}),'same_article');
  assert.equal(c(page('正文')),'existing_other');
});
test('优先使用空白编辑器',async()=>{assert.equal(await selectCsdnDraft(browser([page('旧稿'),page()],page())),2)});
test('默认模板清空后使用',async()=>{const b=browser([],page('欢迎使用Markdown编辑器'));assert.equal(await selectCsdnDraft(b),1);assert.ok(b.log.some(x=>x[1].key==='Backspace'))});
test('保护同篇和他篇草稿',async()=>{await assert.rejects(selectCsdnDraft(browser([],page('内容','标题')),{expectedTitle:'标题'}),/同篇/);await assert.rejects(selectCsdnDraft(browser([],page('旧稿'))),/保留现有草稿/)});
test('两种草稿地址解析',()=>{assert.equal(draftId('https://editor.csdn.net/md/?articleId=123'),'123');assert.equal(draftId('https://editor.csdn.net/md/456'),'456');assert.equal(draftId('https://other.test/md/456'),null)});
test('图片解析保留顺序、片段与描述',()=>{const a=imageLinks('![图](https://i-blog.csdnimg.cn/a.png#pic_center)\n![x](https://i-blog.csdnimg.cn/b.jpg?q=1)');assert.deepEqual(a.map(x=>x.url),['https://i-blog.csdnimg.cn/a.png#pic_center','https://i-blog.csdnimg.cn/b.jpg?q=1'])});
test('重开验收要求标题、正文、图片顺序及加载状态全部正确', async()=>{
  const {verifyDraft}=await import('../server/csdn-article.mjs');
  const images=[{csdn_url:'https://i-blog.csdnimg.cn/a#pic_center'},{csdn_url:'https://i-blog.csdnimg.cn/b'}];
  const snapshot={url:'https://editor.csdn.net/md?articleId=123',title:'标题',body:'正文\n段落',images:[{url:'https://i-blog.csdnimg.cn/a',loaded:true},{url:'https://i-blog.csdnimg.cn/b',loaded:true}]};
  assert.equal(verifyDraft(snapshot,'正文\n段落','标题','123',images),true);
  assert.equal(verifyDraft({...snapshot,title:'其他'},'正文\n段落','标题','123',images),false);
  assert.equal(verifyDraft({...snapshot,body:'正文'},'正文\n段落','标题','123',images),false);
  assert.equal(verifyDraft({...snapshot,images:[...snapshot.images].reverse()},'正文\n段落','标题','123',images),false);
  assert.equal(verifyDraft({...snapshot,images:[snapshot.images[0],{...snapshot.images[1],loaded:false}]},'正文\n段落','标题','123',images),false);
});
