export const BUSINESSES = [
  ['all', '全部', ''],
  ['ai_media', 'AI自媒体', '#7b5cff'],
  ['trade', '外贸', '#1f7ae0'],
  ['drama', '短剧', '#e8743b'],
];

export const PLATFORM_NAMES: Record<string, string> = {
  douyin: '抖音', bilibili: 'B站', xhs: '小红书', channels: '视频号', wechat_mp: '公众号',
  youtube: 'YouTube', facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', x: 'X',
  linkedin: 'LinkedIn', threads: 'Threads', pinterest: 'Pinterest', zhihu: '知乎', csdn: 'CSDN', unknown: '未知平台',
};

export const PLATFORM_SHORT: Record<string, string> = {
  douyin: '抖', bilibili: 'B', xhs: '红', channels: '视', wechat_mp: '公', youtube: 'YT',
  facebook: 'FB', instagram: 'IG', tiktok: 'TT', x: 'X', linkedin: 'in', threads: 'Th', pinterest: 'P', zhihu: '知', csdn: 'C', unknown: '?',
};

export const PLATFORM_COLORS: Record<string, string> = {
  douyin: '#111', bilibili: '#fb7299', xhs: '#ff2442', channels: '#f7a400', wechat_mp: '#07c160',
  youtube: '#ff0000', facebook: '#1877f2', instagram: '#c13584', tiktok: '#25292e', x: '#000',
  linkedin: '#0a66c2', threads: '#333', pinterest: '#bd081c', zhihu: '#056de8', csdn: '#d53a32', unknown: '#777',
};

export const STATE_NAMES: Record<string, string> = {
  published: '已发布', scheduled: '已定时', filled: '待你点发布', approved: '已批准', ready: '待批准',
  draft: '草稿', failed: '失败', unknown: '结果待核实', submitted: '已提交', uploading: '上传中',
};

export const TRIGGER_NAMES: Record<string, string> = { manual: '手动', weekly: '每周', import: '导入', demo: '演示' };
export const COLLECT_STATUS_NAMES: Record<string, string> = { pending: '等待中', running: '进行中', completed: '已完成', partial: '部分完成', failed: '失败' };
export const TITLE_TYPE_NAMES: Record<string, string> = { tutorial: '教程/步骤', list: '清单', compare: '对比', question: '提问', story: '故事', number: '数字', other: '其他' };
export const HOOK_NAMES: Record<string, string> = { result_first: '结果先行', question: '提问', pain: '痛点', counterintuitive: '反常识', number: '数字', story: '故事', other: '其他' };
export const VERDICT_NAMES: Record<string, string> = { above: '超过同类', par: '持平', below: '低于同类', insufficient: '样本不足' };

export const NAV = [['workbench', '工作台'], ['publish', '发布中心'], ['calendar', '排期日历'], ['assets-data', '素材与数据'], ['settings-accounts', '设置与账号']];
export const PAGE_TITLES: Record<string, string> = Object.fromEntries(NAV.map(([key, title]) => [key, title]));
export const PACKAGE_STATUS_CLASSES: Record<string, string> = {
  '可导入': 'pubhub-ok', '已导入': 'pubhub-state-approved', '待终审': 'pubhub-state-filled',
  '缺三件套': 'pubhub-state-filled', '缺视频': 'pubhub-bad', '多个视频': 'pubhub-bad',
};

export const ARTICLE_STEPS = [
  ['opening', '打开编辑页'], ['title', '标题'], ['author', '作者'], ['body', '正文与图片转存'],
  ['summary', '摘要'], ['cover', '封面'], ['original', '原创'], ['reward', '赞赏'],
];
export const ZHIHU_ARTICLE_STEPS = [['opening', '打开写文章页'], ['title', '标题'], ['body', '正文粘贴'], ['images', '图片上传'], ['verify', '正文核对'], ['cover', '封面'], ['topics', '话题']];
export const ARTICLE_PLATFORM_STATES: Record<string, string> = { fillable: '可填写', transferable: '可转发', filled: '已填好·待你发布', published: '已发布', failed: '失败', unknown: '结果待核实' };

