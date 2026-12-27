import { normalizeMatchTitle } from '../post-titles.mjs';

export function compactNumber(value) {
  if (value == null || value === '' || value === '–' || value === '-') return null;
  const match = String(value).replaceAll(',', '').trim().match(/^([\d.]+)\s*(万|亿|k|m|w)?/i);
  if (!match) return null;
  const multiplier = { 万: 1e4, 亿: 1e8, k: 1e3, m: 1e6, w: 1e4 }[String(match[2] || '').toLowerCase()] || 1;
  return Math.round(Number(match[1]) * multiplier);
}

function metric(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  return compactNumber(value);
}

export function mapRenderedRows(posts, rendered, platform) {
  const rows = Array.isArray(rendered?.rows) ? rendered.rows : [];
  const samples = [];
  const issues = [];
  for (const post of posts) {
    let row = post.remote_id ? rows.find((item) => String(item.id) === String(post.remote_id)) : null;
    if (!row) {
      const candidates = (post.title_candidates || [post.title_snapshot]).map(normalizeMatchTitle).filter(Boolean);
      const matched = rows.filter((item) => {
        const title = normalizeMatchTitle(item.title);
        const firstLine = normalizeMatchTitle(String(item.title || '').split(/\r?\n/, 1)[0]);
        // 有的平台把多行描述合并成一行显示：候选后面紧跟空格也算首行相同，不做任意子串匹配
        return candidates.includes(title) || candidates.includes(firstLine)
          || candidates.some((candidate) => title.startsWith(`${candidate} `));
      });
      if (matched.length > 1) {
        issues.push({ postId: post.id, type: 'ambiguous_title', message: `标题匹配到 ${matched.length} 行，已跳过` });
        continue;
      }
      [row] = matched;
    }
    if (!row) continue;
    samples.push({
      postId: post.id,
      views: metric(row.views), likes: metric(row.likes), comments: metric(row.comments),
      shares: metric(row.shares), saves: metric(row.saves),
      permalink: row.permalink || null, publishedAt: row.publishedAt || null,
      raw: JSON.stringify({ platform, ...(row.raw || {}) }),
    });
  }
  return { followers: metric(rendered?.followers), samples, issues };
}

// 2026-11-28 真实页面只读诊断：抖音、X、YouTube 后台列表在打开后 4–8 秒才渲染，视频号约 4 秒后才跳转登录页。
// 固定等一次再读会经常读到空列表，所以先短暂等待，再按间隔重读，直到页面就绪（有作品行、读到粉丝或确认未登录）。
export const READ_POLL_INTERVAL_MS = 2000;
export const READ_MAX_POLLS = 15;

function pageReady(rendered, kind) {
  if (!rendered || rendered.loggedIn === false) return true;
  return kind === 'followers' ? rendered.followers != null : Array.isArray(rendered.rows) && rendered.rows.length > 0;
}

async function readRenderedPage(session, page, account, sleep, random, kind = 'works') {
  const url = typeof page.url === 'function' ? page.url(account) : page.url;
  let tabId = null;
  try {
    tabId = await session.open(url, false);
    await sleep(3000 + Math.floor(random() * 2001));
    if (page.beforeRead) await page.beforeRead(session, tabId, sleep);
    let rendered = await session.evaluate(tabId, page.expression);
    // 按次数而不是墙钟计时，测试注入的 sleep 立即返回时也不会空转
    for (let poll = 1; poll < (page.maxPolls ?? READ_MAX_POLLS) && !pageReady(rendered, kind); poll += 1) {
      await sleep(page.pollIntervalMs ?? READ_POLL_INTERVAL_MS);
      rendered = await session.evaluate(tabId, page.expression);
    }
    return rendered;
  } finally {
    if (tabId != null) {
      try { await session.closeTab?.(tabId); } catch { /* 标签关闭失败不覆盖采集结果 */ }
    }
  }
}

export async function collectRendered({ account, posts, session, definition, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), random = Math.random }) {
  const rendered = await readRenderedPage(session, definition, account, sleep, random);
  if (!rendered || rendered.loggedIn === false) return { loginRequired: true, followers: null, samples: [] };
  if (definition.followers) {
    try {
      const followerPage = await readRenderedPage(session, definition.followers, account, sleep, random, 'followers');
      if (followerPage?.loggedIn !== false && followerPage?.followers != null) rendered.followers = followerPage.followers;
    } catch { /* 粉丝页不可用时保留作品采集结果与 NULL */ }
  }
  return mapRenderedRows(posts, rendered, account.platform);
}
