import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor, publishActionFor, oneClickPlan, runSequential, summarizePublishedResults } from '../publish-utils.mjs';
import { BUSINESSES, PLATFORM_NAMES, PLATFORM_SHORT, PLATFORM_COLORS, STATE_NAMES, TRIGGER_NAMES, COLLECT_STATUS_NAMES, TITLE_TYPE_NAMES, HOOK_NAMES, VERDICT_NAMES, ARTICLE_STEPS, ZHIHU_ARTICLE_STEPS, ARTICLE_PLATFORM_STATES, PACKAGE_STATUS_CLASSES } from '../lib/constants';
import { formatNumber, xWeightedLength, formatDate, formatBeijingDate, formatDuration, videoRatio, resolutionLabel, businessName, beijingTodayCursor, calendarDateKey, packageCopyStats } from '../lib/format';
import { queryString, useApi, apiMutation } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, StatusTag, MetricValue, Kpi, Loading } from './Common';
import { Articles } from '../pages/ArticlesPage';
import { InputModal, Modal } from './Modal';
import { useToast } from './Toast';
export function FlatFilledQueue({ apiBase, basePath, business, projectId, showAllStates, onQueueChanged }: any) {
  const toast = useToast();
  const activeBusiness = business;
  const queueApi = useApi(apiBase, `/queue?business=${activeBusiness}`, [activeBusiness]);
  const [tab, setTab] = useState(showAllStates ? 'finish' : 'filled');
  const [refs, setRefs] = useState<Record<number, string>>({});
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [publishedRows, setPublishedRows] = useState<Record<number, any>>({});
  const [links, setLinks] = useState<Record<number, string>>({});
  const [publishing, setPublishing] = useState<number[]>([]);
  const [progress, setProgress] = useState('');
  const [handoff, setHandoff] = useState<any>(null);
  const [apiUpload, setApiUpload] = useState<any>(null);
  const [selectionModal, setSelectionModal] = useState<any>(null);
  const [reviewJob, setReviewJob] = useState<any>(null);
  const [manualJob, setManualJob] = useState<any>(null);
  const [manualLink, setManualLink] = useState('');
  const [apiUploading, setApiUploading] = useState(false);
  useEffect(() => {
    if (!apiUploading) return;
    const timer = window.setInterval(() => queueApi.reload(), 750);
    return () => window.clearInterval(timer);
  }, [apiUploading, queueApi.reload]);
  if (!queueApi.data) return <Loading error={queueApi.error} />;
  const tabs: any[] = [
    ['draft', '草稿待审核', ['draft']], ['ready', '待批准', ['ready']], ['approved', '已批准待处理', ['approved', 'uploading']], ['filled', '待你点发布', ['filled']], ['unknown', '结果待核实', ['unknown']],
    ['complete', '已完成', ['submitted', 'scheduled', 'published']], ['failed', '失败', ['failed']],
  ];
  const states = tab === 'finish' ? ['approved', 'uploading', 'filled', 'submitted', 'unknown', 'failed'] : tabs.find(([id]) => id === tab)?.[2] || [];
  const filledRows = queueApi.data.filter((job: any) => job.state === 'filled' && (!projectId || job.project_id === projectId));
  const rows = queueApi.data.filter((job: any) => (states.includes(job.state) || (showAllStates && job.state === 'ready' && publishActionFor(job) !== 'fill')) && (!projectId || job.project_id === projectId));
  const reloadAll = () => { queueApi.reload(); onQueueChanged?.(); };
  const perform = async (path: string, body?: any) => {
    try { const result = await apiMutation(apiBase, path, 'POST', body); reloadAll(); return result; }
    catch (error: any) { setNotice(error.message); toast(error.message, 'error'); return null; }
  };
  async function approve(job: any) {
    const result = await perform(`/jobs/${job.id}/approve`, { note: '本机人工批准' });
    if (result) { if (!showAllStates) setTab('approved'); setNotice('批准完成，批准版本已锁定。'); }
  }
  async function makeHandoff(job: any) {
    const result = await perform(`/jobs/${job.id}/handoff`);
    if (result) { setHandoff(result); setNotice('发布包已生成一次，请复制命令到终端人工执行。'); }
  }
  async function sync(job: any, selection?: string) {
    if (job.account_id !== 'ai-facebook-main' && ['facebook', 'instagram'].includes(job.platform) && !job.external_ref) {
      const value = refs[job.id];
      if (!value) { setNotice('请先填入 preview 输出的 64 位 Meta 审核码。'); return; }
      const saved = await perform(`/jobs/${job.id}/external-ref`, { externalRef: value });
      if (!saved) return;
    }
    const result = await perform(`/jobs/${job.id}/sync`, selection ? { selection } : {});
    if (result?.needsSelection) {
      setSelectionModal({ job, candidates: result.candidates });
    } else if (result) setNotice(`同步完成，状态为${STATE_NAMES[result.state] || result.state}。`);
  }
  async function markReviewed(job: any, note: string) {
    setReviewJob(null);
    if (!note) return;
    const result = await perform(`/jobs/${job.id}/unknown-reviewed`, { note });
    if (result) setNotice('已记录人工核查说明，任务仍保持“结果待核实”，不会自动重试。');
  }
  async function startFill(job: any) {
    const result = await perform(`/jobs/${job.id}/fill`);
    if (result) { setTab('filled'); setNotice('填写完成。页面停在最终发布前，请到专属 Chrome 检查并由你亲自点击。'); }
  }
  function openApiUpload(job: any) {
    setApiUpload(job);
  }
  async function submitApiUpload() {
    if (!apiUpload || apiUploading) return;
    setApiUploading(true);
    try {
      const result = await apiMutation(apiBase, `/jobs/${apiUpload.id}/api-upload`, 'POST', { confirm: true });
      setNotice(`Facebook API 上传完成，状态为${STATE_NAMES[result.state] || result.state}。`);
      setTab('complete');
      setApiUpload(null);
    } catch (error: any) {
      setNotice(error.message);
      setApiUpload(null);
    } finally {
      setApiUploading(false);
      reloadAll();
    }
  }
  async function published(jobs: any[]) {
    if (!jobs.length || publishing.length) return;
    setPublishing(jobs.map((job) => job.id));
    setNotice('');
    let index = 0;
    const results = await runSequential(jobs, async (job: any) => {
      setProgress(`正在同步 ${++index} / ${jobs.length}`);
      try {
        const value = await apiMutation(apiBase, `/jobs/${job.id}/published`, 'POST');
        const row = summarizePublishedResults([{ item: job, ok: true, value }]).rows[0];
        setPublishedRows((previous) => ({ ...previous, [job.id]: row }));
        return value;
      } catch (error: any) {
        const row = summarizePublishedResults([{ item: job, ok: false, error: error.message }]).rows[0];
        setPublishedRows((previous) => ({ ...previous, [job.id]: row }));
        throw error;
      }
    });
    const summary = summarizePublishedResults(results);
    setNotice(`已同步 ${summary.synced} 个，未找到 ${summary.notFound} 个，出错 ${summary.errors} 个`); toast(`已同步 ${summary.synced} 个，未找到 ${summary.notFound} 个，出错 ${summary.errors} 个`);
    setSelected([]);
    setProgress('');
    setPublishing([]);
    reloadAll();
  }
  async function recordLink(job: any) {
    const permalink = (links[job.id] || '').trim();
    if (!permalink || publishing.length) return;
    setPublishing([job.id]);
    try {
      const value = await apiMutation(apiBase, `/jobs/${job.id}/published`, 'POST', { permalink });
      const row = summarizePublishedResults([{ item: job, ok: true, value }]).rows[0];
      setPublishedRows((previous) => ({ ...previous, [job.id]: row }));
      reloadAll();
    } catch (error: any) {
      setPublishedRows((previous) => ({ ...previous, [job.id]: { message: `出错：${error.message}`, notFound: true } }));
    } finally { setPublishing([]); }
  }
  if (showAllStates && !rows.length) return null;
  return <>
    <InputModal open={Boolean(reviewJob)} onClose={() => setReviewJob(null)} title="填写人工核查说明" onConfirm={(note: string) => markReviewed(reviewJob, note)} />
    <Modal open={Boolean(manualJob)} onClose={() => setManualJob(null)} title="补录已发布作品" description="请确认这条作品已在对应平台成功发布。此操作只登记结果，不会上传或发布。"><label>作品链接（可选）<input value={manualLink} onChange={(event) => setManualLink(event.target.value)} placeholder="粘贴对应平台作品链接" /></label><div className="pubhub-modal-actions"><button onClick={() => setManualJob(null)}>取消</button><button className="primary" disabled={!!publishing.length} onClick={async () => { setPublishing([manualJob.id]); const result = await perform(`/jobs/${manualJob.id}/published`, { manualConfirmed: true, permalink: manualLink.trim() }); setPublishing([]); if (result) { setManualJob(null); setNotice('已登记人工发布结果。'); } }}>确认已发布并登记</button></div></Modal>
    <Modal open={Boolean(selectionModal)} onClose={() => setSelectionModal(null)} title="选择匹配记录">{selectionModal?.candidates.map((candidate: string) => <button key={candidate} onClick={() => { const job = selectionModal.job; setSelectionModal(null); sync(job, candidate); }}>{candidate}</button>)}</Modal>
    {showAllStates ? <div className="pubhub-card-title pubhub-section">执行与收尾 <small>{rows.length} 个进行中/待处理任务</small></div> : <div className="pubhub-tabs pubhub-queue-tabs">{tabs.filter(([id]) => id === 'filled').map(([id, label, values]) => <button className={tab === id ? 'on' : ''} onClick={() => setTab(id)} key={id}>{label} {queueApi.data.filter((job: any) => values.includes(job.state)).length}</button>)}</div>}
    {notice && <p className="pubhub-notice">{notice}</p>}
    {(tab === 'filled' || showAllStates) && <div className="pubhub-queue-bulk"><span>{progress}</span>{!showAllStates && <button disabled={!selected.some((id) => rows.some((job: any) => job.id === id)) || !!publishing.length} onClick={() => published(rows.filter((job: any) => selected.includes(job.id)))}>我已发布所选（{rows.filter((job: any) => selected.includes(job.id)).length}）</button>}<button disabled={!filledRows.length || !!publishing.length} onClick={() => published(filledRows)}>我已全部发布</button></div>}
    <div className="pubhub-card pubhub-table-card"><div className="pubhub-table-scroll"><table><thead><tr>{tab === 'filled' && <th><input type="checkbox" aria-label="全选待发布任务" checked={rows.length > 0 && rows.every((job: any) => selected.includes(job.id))} disabled={!!publishing.length || !rows.length} onChange={(event) => setSelected(event.target.checked ? rows.map((job: any) => job.id) : [])} /></th>}<th>内容</th><th>业务线</th><th>账号</th><th>驱动</th><th>计划时间</th><th>预检</th><th>状态</th><th>操作</th></tr></thead><tbody>{rows.length ? rows.map((job: any) => <tr key={job.id}>{tab === 'filled' && <td><input type="checkbox" aria-label={`选择 ${job.title} ${job.handle}`} checked={selected.includes(job.id)} disabled={!!publishing.length} onChange={(event) => setSelected((previous) => event.target.checked ? [...previous, job.id] : previous.filter((id) => id !== job.id))} /></td>}<td><strong>{job.title}</strong><small className="pubhub-block">{job.project_id}</small>{job.pinnedComment && <details className="pubhub-pinned-comment"><summary>发布后手动置顶评论</summary><p>{job.pinnedComment}</p><button onClick={() => navigator.clipboard?.writeText(job.pinnedComment)}>复制置顶评论</button></details>}</td><td><BusinessTag id={job.business_id} /></td><td><Platform id={job.platform} name /><span className="pubhub-block">{job.handle}</span></td><td><span className="pubhub-tag pubhub-neutral">{job.uploadMethod || job.driver}</span></td><td>{formatDate(job.planned_at)}</td><td className={job.checksPassed === job.checksTotal && job.checksTotal ? 'pubhub-ok-text' : 'pubhub-warn-text'}>{job.checksPassed}/{job.checksTotal}</td><td><StatusTag state={job.state} />{job.unknown_review_note && <small className="pubhub-block">已人工核查</small>}</td><td><div className="pubhub-row-actions">
          {job.state === 'draft' && <a className="pubhub-button primary" href={routeHash('publish', basePath, { project: job.project_id })}>去审核</a>}
          {job.state === 'ready' && <button className="primary" onClick={() => approve(job)}>批准</button>}
          {job.state === 'approved' && publishActionFor(job) === 'fill' && <button className="primary" onClick={() => startFill(job)}>开始填写</button>}
          {job.state === 'approved' && publishActionFor(job) === 'api-upload' && <button className="primary" onClick={() => openApiUpload(job)}>API 上传</button>}
          {job.state === 'uploading' && job.account_id === 'ai-facebook-main' && job.uploadMethod === 'api' && <button className="primary" onClick={() => openApiUpload(job)}>继续上传</button>}
          {job.state === 'approved' && publishActionFor(job) === 'handoff' && <button className="primary" onClick={() => makeHandoff(job)}>生成发布包</button>}
          {job.state === 'approved' && job.handoff_dir && <><button onClick={() => perform(`/jobs/${job.id}/reveal`)}>在 Finder 中显示</button>{['facebook', 'instagram'].includes(job.platform) && !job.external_ref && <input className="pubhub-ref-input" placeholder="64 位审核码" value={refs[job.id] || ''} onChange={(event) => setRefs({ ...refs, [job.id]: event.target.value })} />}<button onClick={() => sync(job)}>同步结果</button></>}
          {job.state === 'filled' && <><button disabled={publishing.includes(job.id)} onClick={() => perform(`/jobs/${job.id}/focus`)}>去 Chrome 点发布</button><button className="primary" disabled={!!publishing.length} onClick={() => published([job])}>我已发布</button></>}
          {job.state === 'submitted' && job.account_id === 'ai-facebook-main' && <button className="primary" onClick={() => sync(job)}>同步结果</button>}
          {job.state === 'unknown' && job.failure_reason && <small>{job.failure_reason}</small>}{job.state === 'unknown' && <button onClick={() => setReviewJob(job)}>标记已人工核查</button>}{job.state === 'failed' && job.failure_reason && <small className="pubhub-block pubhub-warn-text">{job.failure_reason}</small>}{job.state === 'failed' && job.driver === 'browser' && <button onClick={() => { setManualLink(''); setManualJob(job); }}>补录已发布</button>}
        </div>{job.state === 'filled' && publishedRows[job.id] && <div className="pubhub-published-result"><span>{publishedRows[job.id].message}</span>{publishedRows[job.id].notFound && <><div className="pubhub-published-link"><input aria-label={`作品链接 ${job.title}`} placeholder="粘贴作品链接" value={links[job.id] || ''} onChange={(event) => setLinks((previous) => ({ ...previous, [job.id]: event.target.value }))} /><button disabled={!!publishing.length || !(links[job.id] || '').trim()} onClick={() => recordLink(job)}>记录链接</button></div>{job.platform === 'channels' && <small>视频号没有网页链接时，稍后再同步</small>}</>}</div>}</td></tr>) : <tr><td colSpan={tab === 'filled' ? 9 : 8} className="pubhub-empty">当前页签没有任务</td></tr>}</tbody></table></div></div>
    <div className="pubhub-grid pubhub-grid-2 pubhub-section"><div className="pubhub-card"><div className="pubhub-card-title">发布安全规则</div><div className="pubhub-check"><i>①</i><span>国内浏览器任务只填写到最终按钮前，状态进入「待你点发布」。</span></div><div className="pubhub-check"><i>②</i><span>最终发布按钮始终由你在专属 Chrome 中亲自点击。</span></div><div className="pubhub-check"><i>③</i><span>失败不会自动重试，已经填写的任务也不会再次上传。</span></div><div className="pubhub-check"><i>④</i><span>外贸 API 任务继续使用一次性发布包与终端人工确认。</span></div></div>{handoff && <div className="pubhub-card"><div className="pubhub-card-title">发布包命令 <small>{handoff.directory}</small></div><pre className="pubhub-command">{handoff.commands}</pre><button onClick={() => navigator.clipboard?.writeText(handoff.commands)}>复制命令</button></div>}</div>

    {apiUpload && (() => { const current = queueApi.data.find((job: any) => job.id === apiUpload.id) || apiUpload; const total = Number(current.upload_size || 0); const offset = Number(current.upload_offset || 0); const percent = total ? Math.min(100, Math.round(offset / total * 100)) : 0; const key = new URLSearchParams(window.location.search).get('key') || ''; return <div className="pubhub-modal-backdrop" onClick={() => { if (!apiUploading) setApiUpload(null); }}><div className="pubhub-modal" onClick={(event) => event.stopPropagation()}><div className="pubhub-card-title">Facebook API 上传确认 <button className="pubhub-icon-button" disabled={apiUploading} onClick={() => setApiUpload(null)}>×</button></div><dl className="pubhub-kv"><dt>主页</dt><dd>{current.handle}（{current.remote_id}）</dd><dt>视频文件</dt><dd className="pubhub-wrap">{current.asset_path.split('/').pop()}</dd><dt>正文前 200 字</dt><dd className="pubhub-wrap">{current.bodyPreview || '–'}</dd><dt>封面</dt><dd>{current.cover16x9 ? <><img className="pubhub-api-cover" src={`${apiBase}/jobs/${current.id}/api-upload-cover?${queryString({ key })}`} alt="16:9 封面" /><small className="pubhub-block">{current.cover16x9}</small></> : '未配置 16:9 封面'}</dd></dl>{apiUploading && <div className="pubhub-api-progress"><div><b style={{ width: `${percent}%` }} /></div><span>{formatNumber(offset)} / {formatNumber(total)} 字节 · {percent}%</span></div>}<p className="pubhub-note">点击确认后，工作台会直接调用 Facebook Graph API 上传并提交发布。</p><div className="pubhub-action-row"><button className="primary" disabled={apiUploading} onClick={submitApiUpload}>{apiUploading ? '上传中，请勿关闭工作台' : current.state === 'uploading' ? '确认继续上传' : '确认 API 上传'}</button></div></div></div>; })()}
  </>;
}


