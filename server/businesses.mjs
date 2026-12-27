import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const BUSINESS_IDS = new Set(['ai_media', 'trade', 'drama']);

export function assertBusinessId(id) {
  if (!BUSINESS_IDS.has(id)) throw new Error(`未知业务线：${id}`);
}

export function validateJobIsolation(db, { projectId, accountId, assetId }) {
  const project = db.prepare('SELECT business_id FROM projects WHERE id = ?').get(projectId);
  const account = db.prepare('SELECT business_id FROM accounts WHERE id = ?').get(accountId);
  const asset = db.prepare('SELECT business_id, sha256 FROM assets WHERE id = ?').get(assetId);
  if (!project || !account || !asset) throw new Error('项目、账号或素材不存在');
  if (project.business_id !== account.business_id || asset.business_id !== account.business_id) {
    throw new Error('账号、项目与素材必须属于同一业务线');
  }
  if (account.business_id === 'trade') {
    const blocked = db.prepare('SELECT 1 FROM blocked_hashes WHERE sha256 = ?').get(asset.sha256);
    if (blocked) throw new Error('外贸账号禁止使用短剧黑名单素材');
  }
  return true;
}

export function insertJob(db, input) {
  validateJobIsolation(db, input);
  const result = db.prepare(`
    INSERT INTO jobs (project_id, account_id, asset_id, asset_version_id, copy_snapshot, copy_json, scheduled_at, state, demo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.projectId,
    input.accountId,
    input.assetId,
    input.assetVersionId ?? null,
    input.copySnapshot ?? null,
    input.copyJson == null ? null : JSON.stringify(input.copyJson),
    input.scheduledAt ?? null,
    input.state ?? 'draft',
    input.demo ? 1 : 0,
  );
  return Number(result.lastInsertRowid);
}

export function loadAccountsConfig(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function resolveAccountsPath(root = process.cwd()) {
  const local = resolve(root, 'config/accounts.local.json');
  return existsSync(local) ? local : resolve(root, 'config/accounts.example.json');
}

export function applyFacebookCredentialOverride(accounts, reference) {
  if (typeof reference !== 'string' || !/^[^/]+\/[^/]+$/.test(reference)) throw new Error('Facebook 凭据引用无效');
  return accounts.map(account => account.id === 'ai-facebook-main' ? { ...account, credential_ref: reference } : account);
}

export function syncAccounts(db, path = resolveAccountsPath()) {
  const examplePath = resolve(process.cwd(), 'config/accounts.example.json');
  const configured = loadAccountsConfig(path);
  let accounts = configured;
  if (resolve(path) !== examplePath && existsSync(examplePath)) {
    const defaults = loadAccountsConfig(examplePath);
    const byId = new Map(defaults.map((account) => [account.id, account]));
    for (const account of configured) {
      const obsoleteP4Placeholder = (account.id === 'ai-wechat-main' && account.driver === 'api' && account.remote_id === 'demo-ai-wechat')
        || (account.id === 'trade-tiktok-main' && String(account.remote_id || '').startsWith('demo-'))
        || (account.id === 'trade-linkedin-main' && account.driver === 'relay' && String(account.remote_id || '').startsWith('demo-'));
      if (!obsoleteP4Placeholder) byId.set(account.id, account);
    }
    accounts = [...byId.values()];
  }
  // 本机显式配置的非秘密凭据引用，令牌仍由钥匙串管理。
  const facebookOverride = resolve(process.cwd(), 'data/ai-facebook-credential.json');
  const databasePath = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (databasePath && resolve(databasePath) === resolve(process.cwd(), 'data/publish-hub.sqlite3') && resolve(path) === resolve(resolveAccountsPath()) && existsSync(facebookOverride)) {
    const reference = JSON.parse(readFileSync(facebookOverride, 'utf8')).credential_ref;
    accounts = applyFacebookCredentialOverride(accounts, reference);
  }
  const statement = db.prepare(`
    INSERT INTO accounts (
      id, business_id, platform, handle, remote_id, driver, credential_ref,
      chrome_profile, cdp_port, browser_group, isolated_chrome_profile, isolated_cdp_port, status, login_required, credential_expires_at, demo
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      business_id = excluded.business_id,
      platform = excluded.platform,
      handle = excluded.handle,
      -- 远端 ID 一旦由人工确认绑定（或配置写明）就保留：配置里为空时不清掉已绑定的身份
      remote_id = COALESCE(excluded.remote_id, accounts.remote_id),
      driver = excluded.driver,
      credential_ref = excluded.credential_ref,
      chrome_profile = excluded.chrome_profile,
      cdp_port = excluded.cdp_port,
      browser_group = excluded.browser_group,
      isolated_chrome_profile = COALESCE(excluded.isolated_chrome_profile, accounts.isolated_chrome_profile),
      isolated_cdp_port = COALESCE(excluded.isolated_cdp_port, accounts.isolated_cdp_port),
      -- 登录/授权状态是运行时体检结果，重启时不用配置里的初始值覆盖
      status = CASE WHEN accounts.driver <> excluded.driver OR COALESCE(accounts.credential_ref,'') <> COALESCE(excluded.credential_ref,'') THEN excluded.status ELSE accounts.status END,
      login_required = CASE WHEN accounts.driver <> excluded.driver THEN excluded.login_required ELSE accounts.login_required END,
      credential_expires_at = COALESCE(excluded.credential_expires_at, accounts.credential_expires_at),
      demo = excluded.demo
  `);
  for (const configuredAccount of accounts) {
    let account = configuredAccount;
    assertBusinessId(account.business_id);
    const existing = db.prepare('SELECT business_id FROM accounts WHERE id=?').get(account.id);
    const referenced = existing && existing.business_id !== account.business_id && db.prepare(`SELECT
      EXISTS(SELECT 1 FROM jobs WHERE account_id=?) OR EXISTS(SELECT 1 FROM posts WHERE account_id=?) AS used`).get(account.id, account.id).used;
    if (referenced) {
      const requestedBusiness = account.business_id;
      account = { ...account, business_id: existing.business_id };
      console.error(`账号 ${account.id} 已有任务或发布记录，拒绝把业务线从 ${existing.business_id} 改为 ${requestedBusiness}`);
      db.prepare(`INSERT INTO logs(business_id,action,actor,detail) VALUES(?,'account.business-change-rejected','system',?)`)
        .run(existing.business_id, JSON.stringify({ accountId: account.id, from: existing.business_id, requested: requestedBusiness }));
    }
    statement.run(
      account.id,
      account.business_id,
      account.platform,
      account.handle,
      account.remote_id || null,
      account.driver,
      account.credential_ref ?? null,
      account.chrome_profile ?? null,
      account.cdp_port ?? null,
      account.browser_group ?? null,
      account.chrome_profile ?? null,
      account.cdp_port ?? null,
      account.status ?? 'configured',
      account.login_required ? 1 : 0,
      account.credential_expires_at ?? null,
      account.demo ? 1 : 0,
    );
  }
  return accounts.length;
}
