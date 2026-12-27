import { evaluate, setFiles, sleep, waitFor, setValue, fire } from '../cdp.js';
import { checkTitle } from './common.js';

const TITLE = `document.querySelector('input[placeholder="请输入稿件标题"]')`;
// 定时发布：打开开关 → 日历里点日期（跨月就翻页）→ 时间面板点小时、分钟
const TC = '.time-container';
async function schedule(ctx) {
  const T = ctx.tabId, s = ctx.schedule;
  await evaluate(T, `(()=>{const w=document.querySelector('${TC} .switch-container'); if(!w.classList.contains('switch-container-active')) w.click(); return 1})()`);
  if (!await waitFor(T, `!!document.querySelector('${TC} .date-picker-date')`, 5000)) { ctx.fail('定时发布的开关没打开'); return; }
  const tz = await evaluate(T, `(document.querySelector('${TC} .bcc-select-input-inner')||{}).value||''`);
  if (!/UTC\+08:00/.test(tz)) ctx.note(`B 站定时的时区是「${tz}」，不是北京时间，请检查`);

  await fire(T, `document.querySelector('${TC} .date-picker-date')`); await sleep(500);
  const want = `${s.y}年${s.m}月`;
  for (let i = 0; i < 3; i++) {
    const title = await evaluate(T, `(document.querySelector('${TC} .date-picker-nav-title')||{}).textContent||''`);
    if (title.trim() === want) break;
    await fire(T, `document.querySelector('${TC} .next-btn-day')`); await sleep(400);
  }
  await fire(T, `[...document.querySelectorAll('${TC} .date-wrp .date-item, ${TC} .date-wrp .date-item-selected')].find(e=>e.textContent.trim()==='${s.d}')`);
  await sleep(500);

  await fire(T, `document.querySelector('${TC} .date-picker-timer')`); await sleep(500);
  const col = (i, v) => `[...(document.querySelectorAll('${TC} .time-picker-panel-select-wrp')[${i}]||{children:[]}).children].find(e=>e.textContent.trim()==='${String(v).padStart(2, '0')}')`;
  await fire(T, col(0, s.hh)); await sleep(400);
  await fire(T, col(1, s.mm)); await sleep(400);
  await fire(T, `document.querySelector('${TC} .date-picker-timer')`); await sleep(400);   // 收起时间面板

  const got = await evaluate(T, `[...document.querySelectorAll('${TC} .date-show')].map(e=>e.textContent.trim()).join(' ')`);
  if (got === s.text) ctx.log(`定时发布：${got}`);
  else ctx.fail(`定时没设对：页面上是「${got}」，应该是「${s.text}」`);
}

export default {
  id: 'bilibili',
  name: 'B 站',
  url: 'https://member.bilibili.com/platform/upload/video/frame',
  ready: `!!document.querySelector('.bcc-upload-wrapper input[type=file]')`,

  async fill(ctx) {
    const { tabId: T, p } = ctx;
    await setFiles(T, `document.querySelector('.bcc-upload-wrapper input[type=file]')`, [ctx.video]);
    ctx.log('视频开始上传');
    if (!await waitFor(T, `!!${TITLE}`, 30000)) throw new Error('上传后没有出现稿件表单');
    await sleep(1500);

    await setValue(T, TITLE, p.title);
    await sleep(300);
    await checkTitle(ctx, `${TITLE}.value`, p.title);

    const desc = await evaluate(T, `(()=>{const ed=[...document.querySelectorAll('.ql-editor')].find(e=>(e.dataset.placeholder||'').startsWith('填写更全面'));
      const q=ed && ed.closest('.ql-container').__quill; if(!q) return null; q.setText(${JSON.stringify(p.desc)}); return ed.innerText.length})()`);
    if (desc == null) ctx.fail('简介编辑器没找到，简介没有填');
    else ctx.log(`简介：${p.desc.length} 字`);

    await ctx.fillBilibiliTags();
    await ctx.fillBilibiliOptions?.();
    if (ctx.schedule) await schedule(ctx);
    ctx.note('分区需人工确认');
    if (p.declare_ai_generated !== true) ctx.note('还需要你选「创作声明」（必填）');
  },

  uploadDone: `document.querySelector('.task-selected .task-status-success .text')?.textContent.trim() === '上传完成'`,
  async afterUpload(ctx) {
    await ctx.fillBilibiliCover();
  },

  // 发布后回传链接：稿件管理页的接口能直接拿到 BV 号、状态和定时时间
  links: {
    url: 'https://member.bilibili.com/platform/upload-manager/article',
    ready: `location.hostname === 'member.bilibili.com' && document.readyState === 'complete'`,
    async collect(T, p) {
      const list = await evaluate(T, `fetch('/x/web/archives?status=is_pubing%2Cpubed%2Cnot_pubed&pn=1&ps=30&coop=1',{credentials:'include'})
        .then(r=>r.json()).then(d=>(d.data&&d.data.arc_audits||[]).map(a=>a.Archive))`);
      const a = (list || []).find(x => x.title === p.title);
      if (!a) return null;
      const sched = a.dtime && a.dtime * 1000 > Date.now();
      return { status: sched ? '定时' : (a.state === 0 ? '已发布' : a.state_desc), url: `https://www.bilibili.com/video/${a.bvid}`, time: (sched ? a.dtime : a.ptime) * 1000 };
    },
  },
};
