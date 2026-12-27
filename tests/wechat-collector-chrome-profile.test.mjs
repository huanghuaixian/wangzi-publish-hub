import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { collectRendered } from '../server/collectors/browser-shared.mjs';
import { definition } from '../server/collectors/wechat_mp.mjs';
import {
  chromeProfileDisplayName,
  launchOrReuseChrome,
  updateChromeProfileName,
} from '../server/browser/chrome.mjs';

function temporary(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pubhub-wechat-fix-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function execute(expression, { pathname, href, uin = null, document }) {
  const window = uin == null ? {} : { wx: { data: { uin } } };
  return runInNewContext(expression, {
    URL,
    window,
    location: { pathname, href },
    document,
  });
}

function emptyDocument() {
  return { body: { innerText: '' }, querySelectorAll: () => [] };
}

function writeProfile(directory, localState, preferences) {
  mkdirSync(join(directory, 'Default'), { recursive: true });
  writeFileSync(join(directory, 'Local State'), JSON.stringify(localState));
  writeFileSync(join(directory, 'Default', 'Preferences'), JSON.stringify(preferences));
}

test('公众号只以已加载完成的发表记录页和地址凭据确认登录', () => {
  const document = emptyDocument();
  const home = execute(definition.expression, {
    pathname: '/cgi-bin/home', href: 'https://mp.weixin.qq.com/cgi-bin/home?token=TOKEN_PLACEHOLDER', uin: 'fixture', document,
  });
  assert.equal(home.loggedIn, false);
  const unfinished = execute(definition.expression, {
    pathname: '/cgi-bin/appmsgpublish', href: 'https://mp.weixin.qq.com/cgi-bin/appmsgpublish?token=TOKEN_PLACEHOLDER', document,
  });
  assert.equal(unfinished.loggedIn, false);
  const missingToken = execute(definition.expression, {
    pathname: '/cgi-bin/appmsgpublish', href: 'https://mp.weixin.qq.com/cgi-bin/appmsgpublish', document,
  });
  assert.equal(missingToken.loggedIn, false);
  const readyDocument = { body: { innerText: '脱敏正文'.repeat(30) }, querySelectorAll: () => [] };
  const ready = execute(definition.expression, {
    pathname: '/cgi-bin/appmsgpublish', href: 'https://mp.weixin.qq.com/cgi-bin/appmsgpublish?token=TOKEN_PLACEHOLDER', document: readyDocument,
  });
  assert.equal(ready.loggedIn, true);
});

test('公众号发表记录夹具读取公开文章链接、标题、时间与指标，结果中清除后台凭据', () => {
  const title = { innerText: '离线文章标题', textContent: '离线文章标题' };
  const card = {
    className: 'weui-desktop-publish__item',
    innerText: '离线文章标题 2026年11月28日 09:30 阅读 1,234 在看 56 点赞 78 留言 9 分享 10',
    textContent: '离线文章标题 2026年11月28日 09:30 阅读 1,234 在看 56 点赞 78 留言 9 分享 10',
    parentElement: null,
    getAttribute(name) { return name === 'data-id' ? 'article-fixture' : null; },
    querySelector() { return title; },
  };
  const anchor = {
    href: 'https://mp.weixin.qq.com/s?mid=100&idx=1&token=TOKEN_PLACEHOLDER',
    innerText: '离线文章标题', textContent: '离线文章标题', parentElement: card,
    getAttribute(name) { return name === 'title' ? '离线文章标题' : null; },
    closest() { return card; },
  };
  const document = {
    body: { innerText: card.innerText.repeat(2) },
    querySelectorAll(selector) { return selector === 'a[href]' ? [anchor] : []; },
  };
  const rendered = execute(definition.expression, {
    pathname: '/cgi-bin/appmsgpublish', href: 'https://mp.weixin.qq.com/cgi-bin/appmsgpublish?token=TOKEN_PLACEHOLDER', uin: 'fixture', document,
  });
  assert.equal(rendered.rows.length, 1);
  assert.equal(rendered.rows[0].title, '离线文章标题');
  assert.equal(rendered.rows[0].permalink, 'https://mp.weixin.qq.com/s?mid=100&idx=1');
  assert.deepEqual(
    [rendered.rows[0].views, rendered.rows[0].likes, rendered.rows[0].comments, rendered.rows[0].shares, rendered.rows[0].saves],
    ['1,234', '56', '9', '10', null],
  );
  assert.equal(rendered.rows[0].raw.wechat.thumbsUp, '78');
  assert.equal(JSON.stringify(rendered).includes('TOKEN_PLACEHOLDER'), false);
});

test('公众号采集在同一后台标签先进首页再导航到发表记录页', async () => {
  const calls = [];
  let homeReads = 0;
  let recordReads = 0;
  const rendered = { loggedIn: true, followers: null, rows: [] };
  const session = {
    async open(url, active) { calls.push({ type: 'open', url, active }); return 41; },
    async evaluate(tabId, expression) {
      calls.push({ type: 'evaluate', tabId, expression });
      if (expression.includes('return{ready:onHome')) {
        homeReads += 1;
        return homeReads === 1 ? { ready: false, settled: false } : { ready: true, settled: false };
      }
      if (expression.includes("location.href='/cgi-bin/appmsgpublish")) return true;
      if (expression.includes('return{ready:onRecords')) {
        recordReads += 1;
        return recordReads === 1 ? { ready: false, settled: false } : { ready: true, settled: false };
      }
      if (expression === definition.expression) return rendered;
      return true;
    },
    async closeTab(tabId) { calls.push({ type: 'close', tabId }); },
  };
  const output = await collectRendered({
    account: { platform: 'wechat_mp' }, posts: [], session,
    definition: { ...definition, followers: null }, sleep: async () => {}, random: () => 0,
  });
  assert.equal(calls[0].url, 'https://mp.weixin.qq.com/');
  assert.equal(calls[0].active, false);
  assert.ok(calls.filter((call) => call.type === 'evaluate').every((call) => call.tabId === 41));
  assert.ok(calls.some((call) => call.type === 'evaluate' && call.expression.includes("location.href='/cgi-bin/appmsgpublish")));
  assert.equal(homeReads, 2);
  assert.equal(recordReads, 2);
  assert.deepEqual(output, { followers: null, samples: [], issues: [] });
  assert.equal(JSON.stringify(output).includes('TOKEN_PLACEHOLDER'), false);
  assert.deepEqual(calls.at(-1), { type: 'close', tabId: 41 });
});

test('公众号首页稳定跳到登录页时停止等待且不导航', async () => {
  const calls = [];
  const session = {
    async evaluate(_tabId, expression) {
      calls.push(expression);
      if (expression.includes('return{ready:onHome')) return { ready: false, settled: true };
      throw new Error('登录页不应继续执行导航或发表记录等待');
    },
  };
  await definition.beforeRead(session, 42, async () => {});
  assert.equal(calls.length, 1);

  const login = execute(definition.expression, {
    pathname: '/cgi-bin/login', href: 'https://mp.weixin.qq.com/cgi-bin/login', document: emptyDocument(),
  });
  assert.equal(login.loggedIn, false);
});

test('公众号粉丝读取只等首页就绪，不跳转其他页面', async () => {
  const calls = [];
  const session = {
    async evaluate(tabId, expression) {
      calls.push({ tabId, expression });
      if (expression.includes('return{ready:onHome')) return calls.length < 2 ? { ready: false, settled: false } : { ready: true, settled: false };
      throw new Error('出现未预期的页面读取');
    },
  };
  await definition.followers.beforeRead(session, 43, async () => {});
  assert.ok(calls.every((call) => call.tabId === 43));
  assert.ok(calls.every((call) => !call.expression.includes('location.href=')), '粉丝读取不应跳转到用户管理等页面');
});

test('公众号首页个人信息卡片只读总用户数，避开原创内容和日增角标', () => {
  // 按真实结构脱敏：DIV.weui-desktop-user_num 内是裸文本「总用户数」+ DIV.weui-desktop-user_sum
  const card = (label, value, badge = null) => ({
    childNodes: [{ nodeType: 3, textContent: label }],
    textContent: `${label}${value}${badge || ''}`,
    querySelector(selector) { return selector === '.weui-desktop-user_sum' ? { textContent: badge ? `${value} ${badge}` : value } : null; },
  });
  const documentWith = (cards) => ({
    body: { innerText: '脱敏首页' },
    querySelectorAll(selector) { return selector === '.weui-desktop-user_num' ? cards : []; },
  });
  const home = { pathname: '/cgi-bin/home', href: 'https://mp.weixin.qq.com/cgi-bin/home?token=TOKEN_PLACEHOLDER', uin: 'fixture' };
  const found = execute(definition.followers.expression, { ...home, document: documentWith([card('原创内容', '42'), card('总用户数', '2,468', '+3')]) });
  assert.equal(found.loggedIn, true);
  assert.equal(found.followers, '2,468');
  const unavailable = execute(definition.followers.expression, { ...home, document: documentWith([card('总用户数', '--')]) });
  assert.equal(unavailable.followers, null);
  const notReady = execute(definition.followers.expression, { ...home, document: documentWith([]) });
  assert.deepEqual({ ...notReady }, { loggedIn: true, followers: null });
  const loggedOut = execute(definition.followers.expression, { pathname: '/cgi-bin/login', href: 'https://mp.weixin.qq.com/cgi-bin/login', document: documentWith([]) });
  assert.equal(loggedOut.loggedIn, false);
});

test('Chrome 资料名称只合并指定字段并保留其他配置', (t) => {
  const directory = temporary(t);
  writeProfile(directory,
    { browser: { enabled_labs_experiments: ['fixture'] }, profile: { info_cache: { Default: { avatar_icon: 'fixture', name: '旧名' } } } },
    { homepage: 'https://offline.invalid', profile: { name: '旧名', other: 7 } },
  );
  const result = updateChromeProfileName({ platform: 'wechat_mp', handle: '示例公众号', chrome_profile: directory }, { log: () => {} });
  const localState = JSON.parse(readFileSync(join(directory, 'Local State'), 'utf8'));
  const preferences = JSON.parse(readFileSync(join(directory, 'Default', 'Preferences'), 'utf8'));
  assert.equal(result.displayName, '公众号 · 示例公众号');
  assert.deepEqual(result.updated, ['Local State', 'Preferences']);
  assert.deepEqual(localState.browser.enabled_labs_experiments, ['fixture']);
  assert.equal(localState.profile.info_cache.Default.avatar_icon, 'fixture');
  assert.equal(localState.profile.info_cache.Default.name, '公众号 · 示例公众号');
  assert.equal(localState.profile.info_cache.Default.is_using_default_name, false);
  assert.equal(preferences.homepage, 'https://offline.invalid');
  assert.deepEqual(preferences.profile, { name: '公众号 · 示例公众号', other: 7 });
  assert.equal(chromeProfileDisplayName({
    platform: 'wechat_mp', handle: '公众号', remote_id: 'bound-id',
    identity_candidate: 'bound-id', identity_candidate_name: '占位昵称（微信号 fixture）',
  }), '公众号 · 占位昵称');
  assert.equal(chromeProfileDisplayName({
    platform: 'douyin', handle: '主号', remote_id: 'bound-id',
    identity_candidate: 'other-id', identity_candidate_name: '不应使用',
  }), '抖音 · 主号');
  assert.equal(chromeProfileDisplayName({
    platform: 'douyin', handle: '主号', remote_id: 'bound-id',
    identity_candidate: 'bound-id', identity_candidate_name: '  ',
  }), '抖音 · 主号');
  assert.equal(chromeProfileDisplayName({ platform: 'douyin', handle: '  ' }), '抖音');
  // 体检读不到昵称时存的「B站 UID 数字」是占位，回退到配置里的称呼
  assert.equal(chromeProfileDisplayName({
    platform: 'bilibili', handle: 'B站主号', remote_id: '123456',
    identity_candidate: '123456', identity_candidate_name: 'B站 UID 123456',
  }), 'B站 · B站主号');
});

test('Chrome 配置缺失或损坏时跳过且不创建替代文件', (t) => {
  const directory = temporary(t);
  writeFileSync(join(directory, 'Local State'), '{broken');
  const logs = [];
  const result = updateChromeProfileName({ platform: 'x', handle: 'fixture', chrome_profile: directory }, { log: (line) => logs.push(line) });
  assert.deepEqual(result.updated, []);
  assert.equal(readFileSync(join(directory, 'Local State'), 'utf8'), '{broken');
  assert.equal(existsSync(join(directory, 'Default', 'Preferences')), false);
  assert.ok(logs.some((line) => line.includes('JSON 损坏')));
  assert.ok(logs.some((line) => line.includes('文件不存在或不可读')));
});

test('Chrome 仅在新启动前写名称，复用运行中端口时不写', async (t) => {
  const directory = temporary(t);
  writeProfile(directory,
    { profile: { info_cache: { Default: { name: '旧名' } } } },
    { profile: { name: '旧名' } },
  );
  let nameSeenBySpawn = null;
  await assert.rejects(launchOrReuseChrome({ platform: 'zhihu', handle: '答主', chrome_profile: directory, cdp_port: 19435 }, {
    fetchImpl: async () => { throw new Error('offline'); },
    spawn: () => {
      nameSeenBySpawn = JSON.parse(readFileSync(join(directory, 'Local State'), 'utf8')).profile.info_cache.Default.name;
      return { pid: 1, once() {}, unref() {} };
    },
    sleep: async () => {}, attempts: 1, log: () => {},
  }), /Chrome 启动失败/);
  assert.equal(nameSeenBySpawn, '知乎 · 答主');

  writeProfile(directory,
    { profile: { info_cache: { Default: { name: '运行中旧名' } } } },
    { profile: { name: '运行中旧名' } },
  );
  const reused = await launchOrReuseChrome({ platform: 'zhihu', handle: '新名称', chrome_profile: directory, cdp_port: 19435 }, {
    fetchImpl: async () => ({ ok: true, async json() { return { webSocketDebuggerUrl: 'ws://127.0.0.1:19435/devtools/browser/fixture' }; } }),
  });
  assert.equal(reused.reused, true);
  assert.equal(JSON.parse(readFileSync(join(directory, 'Local State'), 'utf8')).profile.info_cache.Default.name, '运行中旧名');
  assert.equal(JSON.parse(readFileSync(join(directory, 'Default', 'Preferences'), 'utf8')).profile.name, '运行中旧名');
});
