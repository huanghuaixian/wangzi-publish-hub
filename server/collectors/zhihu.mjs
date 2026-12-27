import { collectRendered } from './browser-shared.mjs';

export const definition = {
  url: 'https://www.zhihu.com/creator/manage/creation/pin',
  expression: `(()=>{const text=document.body.innerText||'';if(/登录即可|扫码登录/.test(text)&&!/内容管理/.test(text))return {loggedIn:false};const cards=[...document.querySelectorAll('.CreationManage-CreationCard')];const rows=cards.map(c=>{const a=c.querySelector('a[href*="/pin/"]');const id=(a?.href.match(/\\/pin\\/(\\d+)/)||[])[1];const metric=(label)=>{const e=[...c.querySelectorAll('*')].find(x=>(x.innerText||'').trim()===label);return (e?.parentElement?.innerText.match(/([\\d,.Ww万]+)\\s*/)||[])[1]||null};const title=(c.querySelector('[class*=Content]')?.innerText||c.innerText.split('\\n')[0]||'').trim();return {id,title,permalink:a?.href||null,views:metric('被浏览'),likes:metric('赞同'),comments:metric('评论'),shares:metric('转发'),saves:metric('喜欢'),raw:{rendered:true}}}).filter(x=>x.id);return {loggedIn:true,followers:null,rows}})()`,
  followers: {
    url: 'https://www.zhihu.com/creator',
    expression: `(()=>{const clean=v=>String(v||'').replace(/[\u200B-\u200D\uFEFF]/g,'').trim();const leaf=e=>![...e.children].some(c=>clean(c.textContent)===clean(e.textContent));const exact=(root,label)=>[...root.querySelectorAll('*')].some(e=>clean(e.textContent)===label);const depth=e=>{for(let n=e.parentElement,d=0;n&&d<6;n=n.parentElement,d+=1)if(exact(n,'赞同')&&exact(n,'评论')&&exact(n,'收藏')&&exact(n,'关注者'))return d;return Infinity};const label=[...document.querySelectorAll('*')].filter(e=>clean(e.textContent)==='关注者'&&leaf(e)).map(e=>[e,depth(e)]).filter(([,d])=>Number.isFinite(d)).sort((a,b)=>a[1]-b[1])[0]?.[0];if(!label){const text=document.body.innerText||'';return {loggedIn:!/登录即可|扫码登录/.test(text),followers:null}};for(let n=label.parentElement,d=0;n&&d<5;n=n.parentElement,d+=1){const value=[...n.querySelectorAll('*')].find(e=>/^(?:[\\d,.]+|--|—)$/.test(clean(e.textContent))&&leaf(e));if(value)return {loggedIn:true,followers:clean(value.textContent).replaceAll(',','')}}return {loggedIn:true,followers:null}})()`,
  },
};

export const collectZhihu = (input) => collectRendered({ ...input, definition });
