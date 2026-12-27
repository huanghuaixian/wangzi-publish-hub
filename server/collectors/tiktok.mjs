import { collectRendered } from './browser-shared.mjs';

const definition = {
  url: 'https://www.tiktok.com/tiktokstudio/content',
  expression: `(()=>{const text=document.body.innerText||'';if(/Log in|Sign up/.test(text)&&!/Content/.test(text))return {loggedIn:false};const cards=[...document.querySelectorAll('[data-e2e*=video-card],[class*=video-card]')];const rows=cards.map(c=>{const a=c.querySelector('a[href*="/video/"]');const id=(a?.href.match(/video\\/(\\d+)/)||[])[1]||c.getAttribute('data-video-id');const title=(c.querySelector('[class*=caption],[class*=title]')?.innerText||'').trim();const vals=[...c.querySelectorAll('[class*=metric],[class*=stat]')].map(x=>x.innerText.trim());return {id,title,permalink:a?.href||null,views:vals[0]??null,likes:vals[1]??null,comments:vals[2]??null,shares:vals[3]??null,saves:vals[4]??null,raw:{rendered:true}}}).filter(x=>x.id);const followers=(text.match(/Followers\\s*([\\d,.KkMm]+)/)||[])[1];return {loggedIn:true,followers:followers||null,rows}})()`,
};

export const collectTiktok = (input) => collectRendered({ ...input, definition });
