import { collectRendered } from './browser-shared.mjs';

const definition = {
  url: 'https://www.linkedin.com/in/me/recent-activity/all/',
  expression: `(()=>{const text=document.body.innerText||'';if(/Sign in/.test(text)&&!/Recent activity/.test(text))return {loggedIn:false};const cards=[...document.querySelectorAll('[data-urn*=activity],[class*=content-list-item]')];const rows=cards.map(c=>{const a=c.querySelector('a[href*="/posts/"],a[href*="/feed/update/"]');const title=(c.querySelector('[class*=commentary],[class*=text]')?.innerText||'').trim();const find=(re)=>(c.innerText.match(re)||[])[1]||null;const impressions=find(/([\\d,.KkMm]+)\\s+(?:impressions|views)/i);const reactions=find(/([\\d,.KkMm]+)\\s+reactions?/i);const comments=find(/([\\d,.KkMm]+)\\s+comments?/i);const reposts=find(/([\\d,.KkMm]+)\\s+(?:reposts?|shares?)/i);return {id:c.getAttribute('data-urn')||a?.href,title,permalink:a?.href||null,views:impressions,likes:reactions,comments,shares:reposts,saves:null,raw:{metric_kind:'impressions',impressions,reactions}}}).filter(x=>x.id);const followers=(text.match(/([\\d,.KkMm]+)\\s+(?:followers|connections)/i)||[])[1];return {loggedIn:true,followers:followers||null,rows}})()`,
};

export const collectLinkedin = (input) => collectRendered({ ...input, definition });
