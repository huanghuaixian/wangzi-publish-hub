import { collectRendered } from './browser-shared.mjs';

const definition = {
  url: 'https://www.pinterest.com/me/_created/',
  expression: `(()=>{const text=document.body.innerText||'';if(/Log in/.test(text)&&!document.querySelector('[data-test-id=pin]'))return {loggedIn:false};const rows=[...document.querySelectorAll('[data-test-id=pin]')].map(c=>{const a=c.querySelector('a[href*="/pin/"]');const id=(a?.href.match(/pin\\/(\\d+)/)||[])[1];const title=(c.querySelector('[data-test-id*=title]')?.innerText||c.innerText.split('\\n')[0]||'').trim();const find=(re)=>(c.innerText.match(re)||[])[1]||null;const impressions=find(/Impressions\\s*([\\d,.KkMm]+)/i);const saves=find(/Saves\\s*([\\d,.KkMm]+)/i);const clicks=find(/(?:Outbound )?Clicks\\s*([\\d,.KkMm]+)/i);return {id,title,permalink:a?.href||null,views:impressions,likes:null,comments:null,shares:null,saves,raw:{metric_kind:'impressions',impressions,outbound_clicks:clicks}}}).filter(x=>x.id);const followers=(text.match(/([\\d,.KkMm]+)\\s+followers/i)||[])[1];return {loggedIn:true,followers:followers||null,rows}})()`,
};

export const collectPinterest = (input) => collectRendered({ ...input, definition });
