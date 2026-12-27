import { collectRendered } from './browser-shared.mjs';

const definition = {
  url: 'https://business.facebook.com/latest/content',
  expression: `(()=>{const text=document.body.innerText||'';if(/Log in|登录/.test(text)&&!/Content|内容/.test(text))return {loggedIn:false};const cards=[...document.querySelectorAll('[data-testid*=post-row],[class*=content-card],[class*=post-card]')];const rows=cards.map(c=>{const a=c.querySelector('a[href*="/posts/"],a[href*="/reel/"],a[href*="/videos/"]');const id=(a?.href.match(/\\/(?:posts|reel|videos)\\/([^/?#]+)/)||[])[1]||c.getAttribute('data-post-id');const title=(c.querySelector('[class*=caption],[class*=title]')?.innerText||'').trim();const find=(re)=>(c.innerText.match(re)||[])[1]||null;return {id,title,permalink:a?.href||null,views:find(/(?:播放|Plays?|Views?)\\s*([\\d,.KkMm万]+)/i),likes:find(/(?:心情|Reactions?)\\s*([\\d,.KkMm万]+)/i),comments:find(/(?:评论|Comments?)\\s*([\\d,.KkMm万]+)/i),shares:find(/(?:分享|Shares?)\\s*([\\d,.KkMm万]+)/i),saves:null,raw:{rendered:true}}}).filter(x=>x.id);const followers=(text.match(/(?:关注者|Followers?)\\s*([\\d,.KkMm万]+)/i)||[])[1];return {loggedIn:true,followers:followers||null,rows}})()`,
};

export const collectFacebookBrowser = (input) => collectRendered({ ...input, definition });
