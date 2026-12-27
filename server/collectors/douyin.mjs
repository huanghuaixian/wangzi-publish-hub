import { collectRendered } from './browser-shared.mjs';

export const definition = {
  url: 'https://creator.douyin.com/creator-micro/content/manage',
  expression: `(()=>{const text=document.body.innerText||'';if(/扫码登录|手机号登录/.test(text)&&!/作品管理/.test(text))return {loggedIn:false};
    const rows=[];for(const c of document.querySelectorAll('[class*=video-card-info]')){const k=Object.keys(c).find(x=>x.startsWith('__reactFiber'));let f=c[k],v=null;
      for(let i=0;i<25&&f&&!v;i++,f=f.return){const p=f.memoizedProps;if(p)v=Object.values(p).find(x=>x&&typeof x==='object'&&x.aweme_id&&x.desc!==undefined)}
      if(v)rows.push({id:String(v.aweme_id),title:v.item_title||v.desc||'',permalink:'https://www.douyin.com/video/'+v.aweme_id,publishedAt:v.create_time?new Date(v.create_time*1000).toISOString():null,
        views:v.statistics?.play_count,likes:v.statistics?.digg_count,comments:v.statistics?.comment_count,shares:v.statistics?.share_count,saves:v.statistics?.collect_count,raw:{status:v.status||null}})}
    return {loggedIn:true,followers:null,rows}})()`,
  followers: {
    url: 'https://creator.douyin.com/creator-micro/home',
    expression: `(()=>{const clean=v=>String(v||'').replace(/[\u200B-\u200D\uFEFF]/g,'').trim();for(const item of document.querySelectorAll('[class*=statics-item]')){const value=item.querySelector('[class*=number]');if(!value)continue;const number=clean(value.textContent);const label=clean(item.textContent).replace(number,'').trim();if(label.startsWith('粉丝'))return {loggedIn:true,followers:number||null}}const text=document.body.innerText||'';return {loggedIn:!/扫码登录|手机号登录/.test(text),followers:null}})()`,
  },
};

export const collectDouyin = (input) => collectRendered({ ...input, definition });
