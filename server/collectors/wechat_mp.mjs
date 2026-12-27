import { collectRendered } from './browser-shared.mjs';

const HOME_URL = 'https://mp.weixin.qq.com/';
const HOME_POLLS = 15;
const HOME_POLL_INTERVAL_MS = 1000;

async function readHomeState(session, tabId) {
  return session.evaluate(tabId, `(()=>{const hasLocation=typeof location!=='undefined';if(!hasLocation)return{ready:false,settled:false};const data=(globalThis.window?.wx&&globalThis.window.wx.data)||{};const url=new URL(location.href);const bodyLength=String(document.body?.innerText||'').trim().length;const onHome=location.pathname==='/cgi-bin/home';return{ready:onHome&&!!url.searchParams.get('token')&&!!data.uin,settled:!onHome&&bodyLength>=80}})()`);
}

async function waitForHome(session, tabId, sleep) {
  for (let poll = 0; poll < HOME_POLLS; poll += 1) {
    const state = await readHomeState(session, tabId);
    if (state?.ready) return true;
    if (state?.settled) return false;
    if (poll < HOME_POLLS - 1) await sleep(HOME_POLL_INTERVAL_MS);
  }
  return false;
}

async function openPublishRecords(session, tabId, sleep) {
  if (!await waitForHome(session, tabId, sleep)) return;
  const navigating = await session.evaluate(tabId, `(()=>{const data=(globalThis.window?.wx&&globalThis.window.wx.data)||{};const token=new URL(location.href).searchParams.get('token');if(location.pathname!=='/cgi-bin/home'||!token||!data.uin)return false;location.href='/cgi-bin/appmsgpublish?token='+encodeURIComponent(token);return true})()`);
  if (!navigating) return;
  for (let poll = 0; poll < HOME_POLLS; poll += 1) {
    const state = await session.evaluate(tabId, `(()=>{const url=new URL(location.href);const bodyLength=String(document.body?.innerText||'').trim().length;const onRecords=location.pathname==='/cgi-bin/appmsgpublish';return{ready:onRecords&&!!url.searchParams.get('token')&&bodyLength>=80,settled:!onRecords&&bodyLength>=80}})()`);
    if (state?.ready || state?.settled) return;
    if (poll < HOME_POLLS - 1) await sleep(HOME_POLL_INTERVAL_MS);
  }
}

export const definition = {
  url: HOME_URL,
  beforeRead: openPublishRecords,
  expression: String.raw`(()=>{
    const hasLocation=typeof location!=='undefined';
    const current=hasLocation?new URL(location.href):null;
    const bodyLength=String(document.body?.innerText||'').trim().length;
    const loggedIn=!hasLocation||(location.pathname==='/cgi-bin/appmsgpublish'&&!!current.searchParams.get('token')&&bodyLength>=80);
    if(!loggedIn)return{loggedIn:false};
    const clean=value=>String(value||'').replace(/[\u200b-\u200d\ufeff]/g,'').replace(/\s+/g,' ').trim();
    const number='([\\d,.]+(?:\\.\\d+)?\\s*(?:万|亿|[WwKkMm])?)';
    const metric=(text,labels)=>{
      for(const label of labels){
        const after=text.match(new RegExp(label+'\\s*[:：]?\\s*'+number,'i'));
        if(after)return after[1].replace(/\s+/g,'');
        const before=text.match(new RegExp(number+'\\s*'+label,'i'));
        if(before)return before[1].replace(/\s+/g,'');
      }
      return null;
    };
    const publicLink=anchor=>{
      try{
        const url=new URL(anchor.href,location.href);
        if(url.hostname!=='mp.weixin.qq.com'||!(url.pathname==='/s'||url.pathname.startsWith('/s/')))return null;
        url.searchParams.delete('token');
        url.hash='';
        return url.href;
      }catch{return null}
    };
    const cardOf=anchor=>{
      let fallback=anchor.closest?.('.weui-desktop-publish__item,.weui-desktop-card,.publish-item,.appmsg-item,[class*=publish_item],[class*=appmsg_item]')||anchor.parentElement;
      for(let node=anchor.parentElement,depth=0;node&&depth<8;node=node.parentElement,depth+=1){
        const text=clean(node.innerText||node.textContent);
        if(text.length>4000)break;
        if(/(?:阅读|在看|点赞|分享|发表时间|群发时间|留言|评论)\s*[:：]?\s*[\d,.万亿WwKkMm]+/.test(text))return node;
        if(/(?:weui-desktop-publish__item|publish-item|appmsg-item|publish_item|appmsg_item)/.test(String(node.className||'')))fallback=node;
      }
      return fallback;
    };
    const titleOf=(anchor,card)=>{
      const selectors='.weui-desktop-publish__title,.weui-desktop-card__title,[class*=publish][class*=title],[class*=appmsg][class*=title],[class*=title]';
      const values=[anchor.getAttribute?.('title'),anchor.innerText,anchor.textContent,card?.querySelector?.(selectors)?.innerText,card?.querySelector?.(selectors)?.textContent]
        .map(clean).filter(value=>value&&!/^(?:阅读|在看|点赞|分享|留言|评论|详情)$/.test(value)&&value.length<=300);
      return values.sort((a,b)=>b.length-a.length)[0]||'';
    };
    const rowsByLink=new Map();
    for(const anchor of document.querySelectorAll('a[href]')){
      const permalink=publicLink(anchor);
      if(!permalink)continue;
      const card=cardOf(anchor);
      const text=clean(card?.innerText||card?.textContent);
      const title=titleOf(anchor,card);
      const url=new URL(permalink);
      const mid=url.searchParams.get('mid');
      const idx=url.searchParams.get('idx');
      const published=text.match(/(20\d{2})[年\-/.](\d{1,2})[月\-/.](\d{1,2})日?(?:\s+(\d{1,2})[:：](\d{2}))?/);
      const publishedAt=published?published[1]+'-'+published[2].padStart(2,'0')+'-'+published[3].padStart(2,'0')+(published[4]?' '+published[4].padStart(2,'0')+':'+published[5]:''):null;
      const wows=metric(text,['在看']);
      const thumbsUp=metric(text,['点赞']);
      const row={
        id:card?.getAttribute?.('data-id')||(mid?(idx?mid+':'+idx:mid):permalink),title,permalink,publishedAt,
        views:metric(text,['阅读']),likes:wows||thumbsUp,comments:metric(text,['留言','评论']),shares:metric(text,['分享']),saves:null,
        raw:{rendered:true,wechat:{wows,thumbsUp}},
      };
      const previous=rowsByLink.get(permalink);
      if(!previous||row.title.length>previous.title.length)rowsByLink.set(permalink,row);
    }
    return{loggedIn:true,followers:null,rows:[...rowsByLink.values()].filter(row=>row.id&&row.title)};
  })()`,
  // 后台首页个人信息卡片中，总用户数位于 DIV.weui-desktop-user_num（裸文本「总用户数」）下的
  // DIV.weui-desktop-user_sum（如「2,468」），旁边可能有「+3」等日增角标，只取开头数字。
  followers: {
    url: HOME_URL,
    beforeRead: async (session, tabId, sleep) => { await waitForHome(session, tabId, sleep); },
    expression: String.raw`(()=>{
      const hasLocation=typeof location!=='undefined';
      const data=(globalThis.window?.wx&&globalThis.window.wx.data)||{};
      const current=hasLocation?new URL(location.href):null;
      const loggedIn=!hasLocation||(location.pathname==='/cgi-bin/home'&&!!current.searchParams.get('token')&&!!data.uin);
      if(!loggedIn)return{loggedIn:false,followers:null};
      const clean=value=>String(value||'').replace(/[​-‍﻿]/g,'').replace(/\s+/g,' ').trim();
      for(const box of document.querySelectorAll('.weui-desktop-user_num')){
        const own=clean([...(box.childNodes||[])].filter(node=>node.nodeType===3).map(node=>node.textContent).join(''));
        if(own!=='总用户数'&&!clean(box.textContent).startsWith('总用户数'))continue;
        const match=clean(box.querySelector('.weui-desktop-user_sum')?.textContent).match(/^(\d[\d,]*)/);
        return{loggedIn:true,followers:match?match[1]:null};
      }
      return{loggedIn:true,followers:null};
    })()`,
  },
};

export const collectWechatMp = (input) => collectRendered({ ...input, definition });
