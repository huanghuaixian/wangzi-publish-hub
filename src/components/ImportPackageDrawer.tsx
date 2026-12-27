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
export function ImportPackageDrawer({ open, onClose, apiBase, basePath, onImported }: any) {
  const toast = useToast();
  const settingsApi = useApi(apiBase, open ? '/settings/release-packages' : null, [open]);
  const packagesApi = useApi(apiBase, open ? '/release-packages?business=ai_media' : null, [open]);
  const [selectedId, setSelectedId] = useState('');
  const detailApi = useApi(apiBase, open && selectedId ? `/release-packages/${selectedId}` : null, [open, selectedId]);
  const [form, setForm] = useState<any>({ contentId: '', title: '', plannedAt: '', platforms: {}, overrideStatus: false });
  const [notice, setNotice] = useState('');
  const [importing, setImporting] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [result, setResult] = useState<any>(null);
  const packages = packagesApi.data || [];
  const detail = detailApi.data;
  useEffect(() => {
    if (!selectedId && packages[0]) setSelectedId(packages[0].id);
    if (selectedId && packages.length && !packages.some((item: any) => item.id === selectedId)) setSelectedId(packages[0].id);
  }, [packages, selectedId]);
  useEffect(() => {
    if (!detail) return;
    setForm({
      contentId: detail.default_content_id || '', title: detail.title || '', plannedAt: '', overrideStatus: false,
      platforms: Object.fromEntries(detail.tasks.map((task: any) => [task.platform, true])),
    });
    setResult(null); setNotice('');
  }, [detail?.id]);
  if (!open) return null;
  if (!packagesApi.data || !settingsApi.data) return <div className="pubhub-drawer-backdrop" onClick={onClose}><aside className="pubhub-drawer" onClick={(event) => event.stopPropagation()}><div className="pubhub-card-title">导入成片包<button className="pubhub-icon-button" onClick={onClose}>×</button></div><Loading error={packagesApi.error || settingsApi.error} /></aside></div>;
  const key = new URLSearchParams(window.location.search).get('key') || '';
  const selectedPlatforms = Object.entries(form.platforms || {}).filter(([, checked]) => checked).map(([platform]) => platform);
  const selectedTasks = (detail?.tasks || []).filter((task: any) => selectedPlatforms.includes(task.platform));
  const missingCovers = selectedTasks.flatMap((task: any) => (task.copy.cover_ratios || []).filter((ratio: string) => !detail.covers?.[ratio]).map((ratio: string) => `${PLATFORM_NAMES[task.platform] || task.platform} 缺 ${ratio.replace('x', ':')} 封面`));
  const checks = detail ? [
    { status: detail.video_count === 1 ? 'pass' : 'fail', text: detail.video_count === 1 ? `唯一成片已识别，${detail.video.width || '–'}×${detail.video.height || '–'} · ${formatDuration(detail.video.duration)}` : `成片数量为 ${detail.video_count}` },
    ...Object.values(detail.covers || {}).map((cover: any) => ({ status: cover.warning ? 'warn' : 'pass', text: cover.warning || `${cover.ratio.replace('x', ':')} 封面 ${cover.width}×${cover.height}` })),
    ...missingCovers.map((text: string) => ({ status: 'warn', text })),
    { status: detail.tasks.length ? 'pass' : 'fail', text: `识别到 ${detail.tasks.length} 个平台文案` },
    { status: ['定稿', '发布候选'].includes(detail.copy_status) ? 'pass' : 'warn', text: `三件套状态为“${detail.copy_status || '未标注'}”` },
    ...(detail.parsed?.conditions || []).map((condition: any) => ({ status: 'warn', text: `条件句：${condition.text}（${condition.rule}）` })),
    ...selectedTasks.filter((task: any) => task.account_unbound).map((task: any) => ({ status: 'warn', text: `${PLATFORM_NAMES[task.platform]} 账号未绑定，将建草稿` })),
  ] : [];
  const canImport = Boolean(detail && detail.video_count === 1 && detail.copy_path && selectedPlatforms.length
    && (['定稿', '发布候选'].includes(detail.copy_status) || form.overrideStatus));
  const coverUrl = (ratio: string) => `${apiBase}/release-packages/${detail.id}/cover/${ratio}?${queryString({ key })}`;
  async function chooseSource(value: string) {
    setSourceOpen(false);
    if (!value) return;
    try {
      await apiMutation(apiBase, '/settings/release-packages', 'PUT', { ...settingsApi.data, package_source_dir: value });
      setNotice('来源目录已更新。'); settingsApi.reload(); packagesApi.reload();
    } catch (error: any) { setNotice(error.message); }
  }
  async function importPackage() {
    if (!canImport) return;
    setImporting(true); setNotice('正在建立草稿任务…');
    try {
      const imported = await apiMutation(apiBase, '/release-packages/import', 'POST', {
        id: detail.id, contentId: form.contentId, title: form.title, plannedAt: form.plannedAt || undefined,
        platforms: selectedPlatforms, overrideStatus: form.overrideStatus || undefined,
      });
      const projectId = imported.projectId || form.contentId;
      const project = await apiMutation(apiBase, `/editor-project/${encodeURIComponent(projectId)}`, 'GET');
      const ids = [...(imported.created || []), ...(imported.updated || [])].map((row: any) => row.jobId);
      const targets = project.jobs.filter((job: any) => ids.includes(job.id) && ['draft', 'ready', 'failed'].includes(job.state));
      const checks = await runSequential(targets, (job: any) => apiMutation(apiBase, `/jobs/${job.id}/preflight`, 'POST'));
      toast(`导入完成，预检 ${checks.length} 个，通过 ${checks.filter((row: any) => row.ok && row.value?.ready).length} 个`, 'success'); onImported(projectId); onClose();
    } catch (error: any) { setNotice(error.message); }
    finally { setImporting(false); }
  }
  return <div className="pubhub-drawer-backdrop" onClick={onClose}><aside className="pubhub-drawer" role="dialog" aria-label="导入成片包" onClick={(event) => event.stopPropagation()}><div className="pubhub-card-title">导入成片包<button className="pubhub-icon-button" onClick={onClose} aria-label="关闭">×</button></div>
    <InputModal open={sourceOpen} onClose={() => setSourceOpen(false)} title="选择来源文件夹" initialValue={settingsApi.data.package_source_dir} onConfirm={chooseSource} />
    <div className="pubhub-toolbar"><BusinessTag id="ai_media" /><span className="pubhub-muted pubhub-wrap">来源：{settingsApi.data.package_source_dir}，只读</span><span className="pubhub-spacer" /><button onClick={() => setSourceOpen(true)}>选择其他文件夹…</button><button onClick={packagesApi.reload}>重新扫描</button></div>
    {notice && <p className="pubhub-notice pubhub-wrap">{notice}</p>}
    {!detail ? <div className="pubhub-card pubhub-empty">{packages.length ? '正在读取发布包…' : '来源目录中没有识别到 */成片/ 发布包。'}</div> : <div className="pubhub-import-grid">
      <div className="pubhub-card pubhub-import-list"><div className="pubhub-card-title">发布包 <small>{packages.length} 个</small></div>{packages.map((item: any) => <button className={item.id === detail.id ? 'on' : ''} key={item.id} onClick={() => setSelectedId(item.id)}><strong>{item.name}</strong><span><time>{item.date.slice(5)}</time><i className={`pubhub-tag ${PACKAGE_STATUS_CLASSES[item.status] || 'pubhub-neutral'}`}>{item.status}</i></span><small>视频 {item.video_count} · 封面 {Object.keys(item.covers || {}).length} · 文案 {item.platforms.length} 平台</small></button>)}<p className="pubhub-muted">每个项目的“成片”文件夹算一个发布包。</p></div>
      <div className="pubhub-stack pubhub-import-main">
        <div className="pubhub-card"><div className="pubhub-card-title">识别结果 <small className="pubhub-wrap">{detail.path}</small></div>
          {detail.video ? <div className="pubhub-package-video"><span className="pubhub-preview-play">▶</span><span><strong>{detail.video.name}</strong><small>{formatDuration(detail.video.duration)} · {detail.video.width || '–'}×{detail.video.height || '–'} · {detail.video.vcodec || '–'} / {detail.video.acodec || '–'} · sha256 {detail.video.sha256.slice(0, 4)}…{detail.video.sha256.slice(-4)}</small></span>{detail.video.error && <i className="pubhub-warn-text">{detail.video.error}</i>}</div> : <div className="pubhub-note">该文件夹中的 mp4 数量为 {detail.video_count}，当前不可导入。</div>}
          <div className="pubhub-package-covers">{Object.entries(detail.covers || {}).map(([ratio, cover]: any) => <div key={ratio}><img src={coverUrl(ratio)} alt={`${ratio}封面`} /><span><strong>{ratio.replace('x', ':')} {cover.name}</strong><small>{cover.width}×{cover.height}</small>{cover.warning && <small className="pubhub-warn-text">{cover.warning}</small>}</span></div>)}{!Object.keys(detail.covers || {}).length && <span className="pubhub-muted">没有识别到规定命名的封面</span>}</div>
          <div className="pubhub-package-copy"><strong>{detail.copy_name || '缺少发布三件套'}</strong>{detail.copy_path && <><i className={`pubhub-tag ${['定稿', '发布候选'].includes(detail.copy_status) ? 'pubhub-ok' : 'pubhub-state-filled'}`}>{detail.copy_status || '未标注'}</i><small>来源：{detail.copy_source} · {detail.copy_path}</small></>}{detail.final_note_path && <small>定稿说明：{detail.final_note_path}</small>}</div>
          {detail.parsed?.editor_notes && <details className="pubhub-package-notes"><summary>查看编辑说明</summary><pre>{detail.parsed.editor_notes}</pre></details>}
        </div>
        <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">将建立的任务 <small>文案逐字取自三件套</small></div><div className="pubhub-table-scroll"><table><thead><tr><th></th><th>平台</th><th>账号</th><th>标题 / 短标题</th><th>正文</th><th>话题</th><th>封面</th><th>状态</th></tr></thead><tbody>{detail.tasks.map((task: any) => { const stats = packageCopyStats(task.platform, task.copy); return <tr key={task.platform}><td><input type="checkbox" checked={Boolean(form.platforms[task.platform])} onChange={(event) => setForm({ ...form, platforms: { ...form.platforms, [task.platform]: event.target.checked } })} /></td><td><Platform id={task.platform} name /></td><td>{task.account}<small className="pubhub-block">{task.account_id}</small></td><td><span className="pubhub-title-clip">{stats.title || '–'}</span></td><td>{task.platform === 'x' ? `${xWeightedLength(stats.body)}/280` : `${stats.body.length} 字`}</td><td>{stats.topics.length}</td><td>{(task.copy.cover_ratios || []).map((ratio: string) => ratio.replace('x', ':')).join('、') || '第一帧'}</td><td><span className={`pubhub-tag ${task.action === 'new' ? 'pubhub-ok' : task.action === 'update' ? 'pubhub-state-approved' : 'pubhub-state-filled'}`}>{task.action === 'new' ? '新建' : task.action === 'update' ? `更新 #${task.existing_job_id}` : '已在流程中，未更新'}</span>{task.account_unbound && <small className="pubhub-block pubhub-warn-text">账号未绑定</small>}</td></tr>; })}{!detail.tasks.length && <tr><td colSpan={8} className="pubhub-empty">三件套中没有识别到可导入平台</td></tr>}</tbody></table></div><p className="pubhub-muted pubhub-pad">置顶评论会附在对应任务里，发布后提醒手动置顶。</p></div>
      </div>
      <div className="pubhub-stack pubhub-import-side">
        <div className="pubhub-card"><div className="pubhub-card-title">导入设置</div><label className="pubhub-field"><span>内容 ID</span><input value={form.contentId} onChange={(event) => setForm({ ...form, contentId: event.target.value })} /></label><label className="pubhub-field"><span>工程名称</span><input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} /></label><label className="pubhub-field"><span>计划发布时间 <small>可空</small></span><input type="datetime-local" value={form.plannedAt} onChange={(event) => setForm({ ...form, plannedAt: event.target.value })} /></label></div>
        <div className="pubhub-card"><div className="pubhub-card-title">导入前检查</div>{checks.map((check: any, index: number) => <div className={`pubhub-check pubhub-check-${check.status}`} key={`${check.text}-${index}`}><i>{check.status === 'pass' ? '✓' : check.status === 'warn' ? '!' : '✕'}</i><span>{check.text}</span></div>)}{!['定稿', '发布候选'].includes(detail.copy_status) && <label className="pubhub-check pubhub-import-override"><input type="checkbox" checked={form.overrideStatus} onChange={(event) => setForm({ ...form, overrideStatus: event.target.checked })} />我已终审三件套（本次导入视为定稿，记入日志）</label>}</div>
        <div className="pubhub-card"><button className="primary pubhub-full" disabled={!canImport || importing} onClick={importPackage}>{importing ? '导入并预检中…' : '导入并预检'}</button><p className="pubhub-muted">导入后自动运行所选平台预检，并直接在发布中心工作区打开。</p>{result && <div className="pubhub-import-result"><strong>导入结果</strong><span>新建 {result.created.length} 个，更新 {result.updated.length} 个，跳过 {result.skipped.length} 个</span>{result.projectUpdateSkipped && <small className="pubhub-warn-text">{result.projectUpdateSkipped}</small>}{[...result.created, ...result.updated, ...result.skipped].map((row: any) => <small key={`${row.platform}-${row.jobId}`}><Platform id={row.platform} name /> #{row.jobId} {row.reason || (result.created.includes(row) ? '已新建' : '已更新')}</small>)}</div>}</div>
      </div>
    </div>}
  </aside></div>;
}

