import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { installChromeShim, withChromeClient } from './shim.mjs';

export const CHROME_BINARY = process.env.PUBHUB_CHROME_BINARY || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// 平台网页按浏览器时区显示和解读时间；默认以 Asia/Shanghai 启动平台 Chrome，可通过 PUBHUB_TIMEZONE 覆盖。
export const PLATFORM_TIMEZONE = process.env.PUBHUB_TIMEZONE || 'Asia/Shanghai';

export const PLATFORM_NAMES = Object.freeze({
  douyin: '抖音', bilibili: 'B站', xhs: '小红书', channels: '视频号', wechat_mp: '公众号',
  youtube: 'YouTube', facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', x: 'X',
  linkedin: 'LinkedIn', threads: 'Threads', pinterest: 'Pinterest', zhihu: '知乎', csdn: 'CSDN', unknown: '未知平台',
});

export function chromeProfileDisplayName(account) {
  const match = basename(String(account?.chrome_profile || '')).match(/^shared-([a-z_]+)(?:-(.+))?$/i);
  if (account?.browser_shared || match) {
    const business = ({ ai_media: 'AI自媒体', trade: '外贸', drama: '短剧' })[account?.business_id || match?.[1]] || account?.business_id || match?.[1];
    const sub = match?.[2];
    return `${business} · ${sub ? `${sub} 浏览器` : '统一浏览器'}`;
  }
  const platform = PLATFORM_NAMES[account?.platform] || String(account?.platform || '').trim() || '未知平台';
  const handle = String(account?.handle || '').trim();
  const remoteId = String(account?.remote_id || '').trim();
  const candidate = String(account?.identity_candidate || '').trim();
  const candidateName = String(account?.identity_candidate_name || '').trim();
  const boundName = remoteId && remoteId === candidate && candidateName
    // 体检读不到昵称时会存「B站 UID 123」这类占位，不是昵称，不用于浏览器名称
    && !/\bUID\s*\d+$/i.test(candidateName)
    ? candidateName.replace(/\s*（[^（）]*）\s*$/, '').trim()
    : '';
  const name = boundName || handle;
  return name ? `${platform} · ${name}` : platform;
}

function updateJsonFile(path, label, update, log) {
  let parsed;
  let mode;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
    mode = statSync(path).mode;
  } catch (error) {
    log(`Chrome 资料名称未写入 ${label}：${error instanceof SyntaxError ? 'JSON 损坏' : '文件不存在或不可读'}`);
    return false;
  }
  const temporary = join(dirname(path), `.${basename(path)}.pubhub-${process.pid}-${randomUUID()}.tmp`);
  try {
    update(parsed);
    writeFileSync(temporary, `${JSON.stringify(parsed)}\n`, { encoding: 'utf8', mode });
    renameSync(temporary, path);
    return true;
  } catch {
    try { unlinkSync(temporary); } catch { /* 临时文件可能尚未创建 */ }
    log(`Chrome 资料名称未写入 ${label}：写入失败`);
    return false;
  }
}

export function updateChromeProfileName(account, options = {}) {
  const log = options.log || ((message) => console.warn(message));
  const displayName = chromeProfileDisplayName(account);
  const updated = [];
  const localState = join(account.chrome_profile, 'Local State');
  if (updateJsonFile(localState, 'Local State', (value) => {
    value.profile ||= {};
    value.profile.info_cache ||= {};
    value.profile.info_cache.Default ||= {};
    value.profile.info_cache.Default.name = displayName;
    value.profile.info_cache.Default.is_using_default_name = false;
  }, log)) updated.push('Local State');
  const preferences = join(account.chrome_profile, 'Default', 'Preferences');
  if (updateJsonFile(preferences, 'Preferences', (value) => {
    value.profile ||= {};
    value.profile.name = displayName;
  }, log)) updated.push('Preferences');
  return { displayName, updated };
}

export function chromeArguments(account) {
  if (!account?.chrome_profile || !Number.isInteger(Number(account.cdp_port))) throw new Error('浏览器账号缺少登录目录或 CDP 端口');
  return [
    `--user-data-dir=${account.chrome_profile}`,
    `--remote-debugging-port=${Number(account.cdp_port)}`,
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
  ];
}

function localVersionUrl(port) {
  return `http://127.0.0.1:${port}/json/version`;
}

async function readVersion(port, fetchImpl = fetch) {
  const response = await fetchImpl(localVersionUrl(port), { signal: AbortSignal.timeout(1500), redirect: 'error' });
  if (!response.ok) throw new Error('本地 Chrome 调试端口不可用');
  const value = await response.json();
  const endpoint = new URL(value.webSocketDebuggerUrl);
  if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || Number(endpoint.port) !== Number(port)
      || endpoint.username || endpoint.password || !endpoint.pathname.startsWith('/devtools/browser/')) {
    throw new Error('Chrome 返回了非 127.0.0.1 的调试地址');
  }
  return { ...value, endpoint: endpoint.href };
}

export async function launchOrReuseChrome(account, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  try {
    const version = await readVersion(account.cdp_port, fetchImpl);
    return { reused: true, version };
  } catch (error) {
    if (options.reuseOnly) throw error;
  }
  (options.mkdir || mkdirSync)(account.chrome_profile, { recursive: true, mode: 0o700 });
  (options.chmod || chmodSync)(account.chrome_profile, 0o700);
  updateChromeProfileName(account, { log: options.log });
  const args = chromeArguments(account);
  const child = (options.spawn || spawn)(options.binary || CHROME_BINARY, args, { detached: true, stdio: 'ignore', env: { ...process.env, TZ: PLATFORM_TIMEZONE } });
  let launchError = null;
  child.once?.('error', (error) => { launchError = error; });
  child.unref?.();
  const attempts = options.attempts ?? 40;
  for (let index = 0; index < attempts; index += 1) {
    await (options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(options.intervalMs ?? 250);
    if (launchError) throw new Error(`Chrome 启动失败：${launchError.message}`);
    try {
      const version = await readVersion(account.cdp_port, fetchImpl);
      return { reused: false, version, pid: child.pid };
    } catch (error) {
      if (index === attempts - 1) throw new Error(`Chrome 启动失败：${error.message}`);
    }
  }
  throw new Error('Chrome 启动失败');
}

let nextTabId = 1000;

export class LocalCdpClient {
  constructor(endpoint, options = {}) {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'ws:' || parsed.hostname !== '127.0.0.1') throw new Error('只允许连接 127.0.0.1 的 CDP');
    this.endpoint = endpoint;
    this.WebSocketImpl = options.WebSocketImpl || WebSocket;
    this.socket = null;
    this.sequence = 0;
    this.pending = new Map();
    this.tabsById = new Map();
    this.tabsByTarget = new Map();
    this.tabs = {
      create: (value) => this.createTab(value), get: (id) => this.getTab(id), query: () => this.queryTabs(),
      update: (id, value) => this.updateTab(id, value), remove: (ids) => this.removeTabs(ids),
    };
    this.debugger = {
      attach: ({ tabId }) => this.session(tabId), detach: async () => {},
      sendCommand: ({ tabId }, method, params = {}) => this.command(method, params, this.session(tabId)),
    };
  }

  async connect() {
    if (this.socket?.readyState === 1) return;
    const socket = new this.WebSocketImpl(this.endpoint);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('连不上本地 Chrome CDP')); });
    this.socket = socket;
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      clearTimeout(waiting.timer);
      message.error ? waiting.reject(new Error(message.error.message)) : waiting.resolve(message.result);
    };
    socket.onclose = () => {
      this.socket = null;
      for (const waiting of this.pending.values()) waiting.reject(new Error('本地 Chrome CDP 已断开'));
      this.pending.clear();
    };
  }

  async command(method, params = {}, session) {
    if (session instanceof Promise) session = await session;
    await this.connect();
    return new Promise((resolve, reject) => {
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时`)); }, 180000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
    });
  }

  async createTab({ url = 'about:blank', active = false } = {}) {
    const { targetId } = await this.command('Target.createTarget', { url, background: !active });
    const id = nextTabId++;
    this.tabsById.set(id, { targetId, sessionId: null, url });
    this.tabsByTarget.set(targetId, id);
    return { id, targetId, url, windowId: 1 };
  }

  getTargetId(id) { return this.tabsById.get(id)?.targetId || null; }

  async session(id) {
    const tab = this.tabsById.get(id);
    if (!tab) throw new Error(`找不到标签页 ${id}`);
    if (!tab.sessionId) {
      tab.sessionId = (await this.command('Target.attachToTarget', { targetId: tab.targetId, flatten: true })).sessionId;
      await this.command('Page.enable', {}, tab.sessionId);
    }
    return tab.sessionId;
  }

  async getTab(id) {
    const tab = this.tabsById.get(id);
    if (!tab) throw new Error(`找不到标签页 ${id}`);
    const { targetInfo } = await this.command('Target.getTargetInfo', { targetId: tab.targetId });
    return { id, targetId: tab.targetId, url: targetInfo.url, title: targetInfo.title, windowId: 1 };
  }

  async queryTabs() {
    // 页面自己弹出的新标签（如公众号「新的创作 → 文章」）不经 createTab，需从 Chrome 全部页面目标里补登记。
    try {
      const { targetInfos = [] } = await this.command('Target.getTargets');
      for (const info of targetInfos) {
        if (info.type !== 'page' || this.tabsByTarget.has(info.targetId)) continue;
        const id = nextTabId++;
        this.tabsById.set(id, { targetId: info.targetId, sessionId: null, url: info.url });
        this.tabsByTarget.set(info.targetId, id);
      }
    } catch { /* 读取失败时仅返回已登记标签 */ }
    const results = await Promise.all([...this.tabsById.keys()].map((id) => this.getTab(id).catch(() => null)));
    return results.filter(Boolean);
  }

  async updateTab(id, { active, url } = {}) {
    const tab = this.tabsById.get(id);
    if (!tab) throw new Error(`找不到标签页 ${id}`);
    if (url) await this.command('Page.navigate', { url }, await this.session(id));
    if (active) await this.command('Target.activateTarget', { targetId: tab.targetId });
    return { id, windowId: 1 };
  }

  async removeTabs(ids) {
    for (const id of [].concat(ids)) {
      const tab = this.tabsById.get(id);
      if (tab) await this.command('Target.closeTarget', { targetId: tab.targetId });
      if (tab) this.tabsByTarget.delete(tab.targetId);
      this.tabsById.delete(id);
    }
  }

  close() {
    if (this.socket && this.socket.readyState < 2) this.socket.close();
    this.socket = null;
    for (const waiting of this.pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error('本地 Chrome CDP 连接已关闭'));
    }
    this.pending.clear();
  }
}

export async function openAccountSession(account, options = {}) {
  installChromeShim();
  const launched = await launchOrReuseChrome(account, options);
  const client = options.client || new LocalCdpClient(launched.version.endpoint, options);
  return {
    account,
    client,
    run: (action) => withChromeClient(client, action),
    async open(url, active = false) {
      return withChromeClient(client, async () => (await client.tabs.create({ url, active })).id);
    },
    async evaluate(tabId, expression) {
      const response = await withChromeClient(client, () => client.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, userGesture: false,
      }));
      if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
      return response.result?.value;
    },
    focus: (tabId) => withChromeClient(client, () => client.tabs.update(tabId, { active: true })),
    tabs: () => withChromeClient(client, () => client.tabs.query({})),
    getTargetId: (tabId) => client.getTargetId?.(tabId) || null,
    closeTab: (tabId) => withChromeClient(client, () => client.tabs.remove(tabId)),
    close: () => client.close?.(),
    label: `${basename(account.chrome_profile)}:${account.cdp_port}`,
  };
}
