import { installChromeShim } from './shim.mjs';

const VENDOR = new Set(['douyin', 'bilibili', 'xhs', 'channels', 'youtube', 'x', 'instagram']);
const CUSTOM = new Set(['tiktok', 'linkedin', 'threads', 'pinterest', 'wechat_mp', 'zhihu', 'facebook', 'csdn']);
const SUPPORTED = new Set([...VENDOR, ...CUSTOM]);
const cache = new Map();

export async function loadAdapter(platform) {
  if (!SUPPORTED.has(platform)) throw new Error(`不支持浏览器平台：${platform}`);
  installChromeShim();
  if (!cache.has(platform)) {
    const path = ['x', 'douyin', 'xhs', 'channels', 'youtube'].includes(platform) ? `./adapters/${platform}.mjs` : VENDOR.has(platform)
      ? `../../vendor/maitian-publisher/lib/platforms/${platform}.js`
      : `./adapters/${platform}.mjs`;
    cache.set(platform, import(path).then((module) => module.default));
  }
  return cache.get(platform);
}

export async function loadBjTime() {
  installChromeShim();
  return (await import('../../vendor/maitian-publisher/lib/platforms/common.js')).bjTime;
}

export const BROWSER_PLATFORMS = SUPPORTED;
