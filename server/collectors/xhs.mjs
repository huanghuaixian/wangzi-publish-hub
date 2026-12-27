import { collectRendered } from './browser-shared.mjs';

export const definition = {
  url: 'https://creator.xiaohongshu.com/new/note-manager',
  async beforeRead(session, tabId, sleep) {
    // 只滚动已渲染列表一次，按正常浏览节奏等待；单次读取最多 20 条。
    await session.evaluate(tabId, `(()=>{let p=document.querySelector('.note-card')?.parentElement;while(p&&!(/auto|scroll/.test(getComputedStyle(p).overflowY)&&p.scrollHeight>p.clientHeight))p=p.parentElement;if(p)p.scrollTop=Math.min(p.scrollTop+p.clientHeight,p.scrollHeight);else window.scrollBy(0,window.innerHeight*.8);return true})()`);
    await sleep(1500);
  },
  expression: `(()=>{const text=document.body.innerText||'';const cards=[...document.querySelectorAll('.note-card')].slice(0,20);if(!cards.length&&/扫码登录|手机号登录|验证码登录/.test(text))return {loggedIn:false};
    const rows=cards.map(c=>{let id='';try{id=JSON.parse(c.getAttribute('data-impression')).noteTarget.value.noteId}catch{}const stats=[...c.querySelectorAll('.note-card__stat')].map(x=>x.innerText.trim());
      return {id,title:(c.querySelector('.note-card__title')?.innerText||'').trim(),permalink:id?'https://www.xiaohongshu.com/explore/'+id:null,
        views:stats[0]??null,comments:stats[1]??null,likes:stats[2]??null,saves:stats[3]??null,shares:stats[4]??null,raw:{rendered:true}}}).filter(x=>x.id);
    return {loggedIn:true,followers:null,rows}})()`,
  followers: {
    url: 'https://creator.xiaohongshu.com/new/home',
    expression: `(()=>{const text=document.body.innerText||'';if(/扫码登录|手机号登录|验证码登录/.test(text)&&!/粉丝数/.test(text))return {loggedIn:false};const label=[...document.querySelectorAll('span')].find(e=>(e.innerText||'').trim()==='粉丝数');return {loggedIn:true,followers:(label?.parentElement?.querySelector('.numerical')?.innerText||'').trim()||null}})()`,
  },
};

export const collectXhs = (input) => collectRendered({ ...input, definition });
