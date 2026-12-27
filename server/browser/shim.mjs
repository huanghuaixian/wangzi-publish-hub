import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage();
let installed = false;

function current() {
  const client = context.getStore();
  if (!client) throw new Error('当前操作没有绑定浏览器账号');
  return client;
}

export const chromeShim = {
  runtime: { id: 'publish-hub' },
  scripting: {
    async executeScript({ target, func, args = [] }) {
      const source = `(${func.toString()})(...${JSON.stringify(args)})`;
      const result = await current().debugger.sendCommand({ tabId: target.tabId }, 'Runtime.evaluate', {
        expression: source, returnByValue: true, awaitPromise: true,
      });
      return [{ result: result?.result?.value }];
    },
  },
  tabs: {
    create: (options) => current().tabs.create(options),
    get: (tabId) => current().tabs.get(tabId),
    query: (query) => current().tabs.query(query),
    update: (tabId, options) => current().tabs.update(tabId, options),
    remove: (tabIds) => current().tabs.remove(tabIds),
  },
  debugger: {
    onDetach: { addListener(listener) { void listener; } },
    attach: (target, version) => current().debugger.attach(target, version),
    detach: (target) => current().debugger.detach(target),
    sendCommand: (target, method, params) => current().debugger.sendCommand(target, method, params),
  },
};

export function installChromeShim() {
  if (!installed) {
    globalThis.chrome = chromeShim;
    installed = true;
  }
  return chromeShim;
}

export function withChromeClient(client, action) {
  installChromeShim();
  return context.run(client, action);
}

export function createFakeChromeClient(handlers = {}) {
  const call = async (name, ...args) => {
    if (handlers[name]) return handlers[name](...args);
    if (name === 'tabs.create') return { id: 1, url: args[0]?.url, windowId: 1 };
    if (name === 'tabs.query') return [];
    if (name === 'tabs.update' || name === 'tabs.get') return { id: args[0], windowId: 1 };
    return {};
  };
  return {
    tabs: {
      create: (value) => call('tabs.create', value), get: (id) => call('tabs.get', id),
      query: (value) => call('tabs.query', value), update: (id, value) => call('tabs.update', id, value),
      remove: (ids) => call('tabs.remove', ids),
    },
    debugger: {
      attach: (target, version) => call('debugger.attach', target, version),
      detach: (target) => call('debugger.detach', target),
      sendCommand: (target, method, params) => call('debugger.sendCommand', target, method, params),
    },
  };
}
