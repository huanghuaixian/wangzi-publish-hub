// 国内文章批次：有序执行，每个平台独立报告；未经现场校准的平台不能执行。
export const ARTICLE_BATCH_PLATFORMS = Object.freeze({
  wechat_mp: { label: '公众号', enabled: true, accountId: 'ai-wechat-main' },
  zhihu: { label: '知乎', enabled: true, accountId: 'ai-zhihu-main' },
  csdn: { label: 'CSDN', enabled: true, accountId: 'ai-csdn-main' },
  bilibili: { label: 'B站专栏', enabled: false },
  toutiao: { label: '头条号', enabled: false },
});

export async function runArticleBatch({ articleId, targets, getStatus, run }) {
  if (!/^[a-f0-9]{64}$/.test(String(articleId || ''))) throw new Error('文章 ID 无效');
  if (!Array.isArray(targets) || !targets.length || targets.length > 5) throw new Error('请选择文章平台');
  const seen = new Set();
  for (const target of targets) {
    if (!target || !Object.hasOwn(ARTICLE_BATCH_PLATFORMS, target.platform) || seen.has(target.platform)) throw new Error('文章平台无效或重复');
    if (target.fields?.reviewed !== true) throw new Error('请先审核每个平台的文章');
    seen.add(target.platform);
  }
  const results = [];
  for (const target of targets) {
    const spec = ARTICLE_BATCH_PLATFORMS[target.platform];
    if (!spec.enabled) { results.push({ platform: target.platform, state: 'unavailable', message: '编辑器尚未现场验收' }); continue; }
    try {
      const status = await getStatus(target.platform, spec.accountId);
      if (['filled', 'published', 'uploading', 'unknown'].includes(status)) {
        results.push({ platform: target.platform, state: 'skipped', message: `当前状态 ${status}，请先核实，未重复填写` });
        continue;
      }
      const value = await run(target.platform, target.fields);
      results.push({ platform: target.platform, state: 'filled', message: value.message || '已填写，等待人工发布', task_id: value.task_id });
    } catch (error) { results.push({ platform: target.platform, state: 'failed', message: error.message || '填写失败' }); }
  }
  return { results };
}
