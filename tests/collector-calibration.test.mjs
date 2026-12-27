import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { definition as bilibili } from '../server/collectors/bilibili.mjs';
import { definition as channels } from '../server/collectors/channels.mjs';
import { definition as douyin } from '../server/collectors/douyin.mjs';
import { definition as xhs } from '../server/collectors/xhs.mjs';
import { definition as zhihu } from '../server/collectors/zhihu.mjs';
import { definition as youtube } from '../server/collectors/youtube-browser.mjs';
import { definition as x } from '../server/collectors/x.mjs';
import { collectRendered, mapRenderedRows } from '../server/collectors/browser-shared.mjs';

function element({ text = '', href = null, attrs = {}, one = {}, many = {}, tagName = 'DIV', className = '', children = [] } = {}) {
  const node = {
    innerText: text,
    textContent: text,
    innerHTML: '',
    href,
    attrs,
    one,
    many,
    tagName,
    className,
    children,
    parentElement: null,
    getAttribute(name) { return this.attrs[name] ?? null; },
    querySelector(selector) { return this.one[selector] ?? this.many[selector]?.[0] ?? null; },
    querySelectorAll(selector) {
      if (this.many[selector]) return this.many[selector];
      if (selector === '*') return this.children.flatMap((child) => [child, ...child.querySelectorAll('*')]);
      return [];
    },
    closest(selector) { return this.closestMap?.[selector] ?? null; },
    matches() { return false; },
  };
  for (const child of children) child.parentElement = node;
  return node;
}

function documentFixture({ text = '', one = {}, many = {}, children = [] } = {}) {
  return element({ text, one, many, children, tagName: 'BODY' , attrs: {} });
}

function execute(expression, document, location = { pathname: '/' }) {
  document.body = { innerText: document.innerText };
  return runInNewContext(expression, { document, location });
}

function mapped(platform, remoteId, rendered) {
  return mapRenderedRows([{ id: 1, remote_id: remoteId, title_candidates: [] }], rendered, platform);
}

function metricGroup(metrics) {
  const items = metrics.map(({ label, value, suffix = '' }) => {
    const labelNode = element({ text: label });
    const labelBox = element({ text: `${label}${suffix}`, children: [labelNode, ...(suffix ? [element({ text: suffix })] : [])] });
    return element({ text: `${label}${suffix}\n${value}`, children: [labelBox, element({ text: value })] });
  });
  return element({ text: metrics.map(({ label, value, suffix = '' }) => `${label}${suffix}\n${value}`).join('\n'), children: items });
}

function recommendation(label, value) {
  return metricGroup([{ label, value }]);
}

test('B站夹具按 title 映射作品指标，粉丝页的破折号保持 NULL', () => {
  const values = { '播放': '101', '点赞': '11', '弹幕': '12', '评论': '13', '硬币': '14', '收藏': '15', '分享': '16' };
  const link = element({ href: 'https://www.bilibili.com/video/BV1Demo000001/', tagName: 'A' });
  const title = element({ text: 'DemoTool入门指南｜从安装到实战，五个常用区域一次讲清', tagName: 'A' });
  const card = element({
    one: {
      'a[href*="/video/BV"]': link,
      'a.name,[class*=title],a[title]': title,
      ...Object.fromEntries(Object.entries(values).map(([label, value]) => [`.view-stat[title="${label}"] .icon-text`, element({ text: value, tagName: 'SPAN' })])),
    },
  });
  const rendered = execute(bilibili.expression, documentFixture({ many: { '.archive-card,.article-card,[class*=archive-card],[class*=article-card]': [card] } }));
  assert.equal(rendered.rows[0].id, 'BV1Demo000001');
  assert.deepEqual(
    Object.fromEntries(['views', 'likes', 'comments', 'shares', 'saves'].map((key) => [key, mapped('bilibili', 'BV1Demo000001', rendered).samples[0][key]])),
    { views: 101, likes: 11, comments: 13, shares: 16, saves: 15 },
  );

  const label = element({ text: '粉丝总数', tagName: 'SPAN' });
  const item = element({ text: '粉丝总数\n--', one: { '.fan-num': element({ text: '--' }) } });
  item.many['*'] = [label];
  const follower = execute(bilibili.followers.expression, documentFixture({ many: { '.fan-item': [item] } }));
  assert.equal(mapped('bilibili', 'BV1Demo000001', { ...rendered, followers: follower.followers }).followers, null);
});

test('B站个人空间只读账号统计中的粉丝数，并保留真实 0', () => {
  const accountStats = metricGroup([
    { label: '关注数', value: '10' },
    { label: '粉丝数', value: '0' },
    { label: '获赞数', value: '0' },
    { label: '播放数', value: '0' },
  ]);
  const decoy = recommendation('粉丝数', '4.6万');
  const rendered = execute(bilibili.followers.expression, documentFixture({ children: [decoy, accountStats] }));
  assert.equal(mapped('bilibili', 'fixture', { rows: [], followers: rendered.followers }).followers, 0);

  const unavailable = metricGroup([
    { label: '关注数', value: '10' },
    { label: '粉丝数', value: '--' },
    { label: '获赞数', value: '0' },
    { label: '播放数', value: '0' },
  ]);
  const dashed = execute(bilibili.followers.expression, documentFixture({ children: [unavailable] }));
  assert.equal(mapped('bilibili', 'fixture', { rows: [], followers: dashed.followers }).followers, null);

  const decoyOnly = execute(bilibili.followers.expression, documentFixture({ children: [decoy] }));
  assert.equal(decoyOnly.followers, null);
  assert.equal(bilibili.followers.url({ remote_id: '123456789' }), 'https://space.bilibili.com/123456789');
  assert.throws(() => bilibili.followers.url({ remote_id: null }), /缺少有效 UID/);
});

test('视频号登录失效夹具返回 loggedIn=false', () => {
  const rendered = execute(channels.expression, documentFixture({ text: '扫码登录' }));
  assert.equal(rendered.loggedIn, false);
  // 2026-11-28 实测：跳到 /login.html 后扫码框在 iframe 里，正文没有登录文案，只能按地址判断
  assert.equal(execute(channels.expression, documentFixture({ text: '' }), { pathname: '/login.html' }).loggedIn, false);
  assert.equal(execute(channels.expression, documentFixture({ text: '' }), { pathname: '/platform/post/list' }).loggedIn, true);
});

test('视频号只读主 document 的账号概览关注者，侧边菜单不干扰', () => {
  const label = element({ text: '关注者', tagName: 'SPAN' });
  const value = element({ text: '3120', tagName: 'SPAN' });
  const accountStats = element({ text: '关注者3120', children: [label, value], one: { '.finder-info-num': value }, many: { span: [label, value] } });
  const menu = element({ text: '关注者数据' });
  const document = documentFixture({ children: [menu, accountStats], many: { '.second-info': [accountStats] } });
  const rendered = execute(channels.followers.expression, document, { pathname: '/platform' });
  assert.equal(mapped('channels', 'fixture', { rows: [], followers: rendered.followers }).followers, 3120);
  assert.equal(execute(channels.expression, document, { pathname: '/platform/post/list' }).followers, null);

  const dashedValue = element({ text: '--', tagName: 'SPAN' });
  const unavailable = element({ children: [label, dashedValue], one: { '.finder-info-num': dashedValue }, many: { span: [label, dashedValue] } });
  const dashed = execute(channels.followers.expression, documentFixture({ many: { '.second-info': [unavailable] } }), { pathname: '/platform' });
  assert.equal(mapped('channels', 'fixture', { rows: [], followers: dashed.followers }).followers, null);

  const shadowRoot = element({ many: { '.second-info': [accountStats] } });
  const app = element();
  app.shadowRoot = shadowRoot;
  assert.equal(execute(channels.followers.expression, documentFixture({ one: { 'wujie-app': app } }), { pathname: '/platform' }).followers, '3120');
  assert.equal(execute(channels.followers.expression, documentFixture({ children: [menu] }), { pathname: '/platform' }).followers, null);
  assert.equal(execute(channels.followers.expression, documentFixture(), { pathname: '/login.html' }).loggedIn, false);
});

test('列表晚渲染时按间隔重读直到出现作品行，始终为空时按次数封顶', async () => {
  const definition = { url: 'https://offline.invalid/work', expression: 'fixture' };
  const run = async (results) => {
    let reads = 0;
    const session = {
      async open() { return 1; },
      async evaluate() { reads += 1; return results(reads); },
      async closeTab() {},
    };
    const output = await collectRendered({
      account: { platform: 'douyin' }, posts: [{ id: 95, remote_id: '7000000000000000001', title_candidates: [] }],
      session, definition, sleep: async () => {}, random: () => 0,
    });
    return { reads, output };
  };
  const late = await run((reads) => ({ loggedIn: true, rows: reads < 3 ? [] : [{ id: '7000000000000000001', views: 420 }] }));
  assert.equal(late.reads, 3);
  assert.equal(late.output.samples[0].views, 420);
  const empty = await run(() => ({ loggedIn: true, rows: [] }));
  assert.equal(empty.reads, 15);
  assert.equal(empty.output.samples.length, 0);
  const redirected = await run((reads) => (reads < 2 ? { loggedIn: true, rows: [] } : { loggedIn: false }));
  assert.equal(redirected.reads, 2);
  assert.equal(redirected.output.loginRequired, true);
});

test('抖音夹具从 React 条目读平台 ID、标题、指标和 create_time', () => {
  const card = element();
  card.__reactFiber$fixture = {
    memoizedProps: {
      item: {
        aweme_id: '7000000000000000001',
        item_title: '装好DemoTool，让自动化替你干活',
        desc: '脱敏正文',
        create_time: 1_800_000_000,
        statistics: { play_count: 101, digg_count: 11, comment_count: 12, share_count: 13, collect_count: 14 },
      },
    },
    return: null,
  };
  const rendered = execute(douyin.expression, documentFixture({ many: { '[class*=video-card-info]': [card] } }));
  const sample = mapped('douyin', '7000000000000000001', rendered).samples[0];
  assert.equal(rendered.rows[0].title, '装好DemoTool，让自动化替你干活');
  assert.deepEqual([sample.views, sample.likes, sample.comments, sample.shares, sample.saves], [101, 11, 12, 13, 14]);
  assert.equal(sample.publishedAt, '2027-01-15T08:00:00.000Z');
});

test('抖音按账号概览 DOM 分组读取粉丝，避开推荐卡片', () => {
  const item = (label, number) => element({
    text: `${label}${number}`,
    one: { '[class*=number]': element({ text: number, tagName: 'SPAN' }) },
  });
  const items = [item('关注', '120'), item('粉丝指数', '2,450'), item('获赞', '3800')];
  const rendered = execute(douyin.followers.expression, documentFixture({ many: { '[class*=statics-item]': items } }));
  assert.equal(mapped('douyin', 'fixture', { rows: [], followers: rendered.followers }).followers, 2450);
  assert.notEqual(rendered.followers, '120');
  assert.notEqual(rendered.followers, '3800');

  const plain = execute(douyin.followers.expression, documentFixture({ many: { '[class*=statics-item]': [item('粉丝', '2450')] } }));
  assert.equal(plain.followers, '2450');
  const dashed = execute(douyin.followers.expression, documentFixture({ many: { '[class*=statics-item]': [item('粉丝指数', '--')] } }));
  assert.equal(mapped('douyin', 'fixture', { rows: [], followers: dashed.followers }).followers, null);
  assert.equal(execute(douyin.followers.expression, documentFixture({ children: [recommendation('粉丝', '4.6万')] })).followers, null);
});

test('小红书夹具读 data-impression 作品 ID 和五项指标', () => {
  const stats = ['101', '12', '11', '14', '13'].map((text) => element({ text }));
  const card = element({
    attrs: { 'data-impression': JSON.stringify({ noteTarget: { value: { noteId: '600000000000000000000001' } } }) },
    one: { '.note-card__title': element({ text: 'DemoTool教程｜从安装到上手实战' }) },
    many: { '.note-card__stat': stats },
  });
  const rendered = execute(xhs.expression, documentFixture({ many: { '.note-card': [card] } }));
  const sample = mapped('xhs', '600000000000000000000001', rendered).samples[0];
  assert.deepEqual([sample.views, sample.likes, sample.comments, sample.shares, sample.saves], [101, 11, 12, 13, 14]);

  const label = element({ text: '粉丝数', tagName: 'SPAN' });
  label.parentElement = element({ one: { '.numerical': element({ text: '0' }) } });
  const follower = execute(xhs.followers.expression, documentFixture({ many: { span: [label] } }));
  assert.equal(follower.followers, '0');
});

test('知乎想法夹具以 /pin/ ID 匹配并按指标标签取值', () => {
  const link = element({ href: 'https://www.zhihu.com/pin/2000000000000000001', tagName: 'A' });
  const labels = Object.entries({ '被浏览': '101', '赞同': '11', '喜欢': '14', '评论': '12', '转发': '13' }).map(([label, value]) => {
    const child = element({ text: label });
    child.parentElement = element({ text: `${value}\n${label}` });
    return child;
  });
  const card = element({
    text: '脱敏正文',
    one: { 'a[href*="/pin/"]': link, '[class*=Content]': element({ text: '脱敏正文' }) },
    many: { '*': labels },
  });
  const rendered = execute(zhihu.expression, documentFixture({ many: { '.CreationManage-CreationCard': [card] } }));
  const sample = mapped('zhihu', '2000000000000000001', rendered).samples[0];
  assert.equal(rendered.rows[0].id, '2000000000000000001');
  assert.deepEqual([sample.views, sample.likes, sample.comments, sample.shares, sample.saves], [101, 11, 12, 13, 14]);
});

test('知乎数据概览去掉零宽空格和千分位，并避开推荐关注者', () => {
  const accountStats = metricGroup([
    { label: '赞同', value: '6' },
    { label: '评论', value: '2' },
    { label: '收藏', value: '20' },
    { label: '关注者\u200B', value: '12,340\u200B' },
  ]);
  const decoy = recommendation('关注者', '4.6万');
  const rendered = execute(zhihu.followers.expression, documentFixture({ children: [decoy, accountStats] }));
  assert.equal(rendered.followers, '12340');
  assert.equal(mapped('zhihu', 'fixture', { rows: [], followers: rendered.followers }).followers, 12340);

  const unavailable = metricGroup([
    { label: '赞同', value: '6' },
    { label: '评论', value: '2' },
    { label: '收藏', value: '20' },
    { label: '关注者\u200B', value: '--' },
  ]);
  const dashed = execute(zhihu.followers.expression, documentFixture({ children: [unavailable] }));
  assert.equal(mapped('zhihu', 'fixture', { rows: [], followers: dashed.followers }).followers, null);
  assert.equal(execute(zhihu.followers.expression, documentFixture({ children: [decoy] })).followers, null);
});

test('YouTube 夹具按明确列类名取值，订阅者页支持真实 0', () => {
  const row = element({ one: {
    'a[href*="/video/"]': element({ href: 'https://studio.youtube.com/video/DemoVid0001/edit', tagName: 'A' }),
    '#video-title': element({ text: 'DemoTool入门教程｜安装、设置到实战（DemoTool Tutorial）' }),
    '.tablecell-views': element({ text: '101' }),
    '.tablecell-likes': element({ text: '–' }),
    '.tablecell-comments': element({ text: '12' }),
    '.tablecell-date': element({ text: '2026年11月28日\n发布日期' }),
  } });
  const rendered = execute(youtube.expression, documentFixture({ many: { 'ytcp-video-row': [row] } }));
  const sample = mapped('youtube', 'DemoVid0001', rendered).samples[0];
  assert.deepEqual([sample.views, sample.likes, sample.comments, sample.shares, sample.saves], [101, null, 12, null, null]);

  const card = element({ text: '当前订阅人数\n0', one: { '.metric-value-big': element({ text: '0' }) } });
  const follower = execute(youtube.followers.expression, documentFixture({ many: { 'ytcd-channel-facts-item': [card] } }));
  assert.equal(follower.followers, '0');
});

test('X 夹具从 analytics 链接读浏览，列表无收藏按钮时保持 NULL', () => {
  const statusLink = element({ href: 'https://x.com/placeholder/status/2000000000000000002', tagName: 'A' });
  const time = element({ attrs: { datetime: '2026-11-28T01:34:53.000Z' }, tagName: 'TIME' });
  time.closestMap = { a: statusLink };
  const controls = {
    'a[href*="/status/"] time': time,
    '[data-testid=tweetText]': element({ text: 'DemoTool 入门教程，安装、五个常用区域与示例流程' }),
    '[data-testid="like"]': element({ attrs: { 'aria-label': '11 Likes. Like' } }),
    '[data-testid="reply"]': element({ attrs: { 'aria-label': '12 Replies. Reply' } }),
    '[data-testid="retweet"]': element({ attrs: { 'aria-label': '13 reposts. Repost' } }),
    'a[href*="/analytics"]': element({ attrs: { 'aria-label': '101 views. View post analytics' } }),
    time,
  };
  const article = element({ one: controls });
  const follower = element({ text: '0 Followers' });
  const rendered = execute(x.expression, documentFixture({
    one: { article, 'a[href$="/verified_followers"],a[href$="/followers"]': follower },
    many: { article: [article] },
  }));
  const sample = mapped('x', '2000000000000000002', rendered).samples[0];
  assert.deepEqual([sample.views, sample.likes, sample.comments, sample.shares, sample.saves], [101, 11, 12, 13, null]);
  assert.equal(sample.publishedAt, '2026-11-28T01:34:53.000Z');
  assert.equal(mapped('x', '2000000000000000002', rendered).followers, 0);
});

test('独立粉丝页读取完关闭第二个标签，失败不丢作品结果', async () => {
  const closed = [];
  const session = {
    async open() { return closed.length ? 2 : 1; },
    async evaluate(tabId) {
      if (tabId === 1) return { loggedIn: true, rows: [{ id: 'work-1', views: '9' }] };
      return { loggedIn: true, followers: '0' };
    },
    async closeTab(tabId) { closed.push(tabId); },
  };
  const result = await collectRendered({
    account: { platform: 'fixture' },
    posts: [{ id: 7, remote_id: 'work-1', title_candidates: [] }],
    session,
    definition: { url: 'https://offline.invalid/work', expression: 'work', followers: { url: 'https://offline.invalid/followers', expression: 'followers' } },
    sleep: async () => {},
    random: () => 0,
  });
  assert.deepEqual(closed, [1, 2]);
  assert.equal(result.followers, 0);
  assert.equal(result.samples[0].views, 9);
});
