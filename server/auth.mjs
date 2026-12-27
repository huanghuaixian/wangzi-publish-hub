import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_AUTH_PATH = resolve('data/config.local.json');

export function getOrCreateLocalKey(path = DEFAULT_AUTH_PATH) {
  if (existsSync(path)) {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (!config.localKey || typeof config.localKey !== 'string') throw new Error('本地口令配置无效');
    return config.localKey;
  }
  mkdirSync(dirname(path), { recursive: true });
  const localKey = randomBytes(24).toString('base64url');
  writeFileSync(path, `${JSON.stringify({ localKey }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(path, 0o600);
  return localKey;
}

function equalSecret(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function requestKey(requestUrl, headers = {}) {
  const authorization = headers.authorization || headers.Authorization || '';
  if (authorization.startsWith('Bearer ')) return authorization.slice(7);
  const url = new URL(requestUrl, 'http://127.0.0.1');
  return url.searchParams.get('key') || '';
}

export function isAuthorized(requestUrl, headers, expectedKey) {
  return equalSecret(requestKey(requestUrl, headers), expectedKey);
}
