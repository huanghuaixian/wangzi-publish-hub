import { loadAdapter } from './adapters.mjs';

export const LOGIN_URLS = {
  douyin: 'https://creator.douyin.com/',
  bilibili: 'https://member.bilibili.com/',
  xhs: 'https://creator.xiaohongshu.com/',
  channels: 'https://channels.weixin.qq.com/',
  tiktok: 'https://www.tiktok.com/tiktokstudio/',
  linkedin: 'https://www.linkedin.com/',
  threads: 'https://www.threads.net/',
  pinterest: 'https://www.pinterest.com/',
  wechat_mp: 'https://mp.weixin.qq.com/',
  zhihu: 'https://www.zhihu.com/creator',
  csdn: 'https://www.csdn.net/',
  youtube: 'https://studio.youtube.com/',
  x: 'https://x.com/home',
  facebook: 'https://business.facebook.com/latest/home',
  instagram: 'https://www.instagram.com/',
};

// 这些表达式只读取创作者后台页面已有的数据；读不到时返回 null。
const IDENTITY_EXPRESSIONS = {
  // 编辑页已登录账号显示在文章管理链接的文字中；不读取 Cookie。
  csdn: String.raw`(() => {
    if (location.hostname === 'editor.csdn.net') {
      for (const link of document.querySelectorAll('a[href*="/mp_blog/manage/article"]')) {
        const id = link.textContent.trim();
        if (/^[a-zA-Z0-9_-]+$/.test(id)) return {id, name:id};
      }
    }
    if (!['www.csdn.net','csdn.net','editor.csdn.net'].includes(location.hostname)) return null;
    const links = document.querySelectorAll('#csdn-toolbar .toolbar-btn-login a[href], #csdn-toolbar .toolbar-user-center a[href], #csdn-toolbar a.hasAvatar, #csdn-toolbar a:has(#csdn-toolbar-user-avatar)');
    const ids = new Set();
    for (const link of links) {
      const url = new URL(link.href);
      const match = /^\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname);
      if (url.origin === 'https://blog.csdn.net' && match) ids.add(match[1]);
    }
    if (ids.size !== 1) return null;
    const [id] = ids;
    return {id, name:id};
  })()`,
  // 2026-11-25 真实页面校准：创作者中心首页账号区 <div class="unique_id-…">抖音号：xxx</div>，昵称在同一 header 块首行。
  douyin: `(()=>{const e=document.querySelector('[class*="unique_id-"]');if(!e)return null;const id=((e.innerText||'').match(/抖音号[:：]\\s*(\\S+)/)||[])[1];const h=e.closest('[class*="header-"]')||e.parentElement;const name=((h&&h.innerText)||'').split('\\n').map(x=>x.trim()).find(x=>x&&!/抖音号/.test(x))||'';return id?{id:String(id),name}:null})()`,
  // 2026-11-27 真实页面校准：首页头像链接不带 UID，页面也没有 UID 或昵称。
  // 登录时页面可读的 DedeUserID 是数字 UID，并非登录凭证；未登录时该键不存在。
  bilibili: String.raw`(() => {
    if (location.hostname === 'passport.bilibili.com' || /(?:^|\/)(?:login|signin)(?:[/.]|$)/i.test(location.pathname)) return null;
    const id = /(?:^|;\s*)DedeUserID=(\d+)(?=;|$)/.exec(document.cookie)?.[1];
    if (!id) return null;
    const name = document.querySelector('.user-name,[class*=user-name]')?.innerText?.trim()
      || document.querySelector('.user-info,[class*=user-info]')?.innerText?.trim()
      || 'B站 UID ' + id;
    return { id, name };
  })()`,
  // 2026-11-25 真实页面校准：创作中心首页 .description-text 里「小红书账号: xxx」，昵称为同一资料块首行。只读已渲染 DOM，不调用接口。
  xhs: `(()=>{const e=[...document.querySelectorAll('*')].find(x=>x.childElementCount===0&&/小红书账号[:：]/.test(x.textContent||''));if(!e)return null;const id=((e.textContent||'').match(/小红书账号[:：]\\s*(\\S+)/)||[])[1];let c=e;for(let i=0;i<6&&c&&!/关注数/.test(c.innerText||'');i++)c=c.parentElement;const name=((c&&c.innerText)||'').split('\\n').map(x=>x.trim()).find(x=>x&&!/^[\\d.万]+$/.test(x))||'';return id?{id:String(id),name}:null})()`,
  // 2026-11-25 真实页面校准：知乎创作中心顶部自己的头像链接 .AppHeader-profileAvatar → /people/<id>；昵称 .LevelInfoV2-creatorInfo。页面初始会渲染 /people/undefined 占位，需等真实值。
  zhihu: `(()=>{const a=document.querySelector('a.AppHeader-profileAvatar[href*="/people/"]');const id=((a&&a.getAttribute('href'))||'').match(/people\\/([^/?#]+)/)?.[1];const name=((document.querySelector('.LevelInfoV2-creatorInfo')||{}).textContent||'').trim().split('\\n')[0];return id&&id!=='undefined'&&id!=='null'&&name?{id:String(id),name}:null})()`,
  // 2026-11-25 真实页面校准：公众号后台首页页面数据 wx.data（只读已加载变量，不调用接口）。uin 改微信号也不变，作绑定 ID；昵称后附公众号微信号便于人工核对。
  wechat_mp: `(()=>{const d=(window.wx&&window.wx.data)||{};const id=d.uin?String(d.uin):'';const nick=String(d.nick_name_decode||d.nick_name||'').trim();const alias=String(d.alias||d.user_name||'').trim();return id&&nick?{id,name:alias?nick+'（微信号 '+alias+'）':nick}:null})()`,
  // 2026-11-25 真实页面校准：视频号助手首页 .finder-nickname 与 .finder-uniq-id。
  channels: `(()=>{const R=document.querySelector('wujie-app')?.shadowRoot||document;const q=(sel)=>document.querySelector(sel)||R.querySelector(sel);const id=(q('.finder-uniq-id')?.innerText||'').trim();const name=(q('.finder-nickname')?.innerText||'').trim();return id?{id,name}:null})()`,
  // YouTube Studio 频道 ID 优先从当前 /channel/<id> 路径读取，名称来自页头已渲染频道区。
  youtube: `(()=>{const root=document.querySelector('#entity-name,#account-name,#channel-name,[class*=channel-name],[class*=account-name]');const text=root?.innerText||'';const id=(location.pathname.match(/\\/channel\\/([^/?#]+)/)||document.querySelector('a[href*="/channel/"]')?.href.match(/\\/channel\\/([^/?#]+)/)||[])[1];return id?{id:String(id),name:text.trim()}:null})()`,
  // X 只读导航中已渲染的个人主页链接。
  x: `(()=>{const a=document.querySelector('a[data-testid=AppTabBar_Profile_Link],a[aria-label*="Profile"][href^="/"]');const id=(a?.getAttribute('href')?.match(/^\\/([^/?#]+)/)||[])[1];return id?{id:'@'+id,name:'@'+id}:null})()`,
  // Instagram 只读左侧栏或页头已渲染的本人主页链接。
  instagram: `(()=>{const a=[...document.querySelectorAll('a[href^="/"]')].find(e=>{const h=e.getAttribute('href')||'';return /^\\/[A-Za-z0-9._]+\\/$/.test(h)&&(/profile|Profile|头像/.test(e.innerText||e.getAttribute('aria-label')||'')||e.querySelector('img[alt*="profile"],img[alt*="头像"]'))});const id=(a?.getAttribute('href')?.match(/^\\/([^/]+)\\/$/)||[])[1];return id?{id:'@'+id,name:'@'+id}:null})()`,
};

// 身份所在页面：已校准的平台用专门页面，其余沿用登录入口。
export const IDENTITY_URLS = {
  douyin: 'https://creator.douyin.com/creator-micro/home',
  xhs: 'https://creator.xiaohongshu.com/new/home',
  channels: 'https://channels.weixin.qq.com/platform',
  zhihu: 'https://www.zhihu.com/creator',
  csdn: 'https://editor.csdn.net/md/',
  wechat_mp: 'https://mp.weixin.qq.com/',
};
export function identityUrl(platform) { return IDENTITY_URLS[platform] || LOGIN_URLS[platform]; }

export async function readIdentity(session, platform, tabId, { timeoutMs = 15000, intervalMs = 500, nameGraceMs = 5000, sleep = (ms) => new Promise((done) => setTimeout(done, ms)) } = {}) {
  const expression = IDENTITY_EXPRESSIONS[platform] || (await loadAdapter(platform)).identity;
  if (!expression) return null;
  // 页面异步渲染：轮询到读出身份或超时，读不到返回 null。
  // ID 常比名称先出现（如 YouTube Studio 的频道 ID 在地址里、频道名稍后渲染）：读到 ID 后再最多等 nameGraceMs 取名称。
  let value = null;
  let best = null;
  const end = Date.now() + timeoutMs;
  let nameDeadline = null;
  for (;;) {
    try { value = await session.evaluate(tabId, expression); } catch { value = null; }
    if (value?.id) {
      best = value;
      if (String(value.name || '').trim()) break;
      nameDeadline ??= Date.now() + nameGraceMs;
      if (Date.now() >= nameDeadline) break;
    }
    if (Date.now() >= end) break;
    await sleep(intervalMs);
  }
  value = best;
  if (!value?.id) return null;
  return { id: String(value.id), name: String(value.name || '').trim() };
}

export function stageIdentity(db, accountId, identity, checkedAt = new Date().toISOString()) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account) throw new Error('账号不存在');
  if (!identity?.id) {
    db.prepare("UPDATE accounts SET status = 'needs_login', login_required = 1, identity_candidate = NULL, identity_candidate_name = NULL, checked_at = ? WHERE id = ?")
      .run(checkedAt, accountId);
    return { status: 'needs_login', identity: null };
  }
  const matches = !account.remote_id || String(account.remote_id) === String(identity.id);
  db.prepare(`UPDATE accounts SET status = ?, login_required = 0, identity_candidate = ?, identity_candidate_name = ?, checked_at = ? WHERE id = ?`)
    .run(matches ? 'configured' : 'identity_mismatch', String(identity.id), identity.name || '', checkedAt, accountId);
  return { status: matches ? 'configured' : 'identity_mismatch', identity, needsConfirmation: !account.remote_id };
}

export function confirmIdentityBinding(db, accountId, expectedId) {
  const account = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!account) throw new Error('账号不存在');
  if (!account.identity_candidate || String(account.identity_candidate) !== String(expectedId)) throw new Error('待确认身份已变化，请重新体检');
  db.prepare(`UPDATE accounts SET remote_id = identity_candidate, handle = COALESCE(NULLIF(identity_candidate_name,''), handle),
    status = 'configured', status_message = NULL, login_required = 0 WHERE id = ?`).run(accountId);
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
}

export function assertBoundIdentity(account, identity) {
  if (!identity?.id) throw new Error('无法确认');
  if (!account.remote_id || String(identity.id) !== String(account.remote_id)) throw new Error('账号身份不符');
  return true;
}
