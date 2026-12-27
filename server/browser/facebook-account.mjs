import { acquireAccountLock, releaseAccountLock } from './account-lock.mjs';
import { openAccountSession } from './chrome.mjs';
import { identityUrl, LOGIN_URLS, readIdentity } from './identity.mjs';

export const FACEBOOK_BROWSER_ACCOUNT_ID = 'ai-facebook-main';

function settingKey(accountId) {
  return `facebook_browser_health:${accountId}`;
}

function targetAccount(db, accountId) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account || account.id !== FACEBOOK_BROWSER_ACCOUNT_ID || account.business_id !== 'ai_media'
      || account.platform !== 'facebook' || account.driver !== 'api') {
    throw new Error('只支持 ai-facebook-main 的 Facebook 浏览器操作');
  }
  if (!account.chrome_profile || !Number.isInteger(Number(account.cdp_port))) throw new Error('Facebook 浏览器资料未分配');
  return account;
}

export function facebookBrowserHealth(db, accountId = FACEBOOK_BROWSER_ACCOUNT_ID) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(settingKey(accountId));
  if (!row) return { status: 'not_checked', identity: null, checked_at: null };
  try {
    const value = JSON.parse(row.value);
    return value && typeof value === 'object' ? value : { status: 'not_checked', identity: null, checked_at: null };
  } catch {
    return { status: 'not_checked', identity: null, checked_at: null };
  }
}

export function saveFacebookBrowserHealth(db, accountId, result) {
  const value = { ...result, checked_at: result.checked_at || new Date().toISOString() };
  db.prepare(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`)
    .run(settingKey(accountId), JSON.stringify(value));
  return value;
}

export async function facebookBrowserAccountAction(db, accountId = FACEBOOK_BROWSER_ACCOUNT_ID, options = {}) {
  const account = targetAccount(db, accountId);
  acquireAccountLock(db, accountId);
  let session = null;
  let tabId = null;
  try {
    session = await (options.sessionFactory || openAccountSession)(account, options.chromeOptions);
    if (options.login) {
      tabId = await session.open(LOGIN_URLS.facebook, true);
      return { accountId, tabId, status: 'login_opened' };
    }
    tabId = await session.open(identityUrl('facebook'), false);
    const identity = await (options.readIdentity || readIdentity)(session, 'facebook', tabId, {
      timeoutMs: options.identityTimeoutMs ?? 45_000,
      intervalMs: options.identityPollMs ?? 500,
      sleep: options.sleep,
    });
    const status = !identity?.id ? 'needs_login'
      : !account.remote_id ? 'unbound'
        : String(identity.id) === String(account.remote_id) ? 'configured' : 'identity_mismatch';
    const message = status === 'configured' ? '浏览器已登录，主页身份与 API 绑定一致'
      : status === 'identity_mismatch' ? '浏览器主页 ID 与 API 已绑定主页不一致'
        : status === 'unbound' ? 'API 主页尚未绑定，浏览器身份只读结果不用于绑定'
          : '浏览器页面未读取到主页身份，请先登录';
    const health = saveFacebookBrowserHealth(db, accountId, { status, identity: identity || null, message });
    return { accountId, tabId, ...health };
  } finally {
    if (!options.login && tabId != null) await session?.closeTab?.(tabId).catch(() => {});
    session?.close?.();
    releaseAccountLock(accountId);
  }
}
