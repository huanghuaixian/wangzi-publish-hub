import { collectRendered } from './browser-shared.mjs';

export const definition = {
  url: 'https://channels.weixin.qq.com/platform/post/list',
  // 登录失效时页面会跳到 /login.html，扫码框在 iframe 里，正文里没有「扫码登录」，必须按地址判断（2026-11-28 实测）
  expression: `(()=>{if(typeof location!=='undefined'&&/\\/login/.test(location.pathname))return {loggedIn:false};const R=document.querySelector('wujie-app')?.shadowRoot;const text=(R?.textContent||document.body.innerText||'');if(!R&&/扫码登录|请登录/.test(text))return {loggedIn:false};
    const rows=[...(R?.querySelectorAll('.post-feed-item')||[])].map(c=>{const title=(c.querySelector('[class*=title]')?.innerText||c.innerText.split('\\n')[0]||'').trim();const values={};
      for(const d of c.querySelectorAll('.data-item')){const h=d.innerHTML||'';const k=/eyes/.test(h)?'views':/outlined-like/.test(h)?'likes':/comment/.test(h)?'comments':/share/.test(h)?'shares':/thumb/.test(h)?'recommend':'';if(k)values[k]=d.innerText.trim()}
      return {id:c.getAttribute('data-id')||title,title,permalink:null,views:values.views,likes:values.likes,comments:values.comments,shares:values.shares,saves:null,raw:{推荐:values.recommend??null}}});
    return {loggedIn:true,followers:null,rows}})()`,
  followers: {
    url: 'https://channels.weixin.qq.com/platform',
    expression: `(()=>{if(typeof location!=='undefined'&&/\\/login/.test(location.pathname))return {loggedIn:false,followers:null};const clean=v=>String(v||'').replace(/[\u200B-\u200D\uFEFF]/g,'').trim();const R=document.querySelector('wujie-app')?.shadowRoot;for(const root of [document,R].filter(Boolean)){for(const box of root.querySelectorAll('.second-info')){const label=[...box.querySelectorAll('span')].find(node=>clean(node.textContent)==='关注者');const value=box.querySelector('.finder-info-num');if(label&&value)return {loggedIn:true,followers:clean(value.textContent)||null}}}const text=(R?.textContent||document.body.innerText||'');return {loggedIn:!/扫码登录|请登录/.test(text),followers:null}})()`,
  },
};

export const collectChannels = (input) => collectRendered({ ...input, definition });
