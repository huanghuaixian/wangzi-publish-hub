import { safeRaw } from '../credentials.mjs';

export const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export function randomDelay(random = Math.random) {
  return 3_000 + Math.floor(random() * 5_001);
}

export function createThrottledFetch(fetchImpl, sleepImpl = sleep, random = Math.random) {
  let first = true;
  return async (...args) => {
    if (!first) await sleepImpl(randomDelay(random));
    first = false;
    return fetchImpl(...args);
  };
}

export async function fetchJson(fetchImpl, url, options = {}, secrets = []) {
  const response = await fetchImpl(url, options);
  const text = await response.text();
  let payload;
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { malformed_response: true }; }
  if (!response.ok) {
    const error = new Error(`平台接口请求失败（HTTP ${response.status}）：${safeRaw(payload, secrets, 500)}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

export function nullableNumber(value) {
  if (value === '' || value == null || Number.isNaN(Number(value))) return null;
  return Number(value);
}

export function graphInsights(data) {
  const result = {};
  for (const item of data?.data || []) {
    const value = item.values?.[0]?.value ?? item.value;
    result[item.name] = nullableNumber(value);
  }
  return result;
}
