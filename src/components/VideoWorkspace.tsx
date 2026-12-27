import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor, publishActionFor, oneClickPlan, browserPublishPlan, partitionPreflightTargets, runSequential, summarizePublishedResults } from '../publish-utils.mjs';
import { BUSINESSES, PLATFORM_NAMES, PLATFORM_SHORT, PLATFORM_COLORS, STATE_NAMES, TRIGGER_NAMES, COLLECT_STATUS_NAMES, TITLE_TYPE_NAMES, HOOK_NAMES, VERDICT_NAMES, ARTICLE_STEPS, ZHIHU_ARTICLE_STEPS, ARTICLE_PLATFORM_STATES, PACKAGE_STATUS_CLASSES } from '../lib/constants';
import { formatNumber, xWeightedLength, formatDate, formatBeijingDate, formatDuration, videoRatio, resolutionLabel, businessName, beijingTodayCursor, calendarDateKey, packageCopyStats } from '../lib/format';
import { queryString, useApi, apiMutation } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, StatusTag, MetricValue, Kpi, Loading } from './Common';
import { Articles } from '../pages/ArticlesPage';
import { InputModal, Modal } from './Modal';
import { computeWorkspaceStep, partitionPreflightChecks } from '../publish-utils.mjs';
import { FlatFilledQueue } from './FlatFilledQueue';
import { useToast } from './Toast';
function AiCandidateChoices({ platform, copy, update }: any) {
  const candidates = copy.ai_title_candidates || [];
  const shortCandidates = copy.ai_short_title_candidates || [];
  const titleChecks = copy.ai_checks?.title_candidates || [];
  const searchChecks = copy.ai_checks?.search_terms || [];
  const shortChecks = copy.ai_checks?.short_title_candidates || [];
  if (!candidates.length && !shortCandidates.length) return null;
  const chooseTitle = (index: number) => {
    const changes: any = { ai_selected_title_index: index };
    if (platform === 'channels') changes.ai_selected_title = candidates[index].title;
    else if (platform === 'x') changes.text = [candidates[index].title, copy.ai_description, ...(copy.ai_tags || []).map((item: string) => `#${String(item).replace(/^#/, '')}`)].filter(Boolean).join('\n');
    else if (platform === 'facebook') changes.body = [candidates[index].title, copy.ai_description, ...(copy.ai_tags || []).map((item: string) => `#${String(item).replace(/^#/, '')}`)].filter(Boolean).join('\n');
    else if (platform === 'instagram') changes.caption = [candidates[index].title, copy.ai_description].filter(Boolean).join('\n');
    else changes.title = candidates[index].title;
    update(platform, changes);
  };
  const chooseShortTitle = (index: number) => update(platform, { ai_selected_short_title_index: index, shortTitle: shortCandidates[index].title });
  const choices = (items: any[], checks: any[], termChecks: any[], selected: number, choose: (index: number) => void, label: string) => <div className="pubhub-ai-candidates"><span>{label}，选定后才写入标题框</span>{items.map((candidate, index) => { const issue = [checks[index], termChecks[index]].find((item) => item?.status === 'needs_revision'); return <label className={issue ? 'pubhub-ai-candidate-error' : ''} key={`${label}-${index}`}><input type="radio" name={`${platform}-${label}`} checked={selected === index} onChange={() => choose(index)} /><b>{candidate.title}</b><small>搜索词 {candidate.search_term}{issue ? ` · ${issue.items?.join('；') || '需要修改'}` : ''}</small></label>; })}</div>;
  return <>{choices(candidates, titleChecks, searchChecks, copy.ai_selected_title_index, chooseTitle, platform === 'x' ? '首句候选' : '标题候选')}{shortCandidates.length > 0 && choices(shortCandidates, shortChecks, copy.ai_checks?.short_search_terms || [], copy.ai_selected_short_title_index, chooseShortTitle, '短标题候选')}</>;
}

function DomesticCopyFields({ form, setForm, generate, aiDisabled, activePlatform }: any) {
  const update = (platform: string, field: string, value: any) => setForm((current: any) => ({
    ...current, domestic: { ...current.domestic, [platform]: { ...current.domestic[platform], ...(typeof field === 'object' ? field : { [field]: value }) } },
  }));
  const list = (value: string) => value.split(/[，,\n]/).map((item) => item.trim().replace(/^#/, '')).filter(Boolean);
  return <div className="pubhub-domestic-copy">
    {activePlatform === 'douyin' && <>     <strong>抖音 <button disabled={aiDisabled} onClick={() => generate('douyin')}>从视频文案生成</button></strong><AiCandidateChoices platform="douyin" copy={form.domestic.douyin} update={update} /><label className="pubhub-field"><span>标题 <small>{form.domestic.douyin.title.length} / 30</small></span><input value={form.domestic.douyin.title} onChange={(event) => update('douyin', 'title', event.target.value)} /></label><label className={`pubhub-field ${form.domestic.douyin.ai_checks?.description?.status === 'needs_revision' ? 'pubhub-ai-field-error' : ''}`}><span>简介 <small>{form.domestic.douyin.body.length} / 1000</small></span><textarea value={form.domestic.douyin.body} onChange={(event) => update('douyin', 'body', event.target.value)} /></label><label className="pubhub-field"><span>标签，3–5 个</span><input value={(form.domestic.douyin.topics || []).join('，')} onChange={(event) => update('douyin', 'topics', list(event.target.value))} /></label> </>}
    {activePlatform === 'bilibili' && <>     <strong>B站 <button disabled={aiDisabled} onClick={() => generate('bilibili')}>从视频文案生成</button></strong><AiCandidateChoices platform="bilibili" copy={form.domestic.bilibili} update={update} /><label className="pubhub-field"><span>标题 <small>{form.domestic.bilibili.title.length} / 80</small></span><input value={form.domestic.bilibili.title} onChange={(event) => update('bilibili', 'title', event.target.value)} /></label><label className="pubhub-field"><span>简介 <small>{form.domestic.bilibili.desc.length} / 2000</small></span><textarea value={form.domestic.bilibili.desc} onChange={(event) => update('bilibili', 'desc', event.target.value)} /></label><label className="pubhub-field"><span>标签，最多 10 个</span><input value={(form.domestic.bilibili.tags || []).join('，')} onChange={(event) => update('bilibili', 'tags', list(event.target.value))} /></label> </>}
    {activePlatform === 'xhs' && <>     <strong>小红书 <button disabled={aiDisabled} onClick={() => generate('xhs')}>从视频文案生成</button></strong><AiCandidateChoices platform="xhs" copy={form.domestic.xhs} update={update} /><label className="pubhub-field"><span>标题 <small>{form.domestic.xhs.title.length} / 20</small></span><input value={form.domestic.xhs.title} onChange={(event) => update('xhs', 'title', event.target.value)} /></label><label className={`pubhub-field ${form.domestic.xhs.ai_checks?.description?.status === 'needs_revision' ? 'pubhub-ai-field-error' : ''}`}><span>简介 <small>{form.domestic.xhs.body.length} / 1000</small></span><textarea value={form.domestic.xhs.body} onChange={(event) => update('xhs', 'body', event.target.value)} /></label><label className="pubhub-field"><span>标签，3–5 个</span><input value={(form.domestic.xhs.topics || []).join('，')} onChange={(event) => update('xhs', 'topics', list(event.target.value))} /></label> </>}
    {activePlatform === 'channels' && <>     <strong>视频号 <button disabled={aiDisabled} onClick={() => generate('channels')}>从视频文案生成</button></strong><AiCandidateChoices platform="channels" copy={form.domestic.channels} update={update} />{form.domestic.channels.ai_title_candidates?.length > 0 && <label className="pubhub-field"><span>标题候选选定项</span><input value={form.domestic.channels.ai_selected_title || ''} onChange={(event) => update('channels', 'ai_selected_title', event.target.value)} /></label>}<label className="pubhub-field"><span>短标题 <small>{form.domestic.channels.shortTitle.length} / 16</small></span><input value={form.domestic.channels.shortTitle} onChange={(event) => update('channels', 'shortTitle', event.target.value)} /></label><label className={`pubhub-field ${form.domestic.channels.ai_checks?.description?.status === 'needs_revision' ? 'pubhub-ai-field-error' : ''}`}><span>简介 <small>{form.domestic.channels.body.length} / 1000</small></span><textarea value={form.domestic.channels.body} onChange={(event) => update('channels', 'body', event.target.value)} /></label><label className="pubhub-field"><span>标签，3–5 个</span><input value={(form.domestic.channels.topics || []).join('，')} onChange={(event) => update('channels', 'topics', list(event.target.value))} /></label> </>}
    <div className="pubhub-note">封面从素材版本读取，按平台预检 3:4、4:3 或 16:9。定时时间统一按北京时间填写。</div>
  </div>;
}

function ExtendedCopyFields({ form, setForm, business, generate, aiDisabled, activePlatform }: any) {
  const update = (platform: string, field: any, value?: any) => setForm((current: any) => ({ ...current, extended: { ...current.extended, [platform]: { ...current.extended[platform], ...(typeof field === 'object' ? field : { [field]: value }) } } }));
  const list = (value: string) => value.split(/[，,\n]/).map((item) => item.trim().replace(/^#/, '')).filter(Boolean);
  const ids = business === 'trade' ? ['tiktok', 'linkedin', 'threads', 'pinterest'] : ['wechat_mp', 'zhihu', 'youtube', 'x', 'facebook', 'instagram'];
  const field = (platform: string, key: string, label: string, max?: number, listField = false) => <label className="pubhub-field" key={`${platform}-${key}`}><span>{label}{max && <small>{listField ? (form.extended[platform][key] || []).length : form.extended[platform][key].length} / {max}</small>}</span>{listField ? <input value={(form.extended[platform][key] || []).join('，')} onChange={(event) => update(platform, key, list(event.target.value))} /> : ['body', 'desc', 'caption'].includes(key) ? <textarea value={form.extended[platform][key]} onChange={(event) => update(platform, key, event.target.value)} /> : <input value={form.extended[platform][key]} onChange={(event) => update(platform, key, event.target.value)} />}</label>;
  return <div className="pubhub-domestic-copy">{ids.filter((platform) => platform === activePlatform).map((platform) => <div className="pubhub-copy-platform" key={platform}><strong><Platform id={platform} name />{business === 'trade' || platform !== 'wechat_mp' ? <button disabled={aiDisabled} onClick={() => generate(platform)}>从视频文案生成</button> : <small>本期不启用自动生成</small>}</strong>
    {platform === 'tiktok' && <>{field(platform, 'body', '描述，含话题', 2200)}{field(platform, 'topics', '话题', 5, true)}</>}
    {platform === 'linkedin' && <>{field(platform, 'body', '正文', 3000)}{field(platform, 'link', '目标链接，仅白名单域名')}</>}
    {platform === 'threads' && <>{field(platform, 'body', '正文，含话题', 500)}{field(platform, 'topics', '话题', 2, true)}</>}
    {platform === 'pinterest' && <>{field(platform, 'title', '标题', 100)}{field(platform, 'body', '描述', 500)}{field(platform, 'link', '目标链接，仅白名单域名')}{field(platform, 'board', '看板')}</>}
    {platform === 'wechat_mp' && <>{field(platform, 'title', '标题', 64)}{field(platform, 'summary', '摘要', 120)}{field(platform, 'body', '正文')}</>}
    {platform === 'zhihu' && <><AiCandidateChoices platform="zhihu" copy={form.extended.zhihu} update={update} />{field(platform, 'title', '标题', 100)}{field(platform, 'body', '简介', 2000)}{field(platform, 'topics', '标签，3–5 个', 5, true)}</>}
    {platform === 'youtube' && <><AiCandidateChoices platform="youtube" copy={form.extended.youtube} update={update} />{field(platform, 'title', '标题', 100)}{field(platform, 'desc', '说明', 5000)}{field(platform, 'tags', '标签', undefined, true)}<div className="pubhub-grid pubhub-grid-2"><label className="pubhub-field"><span>是否面向儿童，必选</span><select value={typeof form.extended.youtube.madeForKids === 'boolean' ? String(form.extended.youtube.madeForKids) : ''} onChange={(event) => update('youtube', 'madeForKids', event.target.value === '' ? '' : event.target.value === 'true')}><option value="">请选择</option><option value="false">否</option><option value="true">是</option></select></label><label className="pubhub-field"><span>可见性</span><select value={form.extended.youtube.visibility} onChange={(event) => update('youtube', 'visibility', event.target.value)}><option value="private">私密</option><option value="unlisted">不公开</option><option value="public">公开</option></select></label></div></>}
    {platform === 'x' && <><AiCandidateChoices platform="x" copy={form.extended.x} update={update} /><label className="pubhub-field"><span>正文 <small>{xWeightedLength(form.extended.x.text)} / 280 加权</small></span><textarea value={form.extended.x.text} onChange={(event) => update('x', 'text', event.target.value)} /></label></>}
    {platform === 'facebook' && <><AiCandidateChoices platform="facebook" copy={form.extended.facebook} update={update} /><label className="pubhub-field"><span>上传方式</span><select value={form.extended.facebook.upload_method || 'api'} onChange={(event) => update('facebook', 'upload_method', event.target.value)}><option value="api">API</option><option value="browser">浏览器，只填不发</option></select></label>{field(platform, 'body', '正文')}</>}
    {platform === 'instagram' && <><AiCandidateChoices platform="instagram" copy={form.extended.instagram} update={update} />{field(platform, 'caption', '配文', 2200)}{field(platform, 'hashtags', '话题标签，计入配文', 30, true)}</>}
  </div>)}</div>;
}

export function VideoWorkspace({ apiBase, basePath, business, initialProject, onProjectCreated, onQueueChanged }: any) {
  const toast = useToast();
  // 从发布队列「去审核」跳来时带 ?project=，直接打开该工程
  const [selected, setSelected] = useState(initialProject || '');
  const [activePlatform, setActivePlatform] = useState('');
  const projectApi = useApi(apiBase, selected ? `/editor-project/${encodeURIComponent(selected)}` : null, [selected]);
  const [newBusiness, setNewBusiness] = useState(business === 'all' ? '' : business);
  const activeBusiness = projectApi.data?.project?.business_id || newBusiness;
  const optionsApi = useApi(apiBase, activeBusiness ? `/editor-options?business=${activeBusiness}` : null, [activeBusiness]);
  const aiSettingsApi = useApi(apiBase, '/settings/ai-copy');
  const [notice, setNotice] = useState('');
  const [savedForm, setSavedForm] = useState<any>(null);
  const selectionProject = useRef('');
  const preserveForm = useRef(false);
  const selectedAccounts = useRef<string[]>([]);
  const [aiValidation, setAiValidation] = useState<any>(null);
  const [checkSummary, setCheckSummary] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<any[]>([]);
  const [form, setForm] = useState<any>({
    id: '', title: '', assetId: '', assetVersionId: '', plannedAt: '', videoCopy: '', masterCopy: '', zhCopy: '', accountIds: [],
    metaCaption: '', youtubeTitle: '', youtubeDescription: '', madeForKids: 'false',
    englishReviewed: false, comparisonReviewed: false, humanReviewed: false, aiCheckConfirmed: false, warningsAcknowledged: false,
    domestic: {
      douyin: { title: '', body: '', topics: [] }, bilibili: { title: '', desc: '', tags: [] },
      xhs: { title: '', body: '', topics: [] }, channels: { shortTitle: '', body: '', topics: [] },
    },
    extended: {
      tiktok: { title: '', body: '', summary: '', topics: [], link: '', board: '' }, linkedin: { title: '', body: '', summary: '', topics: [], link: '', board: '' },
      threads: { title: '', body: '', summary: '', topics: [], link: '', board: '' }, pinterest: { title: '', body: '', summary: '', topics: [], link: '', board: '' },
      wechat_mp: { title: '', body: '', summary: '', topics: [], link: '', board: '' }, zhihu: { title: '', body: '', summary: '', topics: [], link: '', board: '' },
      youtube: { title: '', desc: '', tags: [], madeForKids: 'false', visibility: 'private' }, x: { text: '' },
      facebook: { body: '', upload_method: 'api' }, instagram: { caption: '', hashtags: [] },
    },
  });
  useEffect(() => {
    if (!projectApi.data) return;
    if (preserveForm.current) { preserveForm.current = false; return; }
    const meta = activeBusiness === 'trade' ? projectApi.data.jobs.find((job: any) => ['instagram', 'facebook'].includes(job.platform)) : null;
    const youtube = activeBusiness === 'trade' ? projectApi.data.jobs.find((job: any) => job.platform === 'youtube') : null;
    const nextForm = {
      id: projectApi.data.project.id,
      title: projectApi.data.project.title,
      assetId: String(projectApi.data.project.asset_id || ''),
      assetVersionId: String(projectApi.data.jobs[0]?.asset_version_id || ''),
      plannedAt: beijingDateTimeInput(projectApi.data.project.planned_at),
      videoCopy: projectApi.data.project.video_copy || '',
      masterCopy: projectApi.data.project.master_copy || '',
      zhCopy: projectApi.data.project.zh_copy || '',
      accountIds: selectionProject.current === projectApi.data.project.id ? selectedAccounts.current : projectApi.data.jobs.map((job: any) => job.account_id),
      metaCaption: meta?.copy.caption || '',
      youtubeTitle: youtube?.copy.title || '',
      youtubeDescription: youtube?.copy.description || '',
      madeForKids: typeof youtube?.copy.made_for_kids === 'boolean' ? String(youtube.copy.made_for_kids) : '',
      englishReviewed: projectApi.data.jobs.length > 0 && projectApi.data.jobs.every((job: any) => job.copy.english_reviewed === true),
      comparisonReviewed: projectApi.data.jobs.length > 0 && projectApi.data.jobs.every((job: any) => job.copy.comparison_reviewed === true),
      humanReviewed: projectApi.data.jobs.length > 0 && projectApi.data.jobs.every((job: any) => job.copy.human_reviewed === true),
      aiCheckConfirmed: projectApi.data.jobs.length > 0 && projectApi.data.jobs.every((job: any) => job.copy.ai_check_confirmed === true),
      warningsAcknowledged: projectApi.data.jobs.length > 0 && projectApi.data.jobs.every((job: any) => job.copy.warnings_acknowledged === true),
      domestic: Object.fromEntries(['douyin', 'bilibili', 'xhs', 'channels'].map((platform) => [platform,
        projectApi.data.jobs.find((job: any) => job.platform === platform)?.copy || form.domestic[platform]])),
      extended: Object.fromEntries(['tiktok', 'linkedin', 'threads', 'pinterest', 'wechat_mp', 'zhihu', 'youtube', 'x', 'facebook', 'instagram'].map((platform) => [platform,
        { ...form.extended[platform], ...(projectApi.data.jobs.find((job: any) => job.platform === platform)?.copy || {}) }])),
    };
    selectionProject.current = projectApi.data.project.id;
    selectedAccounts.current = nextForm.accountIds;
    setForm(nextForm);
    setSavedForm(nextForm);
  }, [projectApi.data]);
  if (!activeBusiness) return <div className="pubhub-card"><div className="pubhub-card-title">新建发布工程</div><label className="pubhub-field"><span>先选择业务线</span><select value={newBusiness} onChange={(event) => setNewBusiness(event.target.value)}><option value="">请选择</option><option value="ai_media">AI自媒体</option><option value="trade">外贸</option><option value="drama">短剧</option></select></label></div>;
  if (!optionsApi.data) return <Loading error={optionsApi.error} />;
  const requiresEnglishReview = String(optionsApi.data.reviewRequirement || '').includes('english-b2b-content-review');
  const supportedPlatforms = activeBusiness === 'ai_media' ? ['douyin', 'bilibili', 'xhs', 'channels', 'wechat_mp', 'zhihu', 'youtube', 'x', 'facebook', 'instagram'] : ['youtube', 'instagram', 'facebook', 'tiktok', 'linkedin', 'threads', 'pinterest'];
  const supported = optionsApi.data.accounts.filter((account: any) => activeBusiness === 'drama' || supportedPlatforms.includes(account.platform));
  const selectedAsset = optionsApi.data.assets.find((asset: any) => String(asset.id) === String(form.assetId));
  const availableVersions = (optionsApi.data.versions || []).filter((version: any) => String(version.asset_id) === String(form.assetId));
  const selectedVersion = availableVersions.find((version: any) => String(version.id) === String(form.assetVersionId));
  const toggleAccount = (id: string) => setForm((current: any) => {
    const accountIds = current.accountIds.includes(id) ? current.accountIds.filter((value: string) => value !== id) : [...current.accountIds, id];
    if (selected) selectedAccounts.current = accountIds;
    return { ...current, accountIds };
  });
  async function createNew() {
    try {
      setNotice('正在创建发布工程…');
      const copyByPlatform: any = activeBusiness === 'trade' ? {
        youtube: { title: form.youtubeTitle, description: form.youtubeDescription, privacy_status: 'private', made_for_kids: form.madeForKids === '' ? null : form.madeForKids === 'true', english_reviewed: form.englishReviewed, comparison_reviewed: form.comparisonReviewed, warnings_acknowledged: form.warningsAcknowledged },
        instagram: { caption: form.metaCaption, english_reviewed: form.englishReviewed, comparison_reviewed: form.comparisonReviewed, warnings_acknowledged: form.warningsAcknowledged },
        facebook: { caption: form.metaCaption, english_reviewed: form.englishReviewed, comparison_reviewed: form.comparisonReviewed, warnings_acknowledged: form.warningsAcknowledged },
        ...Object.fromEntries(['tiktok', 'linkedin', 'threads', 'pinterest'].map((platform) => [platform, { ...form.extended[platform], english_reviewed: form.englishReviewed, comparison_reviewed: form.comparisonReviewed, warnings_acknowledged: form.warningsAcknowledged }])),
      } : {
        ...Object.fromEntries(['douyin', 'bilibili', 'xhs', 'channels'].map((platform) => [platform, { ...form.domestic[platform], human_reviewed: form.humanReviewed, ai_check_confirmed: form.aiCheckConfirmed, warnings_acknowledged: form.warningsAcknowledged }])),
        ...Object.fromEntries(['wechat_mp', 'zhihu', 'youtube', 'x', 'facebook', 'instagram'].map((platform) => [platform, { ...form.extended[platform], human_reviewed: form.humanReviewed, ai_check_confirmed: form.aiCheckConfirmed, warnings_acknowledged: form.warningsAcknowledged }])),
      };
      const result = await apiMutation(apiBase, '/projects', 'POST', { ...form, businessId: activeBusiness, assetId: Number(form.assetId), assetVersionId: form.assetVersionId ? Number(form.assetVersionId) : null, copyByPlatform });
      setSelected(result.projectId); onProjectCreated?.(result.projectId); onQueueChanged?.();
      optionsApi.reload();
      setNotice('发布工程已创建。'); toast('发布工程已创建', 'success');
    } catch (error: any) { setNotice(error.message); toast(error.message, 'error'); }
  }
  async function save(runChecks = false, onlyJobId?: number) {
    if (!projectApi.data || busy) return;
    const { eligible: targets, skipped: skippedPreflight } = partitionPreflightTargets(projectApi.data.jobs, form.accountIds, onlyJobId, runChecks);
    if (!targets.length) { setNotice('没有可预检的草稿或失败任务'); return; }
    const untouchedChanges = savedForm && projectApi.data.jobs.some((job: any) =>
      !targets.some((target: any) => target.id === job.id) &&
      JSON.stringify(editorCopyFor(job, form, activeBusiness, requiresEnglishReview)) !== JSON.stringify(editorCopyFor(job, savedForm, activeBusiness, requiresEnglishReview)));
    setBusy(true); if (!runChecks) setCheckSummary([]); setNotice('正在逐平台保存和预检…');
    let projectSaved = false;
    try {
      const results = await runSequential(targets, async (job: any) => {
        if (runChecks && !['draft', 'ready', 'failed'].includes(job.state)) {
          await apiMutation(apiBase, `/jobs/${job.id}/reopen`, 'POST', { state: job.state });
        }
        await apiMutation(apiBase, `/jobs/${job.id}`, 'PUT', {
          copy: editorCopyFor(job, form, activeBusiness, requiresEnglishReview), scheduledAt: form.plannedAt || null, assetVersionId: form.assetVersionId ? Number(form.assetVersionId) : null,
          ...(!projectSaved ? { title: form.title, videoCopy: form.videoCopy, masterCopy: form.masterCopy, zhCopy: form.zhCopy, plannedAt: form.plannedAt || null } : {}),
        });
        projectSaved = true;
        return runChecks ? await apiMutation(apiBase, `/jobs/${job.id}/preflight`) : null;
      });
      if (untouchedChanges || results.some((row: any) => !row.ok)) preserveForm.current = true;
      if (runChecks) {
        setCheckSummary((previous: any[]) => onlyJobId == null ? results : [...previous.filter((row: any) => row.item.id !== onlyJobId), ...results]);
        const passed = results.filter((row: any) => row.ok && row.value.ready).length;
        const msg = (passed === results.length ? `${passed} 个账号预检通过` : `${passed} 个通过，${results.length - passed} 个未通过`) + (skippedPreflight.length ? `；${skippedPreflight.length} 个账号因当前状态未预检。` : '。') + (untouchedChanges ? '其他账号的未保存修改已保留，请勾选并保存。' : '');
        setNotice(msg); toast(msg, passed === results.length ? 'success' : 'warn');
      } else { if (results.some((row: any) => !row.ok)) setCheckSummary(results.filter((row: any) => !row.ok)); const msg = results.every((row: any) => row.ok) ? '草稿已保存。字段变化会立即撤销旧批准。' : results.filter((row: any) => !row.ok).map((row: any) => `${PLATFORM_NAMES[row.item.platform] || row.item.platform}：${row.error}`).join('；'); setNotice(msg); toast(msg, results.every((row: any) => row.ok) ? 'success' : 'error'); }
    } finally { projectApi.reload(); onQueueChanged?.(); setBusy(false); }
  }
  const jobs = projectApi.data?.jobs || [];
  const platforms = [...new Set(supported.filter((account: any) => form.accountIds.includes(account.id)).map((account: any) => account.platform))] as string[];
  const active = platforms.includes(activePlatform) ? activePlatform : (platforms.find((p: string) => jobs.some((j: any) => j.platform === p && j.checks?.some((c: any) => c.status !== 'pass'))) || platforms[0]);
  const step = computeWorkspaceStep(projectApi.data?.project, jobs);
  const dirty = Boolean(selected && savedForm && JSON.stringify({ ...form, accountIds: [] }) !== JSON.stringify({ ...savedForm, accountIds: [] }));
  const { eligible: targets, skipped: skippedPreflight } = partitionPreflightTargets(jobs, form.accountIds, null, true);
  const { plan, skipped } = oneClickPlan(jobs, form.accountIds);
  const browserPlan = browserPublishPlan(jobs, form.accountIds, checkSummary, dirty);
  const setAccounts = (ids: string[]) => { selectedAccounts.current = ids; setForm((current: any) => ({ ...current, accountIds: ids })); };
  async function executePlan() {
    if (busy || dirty || !browserPlan.length) return;
    setBusy(true);
    const rows = browserPlan.map((entry: any) => ({ ...entry, status: '等待中' })); setProgress([...rows]);
    for (const row of rows) {
      try {
        if (row.needsApprove) { row.status = '批准中'; setProgress([...rows]); await apiMutation(apiBase, `/jobs/${row.job.id}/approve`, 'POST', { note: '本机人工批准' }); }
        row.status = '填写中'; setProgress([...rows]);
        row.result = await apiMutation(apiBase, `/jobs/${row.job.id}/fill`, 'POST');
        row.status = row.result?.state === 'unknown' ? '失败：结果待核实，请人工核实' : '完成';
      } catch (error: any) { row.status = `失败：${error.message}`; }
      setProgress([...rows]);
    }
    setBusy(false); projectApi.reload(); onQueueChanged?.();
    const okCount = rows.filter((r: any) => r.status === '完成').length;
    toast(`执行结束：完成 ${okCount} 个，失败 ${rows.length - okCount} 个`, okCount === rows.length ? 'success' : 'warn');
  }

  const aiCheckIssues = [...Object.entries(form.domestic), ...Object.entries(form.extended)].flatMap(([platform, copy]: any) => {
    const checks = copy.ai_checks || {};
    const rows = [...(checks.title_candidates || []), ...(checks.search_terms || []), checks.description, ...(checks.short_title_candidates || []), ...(checks.short_search_terms || []), ...(checks.tags || [])].filter((item) => item && item.status !== 'pass');
    return rows.flatMap((item) => (item.items?.length ? item.items : [item.message || '检查未运行']).map((message: string) => `${PLATFORM_NAMES[platform] || platform}：${message}`));
  });
  async function acceptNote(id: number) {
    try { await apiMutation(apiBase, `/business-notes/${id}/done`); optionsApi.reload(); setNotice('下期备注已标记为已采纳。'); }
    catch (error: any) { setNotice(error.message); }
  }
  const ruleState = aiSettingsApi.data?.rules?.[activeBusiness];
  const aiDisabled = !aiSettingsApi.data?.enabled || ruleState?.status !== 'confirmed' || !form.videoCopy.trim();
  async function loadVideoCopy(assetId: string) {
    if (!assetId) return;
    try {
      const result = await apiMutation(apiBase, `/assets/${assetId}/video-copy`, 'GET');
      if (result.text) setForm((current: any) => ({ ...current, videoCopy: current.videoCopy || result.text }));
    } catch (error: any) { setNotice(error.message); }
  }
  async function generateCopy(platform?: string) {
    const autoPlatforms = activeBusiness === 'ai_media' ? new Set(['douyin', 'bilibili', 'xhs', 'channels', 'zhihu', 'youtube', 'x', 'facebook', 'instagram']) : null;
    const selectedPlatforms = platform ? [platform] : [...new Set(form.accountIds.map((id: string) => optionsApi.data.accounts.find((account: any) => account.id === id)?.platform).filter(Boolean))];
    const platforms = autoPlatforms ? selectedPlatforms.filter((id: string) => autoPlatforms.has(id)) : selectedPlatforms;
    if (!platforms.length) { setNotice('请先选择要生成的平台账号。'); return; }
    try {
      setNotice('正在生成 AI 草稿…');
      const result = await apiMutation(apiBase, '/ai/copy', 'POST', { businessId: activeBusiness, projectId: selected || form.id || null, videoCopy: form.videoCopy, masterCopy: form.masterCopy, platforms });
      setForm((current: any) => {
        const next = structuredClone(current);
        for (const id of platforms) {
          const value = result.platforms[id];
          if (!value) continue;
          if (activeBusiness === 'ai_media') {
            const metadata = { ai_generated: true, ai_title_candidates: value.title_candidates || [], ai_short_title_candidates: value.short_title_candidates || [], ai_selected_title_index: null, ai_selected_short_title_index: null, ai_selected_title: '', ai_description: value.description || '', ai_tags: value.tags || [], ai_checks: result.checks?.[id] || {}, ai_check_confirmed: false };
            if (id === 'channels') next.domestic[id] = { ...next.domestic[id], ...metadata, shortTitle: '', body: value.description || '', topics: value.tags || [] };
            else if (['douyin', 'xhs'].includes(id)) next.domestic[id] = { ...next.domestic[id], ...metadata, title: '', body: value.description || '', topics: value.tags || [] };
            else if (id === 'bilibili') next.domestic[id] = { ...next.domestic[id], ...metadata, title: '', desc: value.description || '', tags: value.tags || [] };
            else if (id === 'youtube') next.extended[id] = { ...next.extended[id], ...metadata, title: '', desc: value.description || '', tags: value.tags || [] };
            else if (id === 'x') next.extended[id] = { ...next.extended[id], ...metadata, text: '' };
            else if (id === 'facebook') next.extended[id] = { ...next.extended[id], ...metadata, body: '' };
            else if (id === 'instagram') next.extended[id] = { ...next.extended[id], ...metadata, caption: '', hashtags: value.tags || [] };
            else next.extended[id] = { ...next.extended[id], ...metadata, title: '', body: value.description || '', topics: value.tags || [] };
            next.aiCheckConfirmed = false;
          } else if (id === 'youtube') { next.youtubeTitle = value.title; next.youtubeDescription = value.text || value.body; }
          else if (['instagram', 'facebook'].includes(id)) next.metaCaption = value.text || value.body;
          else next.extended[id] = { ...next.extended[id], ...value, body: value.text || value.body };
        }
        if (result.zhCopy) next.zhCopy = result.zhCopy;
        return next;
      });
      setAiValidation(result.validation);
      setNotice('已填入 AI 草稿，需人工修改确认。请保存后重新预检。');
    } catch (error: any) { setNotice(error.message); }
  }
  return <>
    {optionsApi.data.notes?.length > 0 && <div className="pubhub-card pubhub-editor-notes"><div className="pubhub-card-title">本业务线下期备注 <small>{optionsApi.data.notes.length} 条未完成</small></div>{optionsApi.data.notes.map((note: any) => <div className="pubhub-note-row" key={note.id}><span><strong>{note.text}</strong><small>来自 {note.source_title}</small></span><button onClick={() => acceptNote(note.id)}>已采纳</button></div>)}</div>}
    <div className="pubhub-steps">{['选材与账号', '文案与预检', '浏览器填写', '发布收尾'].map((label, i) => <span key={label} className={step.current === i + 1 ? 'on' : step.completed.includes(i + 1) ? 'done' : ''}>{i + 1}. {label}</span>)}</div>
    {selected && <div className="pubhub-card pubhub-summary-bar"><div><strong>{form.title || selected}</strong> <span className="pubhub-muted">{selectedAsset ? `${videoRatio(selectedAsset.width, selectedAsset.height)} · ${formatDuration(selectedAsset.duration)} · ${resolutionLabel(selectedAsset.width, selectedAsset.height)} · faststart ${selectedAsset.faststart ? '✓' : '–'}` : ''}</span></div><div className="pubhub-summary-accounts">{supported.filter((a: any) => form.accountIds.includes(a.id)).map((a: any) => <span className="pubhub-tag pubhub-neutral" key={a.id}>@{a.handle}</span>)}</div></div>}
    <div className="pubhub-grid pubhub-editor-grid">
      <details className="pubhub-card pubhub-project-details" open={!selected}><summary className="pubhub-card-title">素材与工程信息 <small>查看或修改</small></summary>
        <label className="pubhub-field"><span>内容 ID</span><input disabled={Boolean(selected)} value={form.id} onChange={(event) => setForm({ ...form, id: event.target.value })} /></label>
        <label className="pubhub-field"><span>标题</span><input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })} /></label>
        <label className="pubhub-field"><span>计划时间，北京时间</span><input type="datetime-local" value={form.plannedAt} onChange={(event) => setForm({ ...form, plannedAt: event.target.value })} /></label>
        <label className="pubhub-field"><span>素材，只列当前业务线档案</span><select disabled={Boolean(selected)} value={form.assetId} onChange={(event) => { const asset = optionsApi.data.assets.find((item: any) => String(item.id) === event.target.value); setForm({ ...form, assetId: event.target.value, assetVersionId: asset?.default_version_id ? String(asset.default_version_id) : '' }); loadVideoCopy(event.target.value); }}><option value="">请选择</option>{optionsApi.data.assets.map((asset: any) => <option key={asset.id} value={asset.id}>{asset.title} · {formatDuration(asset.duration)} · {asset.width || '–'}×{asset.height || '–'} · faststart {asset.faststart ? '✓' : '–'}</option>)}</select>{selectedAsset && <small>{selectedAsset.width || '–'}×{selectedAsset.height || '–'} · {selectedAsset.fps || '–'} fps · {selectedAsset.vcodec || '–'} / {selectedAsset.acodec || '–'} · sha256 {selectedAsset.sha256.slice(0, 4)}…{selectedAsset.sha256.slice(-4)} · faststart {selectedAsset.faststart ? '✓' : '–'}</small>}</label>
        <label className="pubhub-field"><span>素材版本与封面组</span><select value={form.assetVersionId} onChange={(event) => setForm({ ...form, assetVersionId: event.target.value })}><option value="">无素材版本</option>{availableVersions.map((version: any) => <option key={version.id} value={version.id}>{version.version}{version.variant ? ` · ${version.variant}` : ''}</option>)}</select>{selectedVersion && <small>封面比例 {Object.keys(JSON.parse(selectedVersion.cover_set || '{}')).map((ratio) => ratio.replace('x', ':')).join('、') || '未配置'}</small>}</label>
        {!selected && <div className="pubhub-field"><span>选择发布账号</span>{supported.map((account: any) => <label className="pubhub-account-choice" key={account.id}><input type="checkbox" checked={form.accountIds.includes(account.id)} onChange={() => toggleAccount(account.id)} /><Platform id={account.platform} /><span>{account.handle}</span></label>)}</div>}
        <div className="pubhub-note">素材、发布工程和账号必须属于同一业务线，服务端与数据库都会校验。</div>
      </details>
      <div className="pubhub-card"><div className="pubhub-card-title">各平台文案 <button disabled={aiDisabled} onClick={() => generateCopy()}>一键生成所选平台</button></div>
        <div className="pubhub-platform-tabs">{platforms.length ? platforms.map((platform: string) => {
          const pJobs = jobs.filter((j: any) => form.accountIds.includes(j.account_id) && j.platform === platform);
          const hasIssue = pJobs.some((j: any) => j.state === 'failed' || j.checks?.some((c: any) => c.status !== 'pass'));
          const allOk = pJobs.length > 0 && pJobs.every((j: any) => partitionPreflightChecks(j.checks || []).allPassed);
          return <button key={platform} className={active === platform ? 'on' : ''} onClick={() => setActivePlatform(platform)}><Platform id={platform} name />{hasIssue ? <span className="pubhub-tag pubhub-state-filled">!</span> : allOk ? <span className="pubhub-tag pubhub-ok">✓</span> : null}</button>;
        }) : <span className="pubhub-muted">请先在「工程信息、账号与全局文案」中勾选至少一个发布账号</span>}</div>
        <details className="pubhub-copy-source"><summary>视频文案与母稿</summary><label className="pubhub-field"><span>视频文案，事实来源 <small>{form.videoCopy.length} 字符</small></span><textarea value={form.videoCopy} onChange={(event) => setForm({ ...form, videoCopy: event.target.value })} placeholder="选素材时会自动读取同目录口播稿、文稿、脚本或同名 SRT，也可手动粘贴" /></label>
        <p className="pubhub-muted">AI 设置：{aiSettingsApi.data?.enabled ? '已开启' : '已关闭'}；{ruleState?.message || '规则检查中'}。</p>
        <label className="pubhub-field"><span>母稿 <small>{form.masterCopy.length} 字符</small></span><textarea value={form.masterCopy} onChange={(event) => setForm({ ...form, masterCopy: event.target.value })} /></label></details>
        {activeBusiness === 'trade' ? <>{active === 'youtube' && <><strong>YouTube <button disabled={aiDisabled} onClick={() => generateCopy('youtube')}>从视频文案生成</button></strong><label className="pubhub-field"><span>YouTube 标题 <small>{form.youtubeTitle.length} / 100</small></span><input value={form.youtubeTitle} onChange={(event) => setForm({ ...form, youtubeTitle: event.target.value })} /></label>
        <label className="pubhub-field"><span>YouTube 说明 <small>{form.youtubeDescription.length} / 5000</small></span><textarea value={form.youtubeDescription} onChange={(event) => setForm({ ...form, youtubeDescription: event.target.value })} /></label>
        <div className="pubhub-grid pubhub-grid-2"><label className="pubhub-field"><span>可见性</span><input disabled value="私密" /></label><label className="pubhub-field"><span>面向儿童，必选</span><select value={form.madeForKids} onChange={(event) => setForm({ ...form, madeForKids: event.target.value })}><option value="">请选择</option><option value="false">否</option><option value="true">是</option></select></label></div>
        </>}{['instagram', 'facebook'].includes(active) && <><strong>Instagram / Facebook <button disabled={aiDisabled} onClick={() => generateCopy('instagram')}>从视频文案生成</button></strong><label className="pubhub-field"><span>Instagram / Facebook 共用 caption <small>{form.metaCaption.length} / 2200</small></span><textarea value={form.metaCaption} onChange={(event) => setForm({ ...form, metaCaption: event.target.value })} /><small>两个平台页签编辑同一个字段，发布器只接收这一份文案。</small></label></>}</> : <DomesticCopyFields form={form} setForm={setForm} generate={generateCopy} aiDisabled={aiDisabled} activePlatform={active} />}
        <ExtendedCopyFields form={form} setForm={setForm} business={activeBusiness} generate={generateCopy} aiDisabled={aiDisabled} activePlatform={active} />
        <label className="pubhub-field"><span>中文对照，仅审核不发布</span><textarea value={form.zhCopy} onChange={(event) => setForm({ ...form, zhCopy: event.target.value })} /></label>
        {aiValidation && <div className="pubhub-note"><strong>AI 草稿，需人工修改确认。</strong>{Object.values(aiValidation).flatMap((item: any) => item.errors || []).length ? <ul>{Object.entries(aiValidation).flatMap(([id, item]: any) => (item.errors || []).map((message: string) => <li className="pubhub-warn-text" key={`${id}-${message}`}>{PLATFORM_NAMES[id] || id}：{message}，原文未截断</li>))}</ul> : <span> 字数校验通过。</span>}</div>}
        {aiCheckIssues.length > 0 && <div className="pubhub-note"><strong>活人感检查结果</strong><ul>{aiCheckIssues.map((message: string, index: number) => <li className="pubhub-warn-text" key={`${message}-${index}`}>{message}</li>)}</ul><small>检查未通过只作提醒，不挡发布；需要时修改文案后重新生成。</small></div>}
      </div>
      <div className="pubhub-card pubhub-publish-controls"><div className="pubhub-card-title">选择发布平台</div>
        {selected ? <><div className="pubhub-batch-actions"><span>勾选本次处理的账号</span><button onClick={() => setAccounts(jobs.map((job: any) => job.account_id))} disabled={busy}>全选</button><button onClick={() => setAccounts([])} disabled={busy}>清空</button></div><div className="pubhub-batch-options">{supported.filter((account: any) => jobs.some((job: any) => job.account_id === account.id)).map((account: any) => <label key={account.id} className="pubhub-batch-option"><input type="checkbox" disabled={busy} checked={form.accountIds.includes(account.id)} onChange={() => toggleAccount(account.id)} /><Platform id={account.platform} /><span>{PLATFORM_NAMES[account.platform] || account.platform}<small>{account.handle}</small></span></label>)}</div></> : <p className="pubhub-muted">请在素材与工程信息中选择账号。</p>}
        <div className="pubhub-control-separator"/><div className="pubhub-card-title">预检与发布</div><div className="pubhub-batch-summary">已选择 {form.accountIds.length} 个账号 · 可填写 {browserPlan.length} 个</div>
        {skippedPreflight.length > 0 && <div className="pubhub-preflight-issues"><strong>{skippedPreflight.length} 个已选账号当前不能重新预检</strong>{skippedPreflight.map(({ job, reason }: any) => <div key={job.id}><Platform id={job.platform} name /> · {job.handle || job.account_id}：{reason}</div>)}</div>}
        {jobs.filter((job: any) => form.accountIds.includes(job.account_id)).map((job: any) => { const result = checkSummary.find((row: any) => row.item.id === job.id); const issues = (job.checks || []).filter((check: any) => check.status === 'fail' || check.status === 'warn'); if (!issues.length && (!result || result.ok)) return null; return <div className="pubhub-preflight-issues" key={job.id}><strong><Platform id={job.platform} name /> · {job.handle || job.account_id}</strong>{result && !result.ok && <p className="pubhub-warn-text">预检请求失败：{result.error}</p>}{issues.map((item: any) => <div className={item.status === 'fail' ? 'pubhub-warn-text' : 'pubhub-muted'} key={item.id}>{item.status === 'fail' ? '✕' : '⚠'} {item.label}{item.detail && <small className="pubhub-block">{item.detail}</small>}</div>)}</div>; })}
        <div className="pubhub-control-actions">{selected ? <><button disabled={busy || !targets.length} onClick={() => save(true)}>保存并预检所选（{targets.length}）</button><button className="primary" disabled={busy || dirty || !browserPlan.length} onClick={executePlan}>一键填写预检通过的账号（{browserPlan.length}）</button><button disabled={busy || !targets.length} onClick={() => save(false)}>保存所选草稿</button></> : <button className="primary" disabled={!activeBusiness || !form.id || !form.assetId || !form.accountIds.length} onClick={createNew}>创建发布工程</button>}</div>
        {dirty && <p className="pubhub-invalidated">文案或素材已修改，请先保存并预检。修改会使已有批准失效。</p>}
        {plan.some((entry: any) => entry.action !== 'fill') && <p className="pubhub-muted">API 上传和外贸发布包请在下方执行与收尾中单独批准处理。</p>}
        <p className="pubhub-muted">未通过、未勾选或结果待核实的任务不会自动执行。国内平台由你完成最终发布。</p>{notice && <p className="pubhub-notice">{notice}</p>}
      </div>
    </div>
    {selected && <FlatFilledQueue key={jobs.map((job: any) => `${job.id}:${job.state}`).join(',')} apiBase={apiBase} basePath={basePath} business={activeBusiness} projectId={selected} showAllStates onQueueChanged={() => { projectApi.reload(); onQueueChanged?.(); }} />}
    {progress.length > 0 && <div className="pubhub-card pubhub-section"><div className="pubhub-card-title">浏览器填写进度</div>{progress.map((row: any) => <div className="pubhub-publish-row" key={row.job.id}><Platform id={row.job.platform} name /> · {row.job.handle || row.job.account_id}　{row.status}</div>)}</div>}
  </>;
}

