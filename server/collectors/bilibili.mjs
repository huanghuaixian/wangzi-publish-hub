import { collectRendered } from './browser-shared.mjs';

export const definition = {
  url: 'https://member.bilibili.com/platform/upload-manager/article',
  expression: `(()=>{const text=document.body.innerText||'';if(/登录后使用|扫码登录/.test(text)&&!/稿件管理/.test(text))return {loggedIn:false};
    const cards=[...document.querySelectorAll('.archive-card,.article-card,[class*=archive-card],[class*=article-card]')];
    const rows=cards.map(c=>{const a=c.querySelector('a[href*="/video/BV"]');const id=(a?.href.match(/video\\/(BV\\w+)/)||[])[1]||c.getAttribute('data-bvid');const title=(c.querySelector('a.name,[class*=title],a[title]')?.innerText||a?.getAttribute('title')||'').trim();
      const stat=(name)=>(c.querySelector('.view-stat[title="'+name+'"] .icon-text')?.innerText||'').trim()||null;return {id,title,permalink:id?'https://www.bilibili.com/video/'+id:null,
        views:stat('播放'),comments:stat('评论'),likes:stat('点赞'),saves:stat('收藏'),shares:stat('分享'),raw:{投币:stat('硬币'),弹幕:stat('弹幕')}}}).filter(x=>x.id);
    return {loggedIn:true,followers:null,rows}})()`,
  followers: {
    url: (account) => {
      const remoteId = String(account?.remote_id ?? '');
      if (!/^\d+$/.test(remoteId)) throw new Error('B站账号缺少有效 UID');
      return `https://space.bilibili.com/${remoteId}`;
    },
    expression: `(()=>{const clean=v=>String(v||'').replace(/[\u200B-\u200D\uFEFF]/g,'').trim();const leaf=e=>![...e.children].some(c=>clean(c.textContent)===clean(e.textContent));const exact=(root,label)=>[...root.querySelectorAll('*')].some(e=>clean(e.textContent)===label);const depth=e=>{for(let n=e.parentElement,d=0;n&&d<6;n=n.parentElement,d+=1)if(exact(n,'关注数')&&exact(n,'粉丝数')&&exact(n,'获赞数')&&exact(n,'播放数'))return d;return Infinity};const label=[...document.querySelectorAll('*')].filter(e=>clean(e.textContent)==='粉丝数'&&leaf(e)).map(e=>[e,depth(e)]).filter(([,d])=>Number.isFinite(d)).sort((a,b)=>a[1]-b[1])[0]?.[0];if(!label){const text=document.body.innerText||'';return {loggedIn:!/登录后使用|扫码登录/.test(text),followers:null}};for(let n=label.parentElement,d=0;n&&d<5;n=n.parentElement,d+=1){const value=[...n.querySelectorAll('*')].find(e=>/^(?:[\\d,.]+|--|—)$/.test(clean(e.textContent))&&leaf(e));if(value)return {loggedIn:true,followers:clean(value.textContent)}}return {loggedIn:true,followers:null}})()`,
  },
};

export const collectBilibili = (input) => collectRendered({ ...input, definition });
