import { chmodSync, mkdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { hasActiveBrowserLock } from './account-lock.mjs';
export const FIRST_CDP_PORT = 9341;
export const FIRST_SHARED_CDP_PORT = 9401;
export const SHARED_BUSINESS_PORTS = Object.freeze({ ai_media: 9401, trade: 9402, drama: 9403 });
export const VALID_BROWSER_MODES = new Set(['shared', 'isolated']);
export const BROWSER_PROFILE_ACCOUNT_IDS = new Set(['ai-facebook-main']);
export function usesBrowserProfile(account) { return account.driver === 'browser' || BROWSER_PROFILE_ACCOUNT_IDS.has(account.id); }
export function isSharedProfilePath(path) { return basename(String(path || '')).startsWith('shared-'); }
export function getBrowserMode(db) { const mode = db.prepare("SELECT value FROM settings WHERE key='browser_mode'").get()?.value; return VALID_BROWSER_MODES.has(mode) ? mode : 'shared'; }
export function resolveBrowserProfiles(accounts, options = {}) {
  const root = resolve(options.root || process.cwd()), mode = options.mode || 'isolated';
  const selected = accounts.filter(usesBrowserProfile);
  const isolated = account => mode !== 'shared' || account.browser_group === 'isolated' || !account.business_id || !account.platform;
  const explicit = new Set(selected.filter(isolated).map(a => a.isolated_cdp_port ?? (isSharedProfilePath(a.chrome_profile) ? null : a.cdp_port)).filter(p => p != null).map(Number));
  const ports = new Map(), paths = new Map(), groups = new Map(); let next = options.firstPort || FIRST_CDP_PORT;
  return selected.map(account => {
    const shared = !isolated(account); let group, path, port;
    if (shared) {
      if (account.browser_group && !/^[A-Za-z0-9_-]{1,32}$/.test(account.browser_group)) throw new Error('浏览器分组名无效');
      group = `shared-${account.business_id}${account.browser_group ? `-${account.browser_group}` : ''}`;
      path = resolve(root, 'data/chrome-profiles', group);
      const existing = groups.get(group);
      if (existing) { if (existing.business !== account.business_id) throw new Error('浏览器共享违反业务线隔离'); if (existing.platforms.has(account.platform)) throw new Error('同一共享浏览器禁止包含同平台多个账号（请将其中账号设为 isolated 独立浏览器）'); existing.platforms.add(account.platform); port = existing.port; }
      else { port = !account.browser_group && SHARED_BUSINESS_PORTS[account.business_id] || FIRST_SHARED_CDP_PORT; while (explicit.has(port) || ports.has(port)) port++; groups.set(group, { business: account.business_id, platforms: new Set([account.platform]), port }); }
    } else {
      group = `isolated:${account.id}`;
      const original = account.isolated_chrome_profile ?? (isSharedProfilePath(account.chrome_profile) ? null : account.chrome_profile) ?? `data/chrome-profiles/${account.id}`;
      path = resolve(root, original);
      const requested = account.isolated_cdp_port ?? (isSharedProfilePath(account.chrome_profile) ? null : account.cdp_port);
      while (explicit.has(next) || ports.has(next)) next++;
      port = requested == null ? next++ : Number(requested);
    }
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`账号 ${account.id} 的 CDP 端口无效`);
    for (const [map, key, kind] of [[ports, port, '端口'], [paths, path, '目录']]) { const previous = map.get(key); if (previous && previous.group !== group) { if (previous.business !== account.business_id && (previous.shared || shared)) throw new Error('浏览器共享违反业务线隔离'); throw new Error(`浏览器账号${kind}冲突：${account.id} 与 ${previous.id} 都使用 ${key}`); } map.set(key, { group, id: account.id, business: account.business_id, shared }); }
    return { ...account, cdp_port: port, chrome_profile: path, browser_shared: shared, browser_group_key: group };
  });
}
export function ensureBrowserProfiles(accounts, options = {}) { const rows = resolveBrowserProfiles(accounts, options); for (const row of rows) { (options.mkdir || mkdirSync)(row.chrome_profile, { recursive: true, mode: 0o700 }); (options.chmod || chmodSync)(row.chrome_profile, 0o700); } return rows; }
export function applyBrowserProfiles(db, options = {}) { const accounts = db.prepare("SELECT * FROM accounts WHERE driver='browser' OR id='ai-facebook-main' ORDER BY id").all(); const opts = { ...options, mode: options.mode || getBrowserMode(db) }; const rows = options.createDirectories ? ensureBrowserProfiles(accounts, opts) : resolveBrowserProfiles(accounts, opts); const update = db.prepare('UPDATE accounts SET chrome_profile=?, cdp_port=? WHERE id=?'); for (const row of rows) update.run(row.chrome_profile, row.cdp_port, row.id); return rows; }
export function summarizeBrowserGroups(db, options = {}) { const groups = new Map(); for (const a of db.prepare("SELECT * FROM accounts WHERE driver='browser' OR id='ai-facebook-main' ORDER BY id").all()) { const shared = isSharedProfilePath(a.chrome_profile); const key = shared ? a.chrome_profile : `isolated:${a.id}`; if (!groups.has(key)) groups.set(key, { business_id: a.business_id, browser_group_key: key, browser_shared: shared, cdp_port: a.cdp_port, chrome_profile: a.chrome_profile, accounts: [] }); groups.get(key).accounts.push({ id: a.id, platform: a.platform, handle: a.handle }); } return [...groups.values()]; }
export function setBrowserMode(db, mode, options = {}) { if (!VALID_BROWSER_MODES.has(mode)) throw new Error('浏览器模式必须是 shared 或 isolated'); if (hasActiveBrowserLock(db)) throw new Error('当前有浏览器任务正在进行，请完成后再切换浏览器模式'); db.exec('SAVEPOINT browser_mode'); try { db.prepare("INSERT INTO settings(key,value) VALUES('browser_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(mode); applyBrowserProfiles(db, { root: options.root, createDirectories: Boolean(options.createDirectories), mode }); db.prepare("INSERT INTO logs(action,actor,detail) VALUES('browser.mode.updated','system',?)").run(JSON.stringify({mode})); db.exec('RELEASE browser_mode'); } catch (e) { db.exec('ROLLBACK TO browser_mode'); db.exec('RELEASE browser_mode'); throw e; } return { mode, groups: summarizeBrowserGroups(db, { mode }) }; }
