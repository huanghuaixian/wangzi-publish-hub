import { collectRendered } from './browser-shared.mjs';

export const definition = {
  url: (account) => `https://x.com/${encodeURIComponent(String(account.remote_id || '').replace(/^@/, ''))}`,
  expression: `(()=>{const text=document.body.innerText||'';if(/Log in|Sign up|登录/.test(text)&&!document.querySelector('article'))return {loggedIn:false};const rows=[...document.querySelectorAll('article')].map(a=>{const link=a.querySelector('a[href*="/status/"] time')?.closest('a');const id=(link?.href.match(/\\/status\\/(\\d+)/)||[])[1];const title=(a.querySelector('[data-testid=tweetText]')?.innerText||'').trim();const number=(e)=>e?.getAttribute('aria-label')?.match(/[\\d,.KkMm万]+/)?.[0]||null;const metric=(testid)=>number(a.querySelector('[data-testid="'+testid+'"]'));const impressions=number(a.querySelector('a[href*="/analytics"]'));return {id,title,permalink:link?.href||null,publishedAt:a.querySelector('time')?.getAttribute('datetime')||null,views:impressions,likes:metric('like'),comments:metric('reply'),shares:metric('retweet'),saves:metric('bookmark'),raw:{rendered:true,metric_kind:'impressions',impressions}}}).filter(x=>x.id);const followerLink=document.querySelector('a[href$="/verified_followers"],a[href$="/followers"]');const followers=((followerLink?.innerText||'').match(/([\\d,.KkMm万]+)\\s*(?:Followers|关注者)/i)||[])[1];return {loggedIn:true,followers:followers||null,rows}})()`,
};

export const collectXBrowser = (input) => collectRendered({ ...input, definition });
