import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { syncAccounts } from '../server/businesses.mjs';
import { healthCheckAccount } from '../server/browser/fill.mjs';
import { confirmIdentityBinding } from '../server/browser/identity.mjs';

test('CSDN 账号通过独立会话读取身份，需确认后绑定', async t => {
  const dir=mkdtempSync(join(tmpdir(),'pubhub-csdn-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=openDatabase(join(dir,'test.sqlite')); t.after(()=>db.close());
  syncAccounts(db,resolve('config/accounts.example.json'));
  const urls=[];
  const session={async open(url){urls.push(url);return urls.length},async evaluate(_tab,expr){if(expr.includes('readyState'))return true;if(expr.includes('mp_blog/manage/article'))return {id:'test_user',name:'test_user'};return null},async closeTab(){},close(){}};
  const result=await healthCheckAccount(db,'ai-csdn-main',{sessionFactory:async()=>session,sleep:async()=>{}});
  assert.equal(result.identity.id,'test_user'); assert.equal(result.needsConfirmation,true);
  assert.equal(db.prepare('SELECT remote_id FROM accounts WHERE id=?').get('ai-csdn-main').remote_id,null);
  assert.throws(()=>confirmIdentityBinding(db,'ai-csdn-main','wrong'),/待确认身份/);
  assert.equal(confirmIdentityBinding(db,'ai-csdn-main','test_user').remote_id,'test_user');
  assert.ok(urls.every(url=>url.startsWith('https://editor.csdn.net/')));
});

test('账号页面允许未绑定浏览器账号体检和确认', () => {
  const source=readFileSync(resolve('src/pages/SettingsAccountsPages.tsx'),'utf8');
  assert.match(source,/\(browser \|\| !notConnected\).*checkAccount/);
  assert.match(source,/!account\.remote_id && account\.identity_candidate && <button[^>]*onClick=\{\(\) => bindAccount/);
});

test('重复体检复用同一检查，完成后锁能释放', async t => {
  const dir=mkdtempSync(join(tmpdir(),'pubhub-csdn-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=openDatabase(join(dir,'test.sqlite')); t.after(()=>db.close()); syncAccounts(db,resolve('config/accounts.example.json'));
  let openCount=0, release; const gate=new Promise(r=>{release=r});
  const session={async open(){openCount++;await gate;return openCount},async evaluate(_tab,expr){return expr.includes('readyState')?true:{id:'test_user',name:'test_user'}},async closeTab(){},close(){}};
  const opts={sessionFactory:async()=>session,sleep:async()=>{}};
  const first=healthCheckAccount(db,'ai-csdn-main',opts), second=healthCheckAccount(db,'ai-csdn-main',opts);
  release(); const [a,b]=await Promise.all([first,second]);
  assert.equal(a.identity.id,'test_user'); assert.deepEqual(a,b); assert.equal(openCount,2);
  await healthCheckAccount(db,'ai-csdn-main',opts); assert.equal(openCount,4);
});

test('CSDN 页面未识别身份时不误报登录失效', async t => {
  const dir=mkdtempSync(join(tmpdir(),'pubhub-csdn-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const db=openDatabase(join(dir,'test.sqlite')); t.after(()=>db.close()); syncAccounts(db,resolve('config/accounts.example.json'));
  db.prepare("UPDATE accounts SET status='configured',login_required=0 WHERE id='ai-csdn-main'").run();
  const session={async open(){return 1},async evaluate(_tab,expr){if(expr.includes('readyState'))return true;if(expr.includes('location.href'))return {url:'https://editor.csdn.net/md/',login:false};return null},async closeTab(){},close(){}};
  const result=await healthCheckAccount(db,'ai-csdn-main',{sessionFactory:async()=>session,readIdentity:async()=>null,sleep:async()=>{}});
  assert.equal(result.status,'identity_unrecognized');
  assert.equal(db.prepare("SELECT status FROM accounts WHERE id='ai-csdn-main'").get().status,'configured');
});

test('编辑器缺少用户名时用首页头像区的个人博客链接生成绑定候选', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pubhub-csdn-'));
  const db = openDatabase(join(dir, 'test.sqlite'));
  t.after(() => { db.close(); rmSync(dir, {recursive:true, force:true}); });
  syncAccounts(db, resolve('config/accounts.example.json'));
  const { readIdentity } = await import('../server/browser/identity.mjs');
  const session = {
    async open(url) { return url; },
    async evaluate(url, expr) {
      if (expr.includes('readyState')) return true;
      const location = new URL(url);
      const document = { querySelectorAll(selector) {
        return location.hostname === 'www.csdn.net' && selector.includes('#csdn-toolbar')
          ? [{href:'https://blog.csdn.net/example_user/'}] : [];
      }};
      return Function('document', 'location', 'return ' + expr)(document, location);
    },
    async closeTab() {}, close() {}
  };
  const result = await healthCheckAccount(db, 'ai-csdn-main', {
    sessionFactory:async () => session,
    readIdentity:(...args) => readIdentity(...args, {timeoutMs:0})
  });
  assert.equal(result.identity.id, 'example_user');
  assert.equal(result.needsConfirmation, true);
});
