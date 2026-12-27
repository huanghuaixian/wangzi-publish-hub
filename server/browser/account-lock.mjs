import { resolve } from 'node:path';
import { PLATFORM_NAMES } from './chrome.mjs';
const accountLocks = new Map();
function label(account) { return `${PLATFORM_NAMES[account.platform] || account.platform} · ${account.handle || account.id}`; }
function keys(account) { return [account.cdp_port != null ? `port:${account.cdp_port}` : null, account.chrome_profile ? `profile:${resolve(account.chrome_profile)}` : null].filter(Boolean); }
function busy(account) { throw new Error(`当前共享浏览器正忙（正在处理「${label(account)}」），请等待完成后再操作`); }
export function acquireAccountLock(db, accountId, options = {}) {
  if (accountLocks.has(accountId)) throw new Error('该账号已有填写任务进行中');
  const account = db.prepare('SELECT id,business_id,platform,handle,chrome_profile,cdp_port FROM accounts WHERE id=?').get(accountId);
  if (!account) throw new Error('浏览器账号不存在');
  const instanceKeys = keys(account);
  for (const owner of accountLocks.values()) if (keys(owner).some(key => instanceKeys.includes(key))) busy(owner);
  const active = db.prepare(`SELECT DISTINCT a.id,a.platform,a.handle,a.chrome_profile,a.cdp_port FROM accounts a WHERE EXISTS(SELECT 1 FROM jobs j WHERE j.account_id=a.id AND j.state='uploading') OR EXISTS(SELECT 1 FROM article_fill_tasks t WHERE t.account_id=a.id AND t.state='uploading') OR EXISTS(SELECT 1 FROM short_post_fill_tasks t WHERE t.account_id=a.id AND t.state='uploading')`).all();
  for (const owner of active) {
    if (owner.id === accountId) throw new Error('该账号已有填写任务进行中');
    if (keys(owner).some(key => instanceKeys.includes(key))) busy(owner);
  }
  accountLocks.set(accountId, { ...account, action: options.action });
}
export function releaseAccountLock(accountId) { accountLocks.delete(accountId); }
export function hasActiveBrowserLock(db) {
  return accountLocks.size > 0 || Boolean(db.prepare(`
    SELECT EXISTS(
      SELECT 1 FROM jobs j JOIN accounts a ON a.id = j.account_id
      WHERE j.state = 'uploading' AND (a.driver = 'browser' OR a.id = 'ai-facebook-main')
    ) OR EXISTS(
      SELECT 1 FROM article_fill_tasks WHERE state = 'uploading'
    ) OR EXISTS(SELECT 1 FROM short_post_fill_tasks WHERE state='uploading') AS active
  `).get().active);
}
export function resetAccountLocksForTests() { accountLocks.clear(); }
