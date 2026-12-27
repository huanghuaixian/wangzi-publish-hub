import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor, publishActionFor, oneClickPlan, runSequential, summarizePublishedResults } from '../publish-utils.mjs';
import { BUSINESSES, PLATFORM_NAMES, PLATFORM_SHORT, PLATFORM_COLORS, STATE_NAMES, TRIGGER_NAMES, COLLECT_STATUS_NAMES, TITLE_TYPE_NAMES, HOOK_NAMES, VERDICT_NAMES, ARTICLE_STEPS, ZHIHU_ARTICLE_STEPS, ARTICLE_PLATFORM_STATES, PACKAGE_STATUS_CLASSES } from '../lib/constants';
import { formatNumber, xWeightedLength, formatDate, formatBeijingDate, formatDuration, videoRatio, resolutionLabel, businessName, beijingTodayCursor, calendarDateKey, packageCopyStats } from '../lib/format';
import { queryString, useApi, apiMutation } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, StatusTag, MetricValue, Kpi, Loading } from '../components/Common';
import { ConfirmModal, InputModal } from '../components/Modal';
import { useToast } from '../components/Toast';
export function Articles({ apiBase, initialPlatform, initialArticle }: any) {
  const articlesApi = useApi(apiBase, '/articles?account=ai-wechat-main');
  const defaultsApi = useApi(apiBase, '/settings/wechat-article');
  const taskApi = useApi(apiBase, '/article-fill-task?account=ai-wechat-main');
  const zhihuTaskApi = useApi(apiBase, '/article-fill-task?account=ai-zhihu-main');
  const articlePlatformsApi = useApi(apiBase, '/article-platforms');
  const [platform, setPlatform] = useState(initialPlatform === 'zhihu' ? 'zhihu' : 'wechat_mp');
  const taskSource = platform === 'zhihu' ? zhihuTaskApi : taskApi;
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [clearTarget, setClearTarget] = useState<string | null>(null);
  const [refillTarget, setRefillTarget] = useState<{ platform: string; stale: boolean } | null>(null);
  const toast = useToast();
  const [selectedId, setSelectedId] = useState(initialArticle || '');
  const [statusFilter, setStatusFilter] = useState('');
  const [fields, setFields] = useState<any>({ title: '', author: '', summary: '', reviewed: false });
  const [zhihuFields, setZhihuFields] = useState<any>({ title: '', topics: [], reviewed: false, import_mode: 'markdown' });
  const [preflight, setPreflight] = useState<any>(null);
  const [filling, setFilling] = useState(false);
  const [notice, setNotice] = useState('');
  const [batchPlatforms, setBatchPlatforms] = useState<string[]>([]);
  const [batchReviewed, setBatchReviewed] = useState(false);
  const [batchResults, setBatchResults] = useState<any[]>([]);
  const articles = articlesApi.data || [];
  const selected = articles.find((item: any) => item.id === selectedId) || articles[0];
  const filtered = statusFilter ? articles.filter((item: any) => statusFilter === 'ready' ? item.fillable : statusFilter === 'zhihu' ? item.platforms?.zhihu?.state === 'transferable' : !item.fillable) : articles;
  useEffect(() => {
    if (!selectedId && articles[0]) setSelectedId(articles[0].id);
    if (selectedId && articles.length && !articles.some((item: any) => item.id === selectedId)) setSelectedId(articles[0].id);
  }, [articles, selectedId]);
  useEffect(() => {
    if (!selected) return;
    setFields({ title: selected.title, author: defaultsApi.data?.author || selected.author || '', summary: selected.summary || '', reviewed: false });
    setZhihuFields({ title: selected.title, topics: [], reviewed: false, import_mode: 'markdown' });
    setPreflight(null); setNotice(''); setBatchReviewed(false); setBatchResults([]);
  }, [selected?.id, defaultsApi.data?.author]);
  useEffect(() => {
    if (!selected || platform !== 'wechat_mp') return;
    let active = true;
    const timer = window.setTimeout(() => {
      apiMutation(apiBase, `/articles/${selected.id}/preflight`, 'POST', fields)
        .then((result) => { if (active) setPreflight({ ...result, platform: 'wechat_mp', articleId: selected.id }); })
        .catch((error) => { if (active) setNotice(error.message); });
    }, 120);
    return () => { active = false; window.clearTimeout(timer); };
  }, [apiBase, selected?.id, platform, fields.title, fields.author, fields.summary, fields.reviewed]);
  useEffect(() => {
    if (!selected || platform !== 'zhihu') return;
    let active = true;
    const timer = window.setTimeout(() => apiMutation(apiBase, `/articles/${selected.id}/zhihu/preflight`, 'POST', zhihuFields)
      .then((result) => { if (active) setPreflight({ ...result, platform: 'zhihu', articleId: selected.id }); })
      .catch((error) => { if (active) setNotice(error.message); }), 120);
    return () => { active = false; window.clearTimeout(timer); };
  }, [apiBase, selected?.id, platform, zhihuFields.title, JSON.stringify(zhihuFields.topics), zhihuFields.reviewed, zhihuFields.import_mode]);
  useEffect(() => {
    if (!filling && taskSource.data?.state !== 'uploading') return;
    const timer = window.setInterval(() => taskSource.reload(), 700);
    return () => window.clearInterval(timer);
  }, [filling, taskSource.reload, taskSource.data?.state]);
  useEffect(() => {
    if (!filling || platform === 'zhihu' || !batchPlatforms.includes('zhihu')) return;
    const timer = window.setInterval(() => zhihuTaskApi.reload(), 700);
    return () => window.clearInterval(timer);
  }, [filling, platform, batchPlatforms, zhihuTaskApi.reload]);
  if (!articlesApi.data || !defaultsApi.data) return <Loading error={articlesApi.error || defaultsApi.error} />;
  const key = new URLSearchParams(window.location.search).get('key') || '';
  const localUrl = (action: string) => selected ? `${apiBase}/articles/${selected.id}/${action}?${queryString({ key })}` : '';
  const visiblePreflight = currentArticlePreflight(preflight, platform, selected?.id);
  const task = taskSource.data?.article_id === selected?.id ? taskSource.data : null;
  const activeStep = task?.state === 'uploading' || task?.state === 'failed' ? task.step : '';
  const steps = platform === 'zhihu' ? ZHIHU_ARTICLE_STEPS : ARTICLE_STEPS;
  const stepIndex = steps.findIndex(([id]) => id === activeStep);
  async function startFill(resume = false) {
    setFilling(true); setNotice(`正在按模拟人工流程填写，请保持${platform === 'zhihu' ? '知乎' : '公众号'}编辑页在前台。`);
    try {
      const result = await apiMutation(apiBase, platform === 'zhihu' ? `/articles/${selected.id}/zhihu/fill` : `/articles/${selected.id}/fill`, 'POST', resume ? {resume_task_id:selected.platforms.zhihu.resume_task_id} : platform === 'zhihu' ? zhihuFields : fields);
      setNotice(`${result.message}${result.clipboardNotice ? `。${result.clipboardNotice}` : ''}`); taskSource.reload();
    } catch (error: any) {
      setNotice(`填写停止：${error.message}`); taskSource.reload();
    } finally { setFilling(false); articlesApi.reload(); }
  }
  async function confirmPublished(url: string) {
    const label = platform === 'zhihu' ? '知乎发布' : '公众号发表';
    try { await apiMutation(apiBase, `/articles/${selected.id}/posts`, 'POST', { platform, url }); setNotice(`已确认${label}并写入文章档案。`); toast(`已确认${label}`); setConfirmOpen(false); articlesApi.reload(); }
    catch (error: any) { setNotice(error.message); }
  }
  async function startBatch() {
    if (!selected || !batchReviewed || !batchPlatforms.length || filling) return;
    setFilling(true); setBatchResults([]); setNotice('正在按顺序填写所选平台；完成后请逐个平台检查并发布。');
    const targets = batchPlatforms.map((platform) => ({ platform, fields: { ...(platform === 'csdn' ? { title: selected.title } : platform === 'wechat_mp' ? fields : zhihuFields), reviewed: true } }));
    try { const result = await apiMutation(apiBase, `/articles/${selected.id}/batch-fill`, 'POST', { targets }); setBatchResults(result.results || []); setNotice('批次已结束，请检查各平台结果。'); articlesApi.reload(); taskApi.reload(); zhihuTaskApi.reload(); }
    catch (error: any) { setNotice(`批次状态未确认：${error.message}。请先核实各平台草稿，再决定是否重试。`); }
    finally { setFilling(false); }
  }
  const BATCH_PLATFORM_LABELS: Record<string, string> = { wechat_mp: '公众号', zhihu: '知乎', csdn: 'CSDN', bilibili: 'B站专栏', toutiao: '头条号' };
  async function confirmClearUnknown() {
    if (!selected || !clearTarget) return;
    const platformId = clearTarget;
    try {
      await apiMutation(apiBase, `/articles/${selected.id}/clear-unknown`, 'POST', { platform: platformId, confirmed: true });
      setBatchResults(current => current.filter(item => item.platform !== platformId));
      setClearTarget(null);
      setNotice('已解除限制，可以重新填写。'); articlesApi.reload();
    } catch (error: any) { setClearTarget(null); setNotice(`解除失败：${error.message}`); }
  }
  async function confirmAllowRefill() {
    if (!selected || !refillTarget) return;
    const platformId = refillTarget.platform;
    try {
      await apiMutation(apiBase, `/articles/${selected.id}/allow-refill`, 'POST', { platform: platformId, confirmed: true });
      setBatchResults(current => current.filter(item => item.platform !== platformId));
      setRefillTarget(null);
      setNotice(`已解除${BATCH_PLATFORM_LABELS[platformId] || platformId}的已填写限制，可以重新填写。`);
      toast(`已允许${BATCH_PLATFORM_LABELS[platformId] || platformId}重新填写`);
      articlesApi.reload(); taskApi.reload(); zhihuTaskApi.reload();
    } catch (error: any) { setRefillTarget(null); setNotice(`解除失败：${error.message}`); }
  }
  return <>
    <InputModal open={confirmOpen} onClose={() => setConfirmOpen(false)} title="确认发布" description="填写文章链接，或留空确认。" onConfirm={confirmPublished} />
    <ConfirmModal open={Boolean(clearTarget)} onClose={() => setClearTarget(null)} title="解除待核实限制" description="请确认已检查该平台的草稿，可以重新填写。继续解除限制？" confirmText="确认解除" onConfirm={confirmClearUnknown} />
    <ConfirmModal open={Boolean(refillTarget)} onClose={() => setRefillTarget(null)} title={refillTarget?.stale ? '文章已更新，确认重新填写' : '确认仍要重新填写'} description={`上次填写已在${BATCH_PLATFORM_LABELS[refillTarget?.platform || ''] || '平台'}后台生成一份草稿，重新填写会再生成一份，请到草稿箱删掉旧的那份。`} confirmText="确认重新填写" onConfirm={confirmAllowRefill} />
    <div className="pubhub-tabs"><button className={platform === 'wechat_mp' ? 'on' : ''} onClick={() => { setPlatform('wechat_mp'); setPreflight(null); }}>公众号</button><button className={platform === 'zhihu' ? 'on' : ''} onClick={() => { setPlatform('zhihu'); setPreflight(null); }}>知乎文章</button></div>
    <div className="pubhub-toolbar">
      <select value="ai-wechat-main" disabled><option value="ai-wechat-main">公众号主号（ai-wechat-main）</option></select>
      <select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}><option value="">全部状态</option><option value="ready">发布候选</option><option value="zhihu">可转发知乎</option><option value="preview">只可预览</option></select>
      <span className="pubhub-muted pubhub-wrap">来源：{defaultsApi.data.source_dir}，只读</span>
      <span className="pubhub-spacer" /><button onClick={articlesApi.reload}>重新扫描</button>
    </div>
    {!selected ? <div className="pubhub-card pubhub-empty">来源目录中没有识别到终审稿。</div> : <div className="pubhub-article-grid">
      <div className="pubhub-card pubhub-article-list"><div className="pubhub-card-title">定稿文章 <small>{filtered.length} 篇</small></div>{filtered.map((item: any) => <button className={item.id === selected.id ? 'on' : ''} key={item.id} onClick={() => setSelectedId(item.id)}><strong>{item.title}</strong><span>{item.date}<i className="pubhub-tag">公众号 {ARTICLE_PLATFORM_STATES[item.platforms?.wechat_mp?.state] || '—'}</i><i className="pubhub-tag">知乎 {ARTICLE_PLATFORM_STATES[item.platforms?.zhihu?.state] || '—'}</i></span></button>)}{filtered.length === 0 && <div className="pubhub-empty">当前筛选下没有文章</div>}</div>
      <div className="pubhub-card pubhub-article-preview">{selected.preview_exists ? <iframe title={`${selected.title}排版预览`} sandbox="" src={platform === 'zhihu' ? localUrl('zhihu-preview') : localUrl('preview')} /> : <div className="pubhub-empty">没有可预览的 HTML</div>}</div>
      <div className="pubhub-stack pubhub-article-side">
        <div className="pubhub-card"><div className="pubhub-card-title">多平台一键填写</div><p className="pubhub-muted">按顺序填写，最终发布由你在各平台完成。CSDN 使用所选终审稿的标题、Markdown 正文和原图。</p>
          {[['wechat_mp','公众号'],['zhihu','知乎'],['csdn','CSDN'],['bilibili','B站专栏'],['toutiao','头条号']].map(([id,label]) => <label className="pubhub-check" key={id}><input type="checkbox" disabled={!articlePlatformsApi.data?.[id]?.enabled || filling} checked={batchPlatforms.includes(id)} onChange={e => setBatchPlatforms(e.target.checked ? [...batchPlatforms,id] : batchPlatforms.filter(x => x !== id))} /><span>{label}{articlePlatformsApi.data && !articlePlatformsApi.data[id]?.enabled && <small>编辑器尚未验收，暂不可用</small>}</span></label>)}
          {articlePlatformsApi.error && <div className="pubhub-note">当前后台尚不支持一键填写，需要更新后台后使用。</div>}
          {['wechat_mp','zhihu','csdn'].filter(id => selected.platforms?.[id]?.task_state === 'unknown').map(id => <button key={id} className="pubhub-full" disabled={filling} onClick={() => setClearTarget(id)}>{BATCH_PLATFORM_LABELS[id]}：已核实，解除限制</button>)}
          {['wechat_mp','zhihu','csdn'].filter(id => selected.platforms?.[id]?.state === 'filled' && selected.platforms?.[id]?.stale).map(id => <button key={`refill-stale-${id}`} className="pubhub-full" disabled={filling} onClick={() => setRefillTarget({ platform: id, stale: true })}>{BATCH_PLATFORM_LABELS[id]}：文章已更新，重新填写</button>)}
          <label className="pubhub-check"><input type="checkbox" checked={batchReviewed} onChange={e=>setBatchReviewed(e.target.checked)} /><span>已审核所选平台的文章及发布信息</span></label>
          <button className="primary pubhub-full" disabled={filling || !articlePlatformsApi.data || !batchReviewed || !batchPlatforms.length} onClick={startBatch}>一键填写所选平台</button>
          {zhihuTaskApi.data?.article_id === selected.id && zhihuTaskApi.data?.state === 'uploading' && zhihuTaskApi.data?.failure_reason && <div className="pubhub-note">知乎：{zhihuTaskApi.data.failure_reason}。请回到知乎编辑页，在失败位置补传图片。</div>}
          {batchResults.map((item:any) => <div className="pubhub-note" key={item.platform}>{BATCH_PLATFORM_LABELS[item.platform]}：{item.message}</div>)}
          {['wechat_mp','zhihu','csdn'].filter(id => selected.platforms?.[id]?.state === 'filled' && !selected.platforms?.[id]?.stale).map(id => <button key={`refill-force-${id}`} className="pubhub-full pubhub-small" disabled={filling} onClick={() => setRefillTarget({ platform: id, stale: false })}>{BATCH_PLATFORM_LABELS[id]}：仍要重新填写</button>)}
        </div>
        
        <div className="pubhub-card"><div className="pubhub-card-title">发布信息 <small>从终审稿读取，可改</small></div>
          {platform === 'zhihu' ? <><label className={`pubhub-field ${zhihuFields.title.length > 100 ? 'pubhub-field-invalid' : ''}`}><span>标题 <small>{zhihuFields.title.length} / 100 {zhihuFields.title !== selected.title ? '· 与公众号不同' : ''}</small></span><textarea value={zhihuFields.title} onChange={(event) => setZhihuFields({ ...zhihuFields, title: event.target.value })} /></label><label className="pubhub-field"><span>话题 <small>选填，最多 3 个，用逗号分隔</small></span><input value={zhihuFields.topics.join('，')} onChange={(event) => setZhihuFields({ ...zhihuFields, topics: event.target.value.split(/[，,]/).map((x) => x.trim()).filter(Boolean) })} /></label><div className="pubhub-note">赞赏、付费：知乎编辑页没有这两个开关，发布时请在知乎里自己打开。</div></> : <>
          <label className={`pubhub-field ${fields.title.length > 64 ? 'pubhub-field-invalid' : ''}`}><span>标题 <small>{fields.title.length} / 64</small></span><textarea value={fields.title} onChange={(event) => setFields({ ...fields, title: event.target.value })} /></label>
          <label className={`pubhub-field ${fields.author.length > 8 ? 'pubhub-field-invalid' : ''}`}><span>作者 <small>{fields.author.length} / 8</small></span><input value={fields.author} onChange={(event) => setFields({ ...fields, author: event.target.value })} /></label>
          <label className={`pubhub-field ${fields.summary.length > 120 ? 'pubhub-field-invalid' : ''}`}><span>摘要 <small>{fields.summary.length} / 120</small></span><textarea value={fields.summary} onChange={(event) => setFields({ ...fields, summary: event.target.value })} /></label>
          </>}<div className="pubhub-article-cover"><strong>封面</strong>{selected.cover_exists ? <><img src={localUrl('cover')} alt="封面缩略图" /><span>{selected.cover_name}<small>{selected.cover_width}×{selected.cover_height} · {selected.cover_ratio?.toFixed(3)}:1</small></span></> : <span className="pubhub-warn-text">缺少封面</span>}</div>
        </div>
        <div className="pubhub-card"><div className="pubhub-card-title">预检</div>{visiblePreflight ? <details open={!visiblePreflight.checks.length || visiblePreflight.checks.some((item: any) => item.status !== 'pass')}><summary className={visiblePreflight.checks.length && visiblePreflight.checks.every((item: any) => item.status === 'pass') ? 'pubhub-preflight-summary' : ''}>预检结果</summary>{visiblePreflight.checks.map((item: any) => <div className={`pubhub-check pubhub-check-${item.status}`} key={item.id}><i>{item.status === 'pass' ? '✓' : item.status === 'warn' ? '!' : '✕'}</i><span>{item.label}<small>{item.detail}</small></span></div>)}</details> : <div className="pubhub-muted">正在预检…</div>}<label className="pubhub-check pubhub-article-review"><input type="checkbox" checked={platform === 'zhihu' ? zhihuFields.reviewed : fields.reviewed} onChange={(event) => platform === 'zhihu' ? setZhihuFields({ ...zhihuFields, reviewed: event.target.checked }) : setFields({ ...fields, reviewed: event.target.checked })} />{platform === 'zhihu' ? '已人工确认这篇文章可以转发到知乎' : '已人工审核文章与封面'}</label></div>
        <div className="pubhub-card"><div className="pubhub-card-title">填写方式 <small>模拟人工操作</small></div>{platform === 'zhihu' && <label className="pubhub-field"><span>正文来源</span><select value={zhihuFields.import_mode} onChange={e => { setPreflight(null); setZhihuFields({ ...zhihuFields, import_mode: e.target.value }); }}><option value="html">排版 HTML（现有方式）</option><option value="markdown">Markdown 图文导入（实验）</option></select></label>}<p className="pubhub-muted">{platform === 'zhihu' ? (zhihuFields.import_mode === 'markdown' ? '按 Markdown 正文顺序交替粘贴文字与上传图片，完成后核对正文。实验方式尚待知乎页面验证，请逐张检查图片和排版。' : '打开知乎「写文章」，粘贴定稿正文，逐张原位上传图片，核对正文并上传封面。') : '逐段键入标题、作者、摘要，粘贴排版好的正文，从上传入口选择封面。每步随机停顿，一次只处理一篇。'}</p>
          {(filling || task?.state === 'failed') && <div className="pubhub-article-progress">{steps.map(([id, label], index) => <span className={index < stepIndex ? 'done' : index === stepIndex ? (task?.state === 'failed' ? 'failed' : 'on') : ''} key={id}><i>{index < stepIndex ? '✓' : index + 1}</i>{label}</span>)}</div>}
          {platform === 'zhihu' && zhihuFields.import_mode === 'markdown' && <div className="pubhub-note">图文填写中断时，工作台会核对原页并最多自动续填两次。请保持编辑页打开。</div>}
          {task?.state === 'uploading' && task?.failure_reason && <div className="pubhub-note">{task.failure_reason}</div>}
          {task?.state === 'failed' && <div className="pubhub-note">停止在「{steps.find(([id]) => id === task.step)?.[1] || task.step}」：{task.failure_reason}。不会自动重试。</div>}
          <div className="pubhub-note">只填写并停在编辑页，最终发布由你在 Chrome 中操作。</div>
          {platform === 'zhihu' && selected.platforms?.zhihu?.resume_task_id &&
            <button className="pubhub-full" disabled={filling} onClick={() => startFill(true)}>继续填写原草稿（沿用上次设置）</button>}
          <button className="primary pubhub-full" disabled={filling || task?.state === 'uploading' || !visiblePreflight?.can_fill} onClick={() => startFill()}>{filling || task?.state === 'uploading' ? '填写中，请勿重复操作' : platform === 'zhihu' ? '开始填写知乎（预计 2–3 分钟）' : '开始填写（预计 2–4 分钟）'}</button>
          {(task?.state === 'filled' || selected.platforms?.[platform]?.state === 'filled') && <button className="pubhub-full" onClick={() => setConfirmOpen(true)}>{platform === 'zhihu' ? '我已在知乎发布 · 填写文章链接' : '我已在公众号发表'}</button>}
          {notice && <p className="pubhub-notice pubhub-wrap">{notice}</p>}
        </div>
      </div>
    </div>}
  </>;
}

