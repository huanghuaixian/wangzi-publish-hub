import { spawnSync } from 'node:child_process';

export function parseCredentialRef(reference) {
  const value = String(reference || '');
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) throw new Error('凭据引用格式必须为 service/account');
  return { service: value.slice(0, slash), account: value.slice(slash + 1) };
}

export function readKeychainCredential(reference, runner = spawnSync) {
  const { service, account } = parseCredentialRef(reference);
  const result = runner('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) throw new Error('需重新授权');
  const value = String(result.stdout || '').trim();
  if (!value) throw new Error('需重新授权');
  return value;
}

export function writeKeychainCredential(reference, value, runner = spawnSync) {
  const { service, account } = parseCredentialRef(reference);
  const secret = String(value || '').trim();
  if (!secret) throw new Error('凭据不能为空');
  const result = runner('/usr/bin/security', ['add-generic-password', '-U', '-s', service, '-a', account, '-w', secret], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0) throw new Error('无法保存到 macOS 钥匙串');
  return { service, account };
}

export function redactSecrets(value, secrets = []) {
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const secret of secrets.filter(Boolean)) text = text.split(String(secret)).join('[REDACTED]');
  text = text.replace(/([?&](?:access_token|token|key)=)[^&\s]+/gi, '$1[REDACTED]');
  text = text.replace(/"(?:access_token|refresh_token|client_secret|token)"\s*:\s*"[^"]*"/gi, '"credential":"[REDACTED]"');
  return text;
}

export function safeRaw(value, secrets = [], maxLength = 12_000) {
  const redacted = redactSecrets(value, secrets);
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}…` : redacted;
}
