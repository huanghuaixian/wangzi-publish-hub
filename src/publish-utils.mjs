export function beijingDateTimeInput(value) {
  if (!value) return '';
  const text = String(value);
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(text) ? `${text}+08:00` : text;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function editorCopyFor(job, form, activeBusiness, requiresEnglishReview) {
  const common = requiresEnglishReview
    ? { english_reviewed: form.englishReviewed, comparison_reviewed: form.comparisonReviewed, warnings_acknowledged: form.warningsAcknowledged }
    : { human_reviewed: form.humanReviewed, ai_check_confirmed: form.aiCheckConfirmed, warnings_acknowledged: form.warningsAcknowledged };
  const original = job?.copy && typeof job.copy === 'object' ? job.copy : {};
  if (job.platform === 'youtube' && activeBusiness === 'trade') return {
    ...original, ...common, title: form.youtubeTitle, description: form.youtubeDescription,
    privacy_status: 'private', made_for_kids: form.madeForKids === '' ? null : form.madeForKids === 'true',
  };
  if (['douyin', 'bilibili', 'xhs', 'channels'].includes(job.platform)) return { ...original, ...form.domestic[job.platform], ...common };
  if (['tiktok', 'linkedin', 'threads', 'pinterest', 'wechat_mp', 'zhihu'].includes(job.platform)
      || activeBusiness === 'ai_media' && ['youtube', 'x', 'facebook', 'instagram'].includes(job.platform)) {
    return { ...original, ...form.extended[job.platform], ...common };
  }
  return { ...original, ...common, caption: form.metaCaption };
}

export function currentArticlePreflight(preflight, platform, articleId) {
  return preflight?.platform === platform && preflight?.articleId === articleId ? preflight : null;
}

export function apiErrorHint(status) {
  return status === 401 ? '请确认 URL 中带有本地口令参数 key。' : '接口报错，请根据上方原始信息排查。';
}

export function publishActionFor(job) {
  const method = job.copy?.upload_method ?? job.uploadMethod ?? 'api';
  if (job.driver === 'browser' || (job.account_id === 'ai-facebook-main' && method === 'browser')) return 'fill';
  if (job.account_id === 'ai-facebook-main' && method === 'api') return 'api-upload';
  if (job.driver !== 'browser' && !job.handoff_dir) return 'handoff';
  return null;
}

export function oneClickPlan(jobs, accountIds) {
  const plan = [], skipped = [];
  for (const job of jobs.filter((item) => accountIds.includes(item.account_id))) {
    const action = publishActionFor(job);
    if (!['ready', 'approved'].includes(job.state)) skipped.push({ job, reason: `状态为 ${job.state}，不可推进` });
    else if (!action) skipped.push({ job, reason: '发布包已生成，无需重复处理' });
    else plan.push({ job, needsApprove: job.state === 'ready', action });
  }
  return { plan, skipped };
}

// Only browser tasks with a current, successful preflight may start in bulk.
export function browserPublishPlan(jobs, accountIds, checkSummary = [], dirty = false) {
  if (dirty) return [];
  const { plan } = oneClickPlan(jobs, accountIds);
  return plan.filter(({ job, action }) => {
    const lastResult = checkSummary.find((row) => row.item.id === job.id);
    return action === 'fill' && job.checks?.length > 0
      && !job.checks.some((check) => check.status === 'fail')
      && (!lastResult || (lastResult.ok && lastResult.value?.ready));
  });
}

export function partitionPreflightTargets(jobs, accountIds, onlyJobId = null, manualRound = false) {
  const eligible = [], skipped = [];
  const reasons = {
    approved: '已批准，可在执行与收尾处理',
    filled: '已填写，等待你在平台发布',
    uploading: '正在执行，不能重新预检',
    submitted: '已提交，不能重新预检',
    scheduled: '已定时，不能重新预检',
    published: '已发布，不能重新预检',
    unknown: '结果待核实，不能自动重试或重新预检',
  };
  for (const job of jobs) {
    if (!accountIds.includes(job.account_id) || (onlyJobId != null && job.id !== onlyJobId)) continue;
    if (['draft', 'ready', 'failed'].includes(job.state) || (manualRound && ['approved','filled','submitted','scheduled','published','unknown'].includes(job.state))) eligible.push(job);
    else skipped.push({ job, reason: reasons[job.state] || '当前状态不支持重新预检' });
  }
  return { eligible, skipped };
}

export async function runSequential(items, step) {
  const results = [];
  for (const item of items) {
    try { results.push({ item, ok: true, value: await step(item) }); }
    catch (error) { results.push({ item, ok: false, error: error?.message || String(error) }); }
  }
  return results;
}

export function summarizePublishedResults(results) {
  const summary = { synced: 0, notFound: 0, errors: 0, rows: [] };
  for (const result of results) {
    let message;
    if (!result.ok) { summary.errors++; message = `出错：${result.error}`; }
    else if (!result.value?.found) { summary.notFound++; message = '平台列表暂未找到'; }
    else { summary.synced++; message = `已同步：${result.value.state === 'scheduled' ? '已定时' : '已发布'}`; }
    summary.rows.push({ id: result.item.id, message, notFound: result.ok && !result.value?.found });
  }
  return summary;
}

// 混合状态时优先突出需要处理的任务，避免异常被完成状态掩盖。
export function projectStatusGroup(jobs = []) {
  const states = jobs.map((job) => job.state);
  if (states.some((state) => ['failed', 'unknown'].includes(state))) return 'attention';
  if (states.includes('filled')) return 'ready_to_publish';
  if (states.length && states.every((state) => ['submitted', 'scheduled', 'published'].includes(state))) return 'done';
  return 'preparing';
}

export function groupQueueByProject(jobs = []) {
  const groups = new Map();
  for (const job of jobs) {
    if (!groups.has(job.project_id)) groups.set(job.project_id, { project_id: job.project_id, title: job.title, business_id: job.business_id, jobs: [], counts: {}, platforms: [], planned_at: null });
    const group = groups.get(job.project_id);
    group.jobs.push(job);
    group.counts[job.state] = (group.counts[job.state] || 0) + 1;
    if (job.platform && !group.platforms.includes(job.platform)) group.platforms.push(job.platform);
    if (job.planned_at && (!group.planned_at || job.planned_at < group.planned_at)) group.planned_at = job.planned_at;
  }
  return [...groups.values()].map((group) => ({ ...group, group: projectStatusGroup(group.jobs) }));
}

export function computeWorkspaceStep(project, jobs = []) {
  if (!project || !jobs.length) return { current: 1, completed: [] };
  if (jobs.some((job) => ['filled', 'submitted', 'scheduled', 'published'].includes(job.state))) return { current: 4, completed: [1, 2, 3] };
  if (jobs.some((job) => ['approved', 'uploading'].includes(job.state) || job.handoff_dir)) return { current: 3, completed: [1, 2] };
  return { current: 2, completed: [1] };
}

export function partitionPreflightChecks(checks = []) {
  const passed = checks.filter((check) => check.status === 'pass');
  const warnings = checks.filter((check) => check.status === 'warn');
  const failures = checks.filter((check) => check.status === 'fail');
  return { passed, warnings, failures, allPassed: checks.length > 0 && passed.length === checks.length };
}
