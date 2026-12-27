import { collectRendered } from './browser-shared.mjs';

const definition = {
  url: 'https://www.threads.net/me',
  expression: `(()=>{const text=document.body.innerText||'';if(/Log in/.test(text)&&!document.querySelector('article'))return {loggedIn:false};const rows=[...document.querySelectorAll('article')].map(c=>{const a=c.querySelector('a[href*="/post/"]');const id=(a?.href.match(/post\\/([^/?#]+)/)||[])[1];const title=(c.querySelector('[data-pressable-container] span')?.innerText||c.innerText.split('\\n')[0]||'').trim();const vals=[...c.querySelectorAll('[role=button]')].map(x=>x.getAttribute('aria-label')||'');const find=(re)=>{const s=vals.find(v=>re.test(v));return (s?.match(/[\\d,.KkMm]+/)||[])[0]||null};return {id,title,permalink:a?.href||null,views:find(/view/i),likes:find(/like/i),comments:find(/repl/i),shares:find(/repost|share/i),saves:null,raw:{rendered:true}}}).filter(x=>x.id);const followers=(text.match(/([\\d,.KkMm]+)\\s+followers/i)||[])[1];return {loggedIn:true,followers:followers||null,rows}})()`,
};

export const collectThreads = (input) => collectRendered({ ...input, definition });
