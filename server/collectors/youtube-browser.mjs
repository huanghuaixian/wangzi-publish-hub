import { collectRendered } from './browser-shared.mjs';

export const definition = {
  url: (account) => `https://studio.youtube.com/channel/${encodeURIComponent(account.remote_id || '')}/videos/upload`,
  expression: `(()=>{const text=document.body.innerText||'';if(/Sign in|Log in|登录/.test(text)&&!/Channel content|频道内容/.test(text))return {loggedIn:false};const rows=[...document.querySelectorAll('ytcp-video-row')].map(r=>{const a=r.querySelector('a[href*="/video/"]');const id=(a?.href.match(/\\/video\\/([^/?#]+)/)||[])[1];const title=(r.querySelector('#video-title')?.innerText||'').trim();const cell=(name)=>(r.querySelector('.tablecell-'+name)?.innerText||'').trim()||null;return {id,title,permalink:id?'https://youtu.be/'+id:null,views:cell('views'),likes:cell('likes'),comments:cell('comments'),shares:null,saves:null,raw:{rendered:true,date:cell('date')}}}).filter(x=>x.id);return {loggedIn:true,followers:null,rows}})()`,
  followers: {
    url: (account) => `https://studio.youtube.com/channel/${encodeURIComponent(account.remote_id || '')}`,
    expression: `(()=>{const text=document.body.innerText||'';if(/Sign in|Log in|登录/.test(text)&&!document.querySelector('ytcd-channel-facts-item'))return {loggedIn:false};const cards=[...document.querySelectorAll('ytcd-channel-facts-item')];const card=cards.find(e=>/当前订阅人数|Current subscribers/i.test(e.innerText||''));return {loggedIn:true,followers:(card?.querySelector('.metric-value-big')?.innerText||'').trim()||null}})()`,
  },
};

export const collectYoutubeBrowser = (input) => collectRendered({ ...input, definition });
