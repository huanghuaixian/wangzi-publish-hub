import { createHmac } from 'node:crypto';
import { readKeychainCredential, writeKeychainCredential } from './credentials.mjs';

export const WEEKLY_WEBHOOK_REF = 'pubhub-feishu/weekly-webhook';
export const WEEKLY_SIGNING_REF = 'pubhub-feishu/weekly-signing-secret';

function readSetting(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'weekly_notification'").get();
  if (!row) return { enabled: false, webhook_ref: null, signing_ref: null };
  try {
    const value = JSON.parse(row.value);
    return {
      enabled: Boolean(value.enabled && value.webhook_ref),
      webhook_ref: value.webhook_ref || null,
      signing_ref: value.signing_ref || null,
    };
  } catch {
    return { enabled: false, webhook_ref: null, signing_ref: null };
  }
}

export function weeklyNotificationSettings(db) {
  const settings = readSetting(db);
  return {
    enabled: settings.enabled,
    configured: Boolean(settings.webhook_ref),
    signing_configured: Boolean(settings.signing_ref),
    webhook_ref: settings.webhook_ref,
    signing_ref: settings.signing_ref,
  };
}

export function configureWeeklyNotification(db, input, { writer = writeKeychainCredential, now = new Date() } = {}) {
  const current = readSetting(db);
  let webhookRef = current.webhook_ref;
  let signingRef = current.signing_ref;
  if (input.webhook) {
    const value = String(input.webhook).trim();
    let parsed;
    try { parsed = new URL(value); } catch { throw new Error('飞书 webhook 格式无效'); }
    // 只接受飞书 / Lark 官方机器人地址，防止把周报发到别处。
    if (parsed.protocol !== 'https:' || !['open.feishu.cn', 'open.larksuite.com'].includes(parsed.hostname) || !parsed.pathname.startsWith('/open-apis/bot/')) {
      throw new Error('只接受飞书群机器人 webhook（https://open.feishu.cn/open-apis/bot/...）');
    }
    writer(WEEKLY_WEBHOOK_REF, value);
    webhookRef = WEEKLY_WEBHOOK_REF;
  }
  if (input.signing_secret) {
    writer(WEEKLY_SIGNING_REF, String(input.signing_secret));
    signingRef = WEEKLY_SIGNING_REF;
  }
  if (!webhookRef && input.enabled) throw new Error('请先配置飞书 webhook');
  const value = { enabled: Boolean(input.enabled && webhookRef), webhook_ref: webhookRef, signing_ref: signingRef };
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('weekly_notification', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(JSON.stringify(value), now.toISOString());
  return weeklyNotificationSettings(db);
}

function metricText(value) {
  return value == null ? '–' : Number(value).toLocaleString('zh-CN');
}

export function buildWeeklyFeishuCard(report, { localUrl = 'http://127.0.0.1:3300/' } = {}) {
  const payload = report.payload;
  const lines = [
    `发布 ${payload.published.videos} 条 · ${payload.published.platform_posts} 平台次`,
    `新增浏览 ${metricText(payload.metrics.views)} · 新增互动 ${metricText(payload.metrics.interactions)}`,
    `互动率 ${payload.metrics.interaction_rate == null ? '–' : `${(payload.metrics.interaction_rate * 100).toFixed(1)}%`} · 粉丝净增 ${metricText(payload.followers.net)}`,
    `缺数据 ${payload.metrics.missing_posts} 条 · 缺粉丝快照 ${payload.followers.missing_accounts} 个账号`,
  ];
  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { template: 'blue', title: { tag: 'plain_text', content: `内容周报 ${payload.week_start} 至 ${payload.week_end}` } },
      elements: [
        { tag: 'div', text: { tag: 'lark_md', content: lines.join('\n') } },
        { tag: 'hr' },
        { tag: 'div', text: { tag: 'lark_md', content: report.findings.length ? report.findings.map((item) => `• ${item}`).join('\n') : '本周暂无规则发现' } },
        { tag: 'note', elements: [{ tag: 'plain_text', content: `在本机工作台打开周报：${localUrl.replace(/\?.*$/, '')}#/weekly?report=${report.id}` }] },
      ],
    },
  };
}

function signedWebhook(webhook, secret, now) {
  if (!secret) return webhook;
  const timestamp = Math.floor(now.getTime() / 1000);
  const sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
  const url = new URL(webhook);
  url.searchParams.set('timestamp', String(timestamp));
  url.searchParams.set('sign', sign);
  return url.toString();
}

export async function sendWeeklyReportToFeishu(db, report, {
  fetchImpl = fetch,
  readCredential = readKeychainCredential,
  now = new Date(),
  localUrl,
} = {}) {
  const settings = readSetting(db);
  if (!settings.enabled || !settings.webhook_ref) throw new Error('飞书通知尚未配置');
  const webhook = await readCredential(settings.webhook_ref);
  const signingSecret = settings.signing_ref ? await readCredential(settings.signing_ref) : null;
  const card = buildWeeklyFeishuCard(report, { localUrl });
  let response;
  try {
    response = await fetchImpl(signedWebhook(webhook, signingSecret, now), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(card),
    });
    if (!response.ok) throw new Error(`飞书返回 ${response.status}`);
    const result = await response.json().catch(() => ({}));
    if (result.code != null && result.code !== 0) throw new Error(result.msg || '飞书发送失败');
    db.prepare(`INSERT INTO logs (business_id, action, actor, detail, demo)
      VALUES (?, 'weekly.feishu.sent', 'local-user', ?, ?)`)
      .run(report.business_id === 'all' ? null : report.business_id, JSON.stringify({ reportId: report.id, status: 'sent' }), report.demo);
    return { sent: true };
  } catch (error) {
    db.prepare(`INSERT INTO logs (business_id, action, actor, detail, demo)
      VALUES (?, 'weekly.feishu.failed', 'local-user', ?, ?)`)
      .run(report.business_id === 'all' ? null : report.business_id, JSON.stringify({ reportId: report.id, status: 'failed', message: '飞书发送失败' }), report.demo);
    throw error;
  }
}
