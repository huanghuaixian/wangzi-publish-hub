import { collectRendered } from './browser-shared.mjs';

const definition = {
  url: (account) => `https://www.instagram.com/${encodeURIComponent(String(account.remote_id || '').replace(/^@/, ''))}/reels/`,
  expression: `(()=>{const text=document.body.innerText||'';if(/Log in|登录/.test(text)&&!document.querySelector('a[href*="/reel/"]'))return {loggedIn:false};const cards=[...document.querySelectorAll('a[href*="/reel/"]')].map(a=>a.closest('div')||a);const rows=cards.map(c=>{const a=c.matches('a[href*="/reel/"]')?c:c.querySelector('a[href*="/reel/"]');const id=(a?.href.match(/\\/reel\\/([^/?#]+)/)||[])[1];const title=(c.querySelector('[class*=caption]')?.innerText||'').trim();const find=(re)=>(c.innerText.match(re)||[])[1]||null;return {id,title,permalink:a?.href||null,views:find(/(?:播放|Plays?|Views?)\\s*([\\d,.KkMm万]+)/i),likes:find(/(?:赞|Likes?)\\s*([\\d,.KkMm万]+)/i),comments:find(/(?:评论|Comments?)\\s*([\\d,.KkMm万]+)/i),shares:find(/(?:分享|Shares?)\\s*([\\d,.KkMm万]+)/i),saves:find(/(?:收藏|Saves?)\\s*([\\d,.KkMm万]+)/i),raw:{rendered:true}}}).filter(x=>x.id);const followers=(text.match(/([\\d,.KkMm万]+)\\s*(?:followers|粉丝)/i)||[])[1];return {loggedIn:true,followers:followers||null,rows}})()`,
};

export const collectInstagramBrowser = (input) => collectRendered({ ...input, definition });
