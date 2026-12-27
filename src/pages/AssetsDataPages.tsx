import { useToast } from '../components/Toast';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor, publishActionFor, oneClickPlan, runSequential, summarizePublishedResults } from '../publish-utils.mjs';
import { BUSINESSES, PLATFORM_NAMES, PLATFORM_SHORT, PLATFORM_COLORS, STATE_NAMES, TRIGGER_NAMES, COLLECT_STATUS_NAMES, TITLE_TYPE_NAMES, HOOK_NAMES, VERDICT_NAMES, ARTICLE_STEPS, ZHIHU_ARTICLE_STEPS, ARTICLE_PLATFORM_STATES, PACKAGE_STATUS_CLASSES } from '../lib/constants';
import { formatNumber, xWeightedLength, formatDate, formatBeijingDate, formatDuration, videoRatio, resolutionLabel, businessName, beijingTodayCursor, calendarDateKey, packageCopyStats } from '../lib/format';
import { queryString, useApi, apiMutation } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, StatusTag, MetricValue, Kpi, Loading } from '../components/Common';
function Archive({ apiBase, basePath, business, demo }: any) {
  const [search, setSearch] = useState('');
  const [platform, setPlatform] = useState('');
  const [ratio, setRatio] = useState('');
  const [publishState, setPublishState] = useState('');
  const [days, setDays] = useState('90');
  const path = `/assets?${queryString({ business, demo, q: search, platform })}`;
  const { data, error } = useApi(apiBase, path, [business, demo, search, platform]);
  if (!data) return <Loading error={error} />;
  const filtered = data.filter((item: any) => {
    const vertical = item.width && item.height ? item.height > item.width : null;
    if (ratio === 'vertical' && !vertical) return false;
    if (ratio === 'horizontal' && vertical !== false) return false;
    if (publishState === 'published' && !item.platforms) return false;
    if (publishState === 'unpublished' && item.platforms) return false;
    if (Number(days) > 0 && Date.now() - new Date(item.created_at).getTime() > Number(days) * 86_400_000) return false;
    return true;
  });
  return <>
    <div className="pubhub-toolbar">
      <input className="pubhub-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="搜索标题、内容ID、标签、哈希" />
      <select value={platform} onChange={(event) => setPlatform(event.target.value)}><option value="">全部平台</option>{Object.entries(PLATFORM_NAMES).filter(([id]) => id !== 'unknown').map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select>
      <select value={ratio} onChange={(event) => setRatio(event.target.value)}><option value="">全部比例</option><option value="vertical">竖版</option><option value="horizontal">横版</option></select>
      <select value={publishState} onChange={(event) => setPublishState(event.target.value)}><option value="">全部发布状态</option><option value="published">已发布</option><option value="unpublished">未发布</option></select>
      <select value={days} onChange={(event) => setDays(event.target.value)}><option value="90">近 90 天</option><option value="30">近 30 天</option><option value="0">全部时间</option></select>
      <span className="pubhub-spacer" /><span className="pubhub-muted">本地入库请运行 npm run scan</span>
    </div>
    <div className="pubhub-card pubhub-table-card"><div className="pubhub-table-scroll"><table><thead><tr><th>视频</th><th>内容ID</th><th>业务线</th><th>规格</th><th>faststart</th><th>已发平台</th><th className="number">累计浏览</th><th>标签</th><th>入库</th></tr></thead><tbody>
      {filtered.map((item: any) => <tr className="pubhub-clickable" key={item.id} onClick={() => { window.location.hash = routeHash('asset', basePath, { id: item.id }); }}>
        <td><div className="pubhub-video-cell"><span className={`pubhub-thumb ${item.height > item.width ? 'vertical' : ''}`}>▶</span><strong className="pubhub-title-clip" title={item.title || item.path.split('/').pop()}>{item.title || item.path.split('/').pop()}</strong></div></td>
        <td className="pubhub-muted">{item.project_id || '–'}</td><td><BusinessTag id={item.business_id} /></td>
        <td className="pubhub-muted">{videoRatio(item.width, item.height)} · {formatDuration(item.duration)} · {resolutionLabel(item.width, item.height)}</td>
        <td>{item.faststart == null ? <span className="pubhub-tag pubhub-neutral">未知</span> : item.faststart ? <span className="pubhub-tag pubhub-ok">✓</span> : <span className="pubhub-tag pubhub-bad">✗ 需转码</span>}</td>
        <td>{item.platforms ? item.platforms.split(',').map((id: string) => <Platform key={id} id={id} />) : <span className="pubhub-muted">未发布</span>}</td>
        <td className="number"><MetricValue value={item.total_views} /></td><td>{item.tags || '–'}</td><td className="pubhub-muted">{formatDate(item.created_at, false)}</td>
      </tr>)}
    </tbody></table></div></div>
    <p className="pubhub-muted">视频文件不复制，只记录路径与 sha256；同一哈希不能登记到两个业务线。</p>
  </>;
}

function AssetDetail({ apiBase, basePath, demo, id }: any) {
  const { data, error } = useApi(apiBase, id ? `/assets/${id}?${queryString({ demo })}` : null, [id, demo]);
  if (!data) return <Loading error={error || (!id ? '缺少档案 ID' : '')} />;
  const { asset, versions, projects, posts, logs } = data;
  return <>
    <div className="pubhub-breadcrumb"><a href={routeHash('archive', basePath)}>视频档案</a><span>›</span><strong>{asset.title}</strong><BusinessTag id={asset.business_id} /></div>
    <div className="pubhub-grid pubhub-detail-grid">
      <div className="pubhub-stack">
        <div className="pubhub-card"><div className="pubhub-preview">▶</div><dl className="pubhub-kv">
          <dt>内容ID</dt><dd>{projects[0]?.id || '–'}</dd><dt>文件</dt><dd className="pubhub-wrap">{asset.path}</dd><dt>sha256</dt><dd className="pubhub-wrap">{asset.sha256}</dd>
          <dt>规格</dt><dd>{asset.width || '–'}×{asset.height || '–'} · {asset.fps || '–'}fps · {asset.duration ? `${Math.round(asset.duration)}s` : '–'}</dd>
          <dt>编码</dt><dd>{asset.vcodec || '–'} / {asset.acodec || '–'} · {asset.size ? formatNumber(asset.size) + ' bytes' : '–'}</dd>
          <dt>faststart</dt><dd>{asset.faststart == null ? '–' : asset.faststart ? '✓' : '✗'}</dd><dt>来源/授权</dt><dd>{asset.source_note || '–'} / {asset.license_note || '–'}</dd><dt>标签</dt><dd>{asset.tags || '–'}</dd>
        </dl></div>
        <div className="pubhub-card"><div className="pubhub-card-title">版本与封面</div>{versions.length ? versions.map((version: any) => <div className="pubhub-list-row" key={version.id}><span className="pubhub-thumb">▶</span><span><strong>{version.version}</strong><small>{version.variant || '未标注版本类型'}</small></span></div>) : <div className="pubhub-empty">暂无版本记录</div>}</div>
      </div>
      <div className="pubhub-stack">
        <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">各平台发布记录</div><div className="pubhub-table-scroll"><table><thead><tr><th>平台</th><th>账号</th><th>标题快照</th><th>发布时间</th><th>状态</th><th>链接</th></tr></thead><tbody>{posts.map((post: any) => <tr key={post.id}><td><Platform id={post.platform} name /></td><td>{post.handle || '–'}</td><td>{post.title_snapshot || '–'}</td><td>{formatDate(post.published_at)}</td><td><StatusTag state={post.state} /></td><td>{post.permalink ? <a href={post.permalink} target="_blank" rel="noreferrer">打开</a> : '–'}</td></tr>)}</tbody></table></div></div>
        <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">内容数据</div><div className="pubhub-table-scroll"><table><thead><tr><th>平台</th><th className="number">浏览</th><th className="number">点赞</th><th className="number">评论</th><th className="number">转发</th><th className="number">收藏</th><th className="number">互动率</th></tr></thead><tbody>{posts.map((post: any) => <tr key={post.id}><td><Platform id={post.platform} name /></td>{['views', 'likes', 'comments', 'shares', 'saves'].map((key) => <td className="number" key={key}><MetricValue value={post[key]} /></td>)}<td className="number">{post.interaction_rate == null ? '–' : `${(post.interaction_rate * 100).toFixed(1)}%`}</td></tr>)}</tbody></table></div></div>
        <div className="pubhub-card"><div className="pubhub-card-title">过程日志</div>{logs.length ? logs.map((log: any) => <div className="pubhub-timeline" key={log.id}><time>{formatDate(log.created_at)}</time><span>{log.detail || log.action}</span></div>) : <div className="pubhub-empty">暂无过程日志</div>}</div>
      </div>
    </div>
  </>;
}

function Metrics({ apiBase, basePath, business, demo, onCollect }: any) {
  const [platform, setPlatform] = useState('');
  const [account, setAccount] = useState('');
  const [days, setDays] = useState('30');
  const [sort, setSort] = useState<'views' | 'rate'>('views');
  const [groupMode, setGroupMode] = useState<'time' | 'duration' | 'platform' | 'account' | 'title_type' | 'hook' | 'topic'>('time');
  const [ageDays, setAgeDays] = useState('');
  const [includeImpressions, setIncludeImpressions] = useState(false);
  const [page, setPage] = useState(1);
  const path = `/metrics?${queryString({ business, platform, account, days, age_days: ageDays, include_impressions: includeImpressions, demo })}`;
  const { data, error } = useApi(apiBase, path, [business, platform, account, days, ageDays, includeImpressions, demo]);
  const accountsApi = useApi(apiBase, `/accounts?${queryString({ business, demo })}`, [business, demo]);
  useEffect(() => setPage(1), [business, platform, account, days, ageDays, sort, includeImpressions, demo]);
  if (!data) return <Loading error={error} />;
  const rows = [...data.rows].sort((a: any, b: any) => sort === 'views' ? (b.views ?? -1) - (a.views ?? -1) : (b.interaction_rate ?? -1) - (a.interaction_rate ?? -1));
  const metricKeys = ['views', 'likes', 'comments', 'shares', 'saves'];
  const totalFor = (key: string, prefix = '') => {
    const values = rows.map((row: any) => row[`${prefix}${key}`]).filter((value: any) => value != null);
    return values.length ? values.reduce((sum: number, value: number) => sum + value, 0) : null;
  };
  const totals: any = Object.fromEntries(metricKeys.map((key) => [key, totalFor(key)]));
  const previous: any = Object.fromEntries(metricKeys.map((key) => [key, totalFor(key, 'previous_')]));
  const totalRate = totals.views ? metricKeys.slice(1).reduce((sum, key) => sum + (totals[key] ?? 0), 0) / totals.views : null;
  const previousRate = previous.views ? metricKeys.slice(1).reduce((sum, key) => sum + (previous[key] ?? 0), 0) / previous.views : null;
  const change = (current: number | null, before: number | null, rate = false) => {
    if (current == null || before == null || (!rate && before === 0)) return '–';
    if (rate) return `${current - before >= 0 ? '▲' : '▼'} ${Math.abs((current - before) * 100).toFixed(1)}pt`;
    return `${current - before >= 0 ? '▲' : '▼'} ${Math.abs((current - before) / before * 100).toFixed(1)}%`;
  };
  const pageCount = Math.max(1, Math.ceil(rows.length / 20));
  const pageRows = rows.slice((page - 1) * 20, page * 20);
  const exportUrl = `${apiBase}/metrics/export.csv?${queryString({ business, platform, account, days, age_days: ageDays, demo, key: new URLSearchParams(window.location.search).get('key') })}`;
  return <>
    <div className="pubhub-toolbar">
      <select value={days} onChange={(event) => setDays(event.target.value)}><option value="7">近 7 天发布</option><option value="30">近 30 天发布</option><option value="90">近 90 天发布</option><option value="0">全部时间</option></select>
      <select value={platform} onChange={(event) => setPlatform(event.target.value)}><option value="">全部平台</option>{Object.entries(PLATFORM_NAMES).filter(([id]) => id !== 'unknown').map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select>
      <select value={account} onChange={(event) => setAccount(event.target.value)}><option value="">全部账号</option>{(accountsApi.data || []).map((item: any) => <option value={item.id} key={item.id}>{item.handle}</option>)}</select>
      <select value={sort} onChange={(event) => setSort(event.target.value as any)}><option value="views">按浏览排序</option><option value="rate">按互动率排序</option></select>
      <select value={ageDays} onChange={(event) => setAgeDays(event.target.value)}><option value="">每条最新采集点</option><option value="1">同龄第 1 天</option><option value="3">同龄第 3 天</option><option value="7">同龄第 7 天</option><option value="30">同龄第 30 天</option></select>
      <label className="pubhub-check"><input type="checkbox" checked={includeImpressions} onChange={(event) => setIncludeImpressions(event.target.checked)} />分组纳入曝光口径</label>
      {data.age_distribution && <span className="pubhub-muted">实际 {data.age_distribution.min}–{data.age_distribution.max} 天</span>}
      <span className="pubhub-spacer" /><a className="pubhub-button" href={exportUrl}>导出 CSV</a><button className="primary" onClick={onCollect}>采集…</button>
    </div>
    <div className="pubhub-kpis pubhub-kpis-6">{[['浏览', 'views'], ['点赞', 'likes'], ['评论', 'comments'], ['转发', 'shares'], ['收藏', 'saves']].map(([label, key]) => <Kpi key={key} label={label} value={formatNumber(totals[key])} detail={`${change(totals[key], previous[key])} 较上一采集周期`} />)}<Kpi label="互动率" value={totalRate == null ? '–' : `${(totalRate * 100).toFixed(1)}%`} detail={`${change(totalRate, previousRate, true)} 较上一采集周期`} /></div>
    <div className="pubhub-grid pubhub-metrics-main pubhub-section">
      <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">视频 × 平台 <small>第 {page} / {pageCount} 页 · 每页 20 条</small></div><div className="pubhub-table-scroll"><table><thead><tr><th>视频</th><th>业务线</th><th>平台</th><th>账号</th><th className="number">浏览</th><th className="number">点赞</th><th className="number">评论</th><th className="number">转发</th><th className="number">收藏</th><th className="number">互动率</th><th>采集于</th></tr></thead><tbody>{pageRows.map((row: any) => <tr className="pubhub-clickable" key={row.post_id} onClick={() => { window.location.hash = routeHash('video', basePath, { project: row.project_id }); }}><td><strong>{row.title}</strong></td><td><BusinessTag id={row.business_id} /></td><td><Platform id={row.platform} name />{row.metric_kind === 'impressions' && <small className="pubhub-block">曝光口径</small>}</td><td>{row.handle || '–'}</td>{metricKeys.map((key) => <td className="number" key={key}><MetricValue value={row[key]} /></td>)}<td className="number">{row.interaction_rate == null ? '–' : `${(row.interaction_rate * 100).toFixed(1)}%`}</td><td className="pubhub-muted">{formatDate(row.collected_at)}</td></tr>)}</tbody></table></div><div className="pubhub-pagination"><button disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>上一页</button><span>共 {rows.length} 条</span><button disabled={page >= pageCount} onClick={() => setPage((value) => value + 1)}>下一页</button></div></div>
      <div className="pubhub-stack"><div className="pubhub-card"><div className="pubhub-card-title">平台浏览占比</div>{data.platformShare.length ? data.platformShare.map((item: any) => <div className="pubhub-share-row" key={item.id}><Platform id={item.id} /><span>{PLATFORM_NAMES[item.id] || item.id}{item.metric_kind === 'impressions' && <small className="pubhub-block">曝光</small>}</span><div className="pubhub-bar"><b style={{ width: `${(item.share || 0) * 100}%`, background: PLATFORM_COLORS[item.id] || '#777' }} /></div><strong>{formatNumber(item.views)} · {item.share == null ? '–' : `${(item.share * 100).toFixed(1)}%`}</strong></div>) : <div className="pubhub-empty">暂无浏览数据</div>}</div>
      <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">分组对比 <select value={groupMode} onChange={(event) => setGroupMode(event.target.value as any)}><option value="time">按发布时段</option><option value="duration">按视频时长</option><option value="title_type">按标题类型</option><option value="hook">按开头钩子</option><option value="platform">按平台</option><option value="account">按账号</option><option value="topic">按选题</option></select></div>{!includeImpressions && <p className="pubhub-muted pubhub-pad">默认排除 LinkedIn、Pinterest 的曝光口径。</p>}<table><thead><tr><th>分组</th><th className="number">视频数</th><th className="number">平均浏览</th><th className="number">中位浏览</th><th className="number">平均互动率</th></tr></thead><tbody>{data.groupings[groupMode].map((row: any) => <tr key={row.key}><td>{groupMode === 'platform' ? PLATFORM_NAMES[row.key] || row.key : groupMode === 'title_type' ? TITLE_TYPE_NAMES[row.key] || row.key : groupMode === 'hook' ? HOOK_NAMES[row.key] || row.key : row.key}{row.sample_small && <small className="pubhub-sample-small">样本少</small>}</td><td className="number">{row.video_count}</td><td className="number"><MetricValue value={row.average_views == null ? null : Math.round(row.average_views)} /></td><td className="number"><MetricValue value={row.median_views == null ? null : Math.round(row.median_views)} /></td><td className="number">{row.average_interaction_rate == null ? '–' : `${(row.average_interaction_rate * 100).toFixed(1)}%`}</td></tr>)}</tbody></table>{groupMode === 'topic' && <p className="pubhub-muted pubhub-pad">一条视频有多个选题时会计入多个分组。</p>}</div></div>
    </div>
    <div className="pubhub-grid pubhub-grid-2 pubhub-section"><Ranking title="Top 10" rows={data.rankings.top} /><Ranking title="Bottom 10" rows={data.rankings.bottom} /></div>
  </>;
}

function Ranking({ title, rows }: any) {
  return <div className="pubhub-card"><div className="pubhub-card-title">{title} <small>按互动率 · 浏览 ≥ 1000</small></div>{rows.length ? rows.map((row: any, index: number) => <div className="pubhub-rank" key={row.post_id}><b>{index + 1}</b><span>{row.title} · {PLATFORM_NAMES[row.platform]}</span><strong>{(row.interaction_rate * 100).toFixed(1)}%</strong></div>) : <div className="pubhub-empty">暂无符合门槛的数据</div>}</div>;
}

function VideoMetrics({ apiBase, basePath, demo, project }: any) {
  const [metric, setMetric] = useState<'views' | 'likes' | 'comments' | 'shares' | 'saves'>('views');
  const { data, error } = useApi(apiBase, project ? `/metrics?${queryString({ project, demo })}` : null, [project, demo]);
  const tagsApi = useApi(apiBase, project ? `/projects/${encodeURIComponent(project)}/tags` : null, [project]);
  const reviewApi = useApi(apiBase, project ? `/projects/${encodeURIComponent(project)}/review` : null, [project]);
  if (!data) return <Loading error={error || (!project ? '缺少内容 ID' : '')} />;
  const title = data.rows[0]?.title || project;
  const totals = Object.fromEntries(['views', 'likes', 'comments', 'shares', 'saves'].map((key) => {
    const values = data.rows.map((row: any) => row[key]).filter((value: any) => value != null);
    return [key, values.length ? values.reduce((sum: number, value: number) => sum + value, 0) : null];
  }));
  return <>
    <div className="pubhub-breadcrumb"><a href={routeHash('metrics', basePath)}>内容数据</a><span>›</span><strong>{title}</strong>{data.rows[0] && <BusinessTag id={data.rows[0].business_id} />}</div>
    <div className="pubhub-kpis pubhub-kpis-5">{Object.entries(totals).map(([key, value]) => <Kpi key={key} label={({ views: '浏览', likes: '点赞', comments: '评论', shares: '转发', saves: '收藏' } as any)[key]} value={formatNumber(value as number)} />)}</div>
    <div className="pubhub-grid pubhub-video-analysis pubhub-section"><div className="pubhub-card"><div className="pubhub-card-title">指标曲线 <div className="pubhub-segment pubhub-metric-tabs">{([['views', '浏览'], ['likes', '点赞'], ['comments', '评论'], ['shares', '转发'], ['saves', '收藏']] as const).map(([key, label]) => <button className={metric === key ? 'on' : ''} onClick={() => setMetric(key)} key={key}>{label}</button>)}</div></div><MetricChart history={data.history} metric={metric} publishedAt={data.rows[0]?.published_at} /></div><AgeComparison comparison={data.comparison} /></div>
    <div className="pubhub-grid pubhub-grid-2 pubhub-section">
      {tagsApi.data ? <TagsCard apiBase={apiBase} data={tagsApi.data} reload={tagsApi.reload} /> : <Loading error={tagsApi.error} />}
      {reviewApi.data ? <ReviewCard apiBase={apiBase} data={reviewApi.data} comparison={data.comparison} reload={reviewApi.reload} /> : <Loading error={reviewApi.error} />}
    </div>
    <div className="pubhub-card pubhub-table-card pubhub-section"><div className="pubhub-card-title pubhub-pad">各平台明细与采集历史</div><div className="pubhub-table-scroll"><table><thead><tr><th>平台</th><th>采集时间</th><th>触发</th><th className="number">浏览</th><th className="number">点赞</th><th className="number">评论</th><th className="number">转发</th><th className="number">收藏</th></tr></thead><tbody>{data.history.map((row: any) => <tr key={row.id}><td><Platform id={row.platform} name />{row.metric_kind === 'impressions' && <small className="pubhub-block">曝光口径</small>}</td><td>{formatDate(row.ts)}</td><td><span className="pubhub-tag pubhub-neutral">{TRIGGER_NAMES[row.trigger] || row.trigger}</span></td>{['views', 'likes', 'comments', 'shares', 'saves'].map((key) => <td className="number" key={key}><MetricValue value={row[key]} /></td>)}</tr>)}</tbody></table></div></div>
  </>;
}

function TagsCard({ apiBase, data, reload }: any) {
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState('');
  const [form, setForm] = useState({ topics: data.topics.join('，'), title_type: data.title_type || '', hook: data.hook || '' });
  useEffect(() => setForm({ topics: data.topics.join('，'), title_type: data.title_type || '', hook: data.hook || '' }), [data.updated_at, data.project_id]);
  async function save() {
    try {
      await apiMutation(apiBase, `/projects/${encodeURIComponent(data.project_id)}/tags`, 'PUT', {
        topics: form.topics.split(/[，,\n]/).map((item) => item.trim()).filter(Boolean), title_type: form.title_type || null, hook: form.hook || null,
      });
      setNotice('内容标签已保存。'); setEditing(false); reload();
    } catch (error: any) { setNotice(error.message); }
  }
  return <div className="pubhub-card"><div className="pubhub-card-title">内容标签 <small>P3</small><button onClick={() => setEditing(!editing)}>{editing ? '取消' : '编辑'}</button></div>
    {editing ? <><label className="pubhub-field"><span>选题 <small>最多 8 个，每个最多 20 字</small></span><input value={form.topics} onChange={(event) => setForm({ ...form, topics: event.target.value })} placeholder="用逗号分隔" /></label><label className="pubhub-field"><span>标题类型</span><select value={form.title_type} onChange={(event) => setForm({ ...form, title_type: event.target.value })}><option value="">未标注</option>{Object.entries(TITLE_TYPE_NAMES).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label><label className="pubhub-field"><span>开头钩子</span><select value={form.hook} onChange={(event) => setForm({ ...form, hook: event.target.value })}><option value="">未标注</option>{Object.entries(HOOK_NAMES).map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select></label><button className="primary" onClick={save}>保存标签</button></> : <dl className="pubhub-kv"><dt>选题</dt><dd>{data.topics.length ? data.topics.map((topic: string) => <span className="pubhub-tag pubhub-neutral" key={topic}>{topic}</span>) : '未标注'}</dd><dt>标题类型</dt><dd>{TITLE_TYPE_NAMES[data.title_type] || '未标注'}</dd><dt>开头钩子</dt><dd>{HOOK_NAMES[data.hook] || '未标注'}</dd><dt>时长</dt><dd>{data.duration_bucket}</dd><dt>发布时段</dt><dd>{data.time_slot}</dd></dl>}
    <p className="pubhub-muted pubhub-small">标题类型和钩子由人选择，不做 AI 自动打标。</p>{notice && <p className="pubhub-notice">{notice}</p>}</div>;
}

function ReviewCard({ apiBase, data, comparison, reload }: any) {
  const review = data.review || {};
  const [notice, setNotice] = useState('');
  const [form, setForm] = useState({ verdict: review.verdict || 'insufficient', went_well: review.went_well || '', change_next: review.change_next || '', next_action: review.next_action || '' });
  useEffect(() => setForm({ verdict: review.verdict || 'insufficient', went_well: review.went_well || '', change_next: review.change_next || '', next_action: review.next_action || '' }), [review.updated_at, data.project_id]);
  const reference = !comparison?.peer ? '首条或暂无可比采集点' : `同龄浏览 ${comparison.current.views == null || comparison.peer.views == null || !comparison.peer.views ? '–' : `${((comparison.current.views - comparison.peer.views) / comparison.peer.views * 100).toFixed(1)}%`}`;
  async function save(appendNote = false) {
    try {
      await apiMutation(apiBase, `/projects/${encodeURIComponent(data.project_id)}/review`, 'PUT', { ...form, append_note: appendNote, business_id: data.business_id });
      setNotice(appendNote ? '复盘已保存，下一条行动已加入本业务线下期备注。' : '复盘已保存。'); reload();
    } catch (error: any) { setNotice(error.message); }
  }
  return <div className="pubhub-card"><div className="pubhub-card-title">复盘 <small>{review.updated_at ? `写于 ${formatDate(review.updated_at)} · 发布第 ${review.age_days} 天` : '待写'}</small></div><label className="pubhub-field"><span>结论 <small>系统参考：{reference}</small></span><select value={form.verdict} onChange={(event) => setForm({ ...form, verdict: event.target.value })}>{Object.entries(VERDICT_NAMES).map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label><label className="pubhub-field"><span>做对了什么 <small>{form.went_well.length} / 1000</small></span><textarea value={form.went_well} onChange={(event) => setForm({ ...form, went_well: event.target.value })} /></label><label className="pubhub-field"><span>下次改什么 <small>{form.change_next.length} / 1000</small></span><textarea value={form.change_next} onChange={(event) => setForm({ ...form, change_next: event.target.value })} /></label><label className="pubhub-field"><span>下一条行动 <small>{form.next_action.length} / 1000</small></span><input value={form.next_action} onChange={(event) => setForm({ ...form, next_action: event.target.value })} /></label><div className="pubhub-action-row"><button onClick={() => save(false)}>保存复盘</button><button className="primary" disabled={!form.next_action.trim()} onClick={() => save(true)}>加入下期备注</button></div>{notice && <p className="pubhub-notice">{notice}</p>}</div>;
}

function AgeComparison({ comparison }: any) {
  if (!comparison?.peer || !comparison.peer_project) return <div className="pubhub-card"><div className="pubhub-card-title">同龄对比</div><div className="pubhub-empty">暂无同业务线上一期视频的可比采集点</div></div>;
  const viewDiff = comparison.peer.views ? (comparison.current.views - comparison.peer.views) / comparison.peer.views : null;
  const rateDiff = comparison.current.interaction_rate != null && comparison.peer.interaction_rate != null ? comparison.current.interaction_rate - comparison.peer.interaction_rate : null;
  return <div className="pubhub-card"><div className="pubhub-card-title">同龄对比 <small>与上一条 {comparison.peer_project.title}</small></div><table><thead><tr><th>指标</th><th className="number">本条（第 {comparison.current.age_days} 天）</th><th className="number">上一条（第 {comparison.peer.age_days} 天）</th><th className="number">差异</th></tr></thead><tbody><tr><td>浏览</td><td className="number"><MetricValue value={comparison.current.views} /></td><td className="number"><MetricValue value={comparison.peer.views} /></td><td className="number">{viewDiff == null ? '–' : `${viewDiff >= 0 ? '+' : ''}${(viewDiff * 100).toFixed(1)}%`}</td></tr><tr><td>互动率</td><td className="number">{comparison.current.interaction_rate == null ? '–' : `${(comparison.current.interaction_rate * 100).toFixed(1)}%`}</td><td className="number">{comparison.peer.interaction_rate == null ? '–' : `${(comparison.peer.interaction_rate * 100).toFixed(1)}%`}</td><td className="number">{rateDiff == null ? '–' : `${rateDiff >= 0 ? '+' : ''}${(rateDiff * 100).toFixed(1)}pt`}</td></tr></tbody></table>{comparison.peer.age_days !== comparison.target_day && <p className="pubhub-muted pubhub-small">上一条没有第 {comparison.target_day} 天的采集点，使用最接近的第 {comparison.peer.age_days} 天，并保留实际天数标注。</p>}</div>;
}

function MetricChart({ history, metric, publishedAt }: any) {
  if (!history.length) return <div className="pubhub-empty">暂无采集点</div>;
  const times = ([...new Set(history.map((row: any) => new Date(row.ts).getTime()))] as number[]).sort((left, right) => left - right);
  const max = Math.max(1, ...history.map((row: any) => row[metric] ?? 0));
  const grouped = history.reduce((map: Map<string, any[]>, row: any) => { map.set(row.platform, [...(map.get(row.platform) || []), row]); return map; }, new Map());
  const x = (time: number) => times.length === 1 ? 70 : 70 + ((time - times[0]) / (times[times.length - 1] - times[0])) * 790;
  const y = (value: number) => 215 - (value / max) * 165;
  const day = (time: number) => Math.max(0, Math.round((time - new Date(publishedAt || times[0]).getTime()) / 86_400_000));
  const yTicks = [0, .25, .5, .75, 1];
  return <div><svg className="pubhub-chart" viewBox="0 0 900 260" role="img" aria-label="指标曲线">{yTicks.map((tick) => <g key={tick}><line x1="70" y1={y(max * tick)} x2="860" y2={y(max * tick)} /><text x="62" y={y(max * tick) + 4} textAnchor="end">{formatNumber(Math.round(max * tick))}</text></g>)}{times.map((time) => <g key={time}><line x1={x(time)} y1="215" x2={x(time)} y2="220" /><text x={x(time)} y="240" textAnchor="middle">第 {day(time)} 天</text></g>)}<line x1="70" y1="50" x2="70" y2="215" />{[...grouped.entries()].map(([platform, platformRows]: any) => { const ordered = [...platformRows].filter((row: any) => row[metric] != null).sort((a: any, b: any) => a.ts.localeCompare(b.ts)); const points = ordered.map((row: any) => `${x(new Date(row.ts).getTime())},${y(row[metric])}`).join(' '); return <g key={platform}>{points && <polyline points={points} style={{ stroke: PLATFORM_COLORS[platform] || '#777' }} />}{ordered.map((row: any) => <circle key={row.id} cx={x(new Date(row.ts).getTime())} cy={y(row[metric])} r="4" style={{ stroke: PLATFORM_COLORS[platform] || '#777' }} />)}</g>; })}</svg><div className="pubhub-legend">{[...grouped.keys()].map((platform: any) => <span key={platform}><i style={{ background: PLATFORM_COLORS[platform] }} />{PLATFORM_NAMES[platform] || platform}</span>)}<span>圆点为实际采集点，线段只连接已有点</span></div></div>;
}

export function Runs({ apiBase, business, demo }: any) {
  const toast = useToast();
  const [scopeType, setScopeType] = useState(business === 'all' ? 'all' : 'business');
  const [scopeValue, setScopeValue] = useState(business === 'all' ? '' : business);
  const [notice, setNotice] = useState('');
  const { data, error, reload, key } = useApi(apiBase, `/collect-runs?${queryString({ demo })}`, [demo]);
  const optionsApi = useApi(apiBase, `/collect-options?${queryString({ type: scopeType, demo })}`, [scopeType, demo]);
  const previewApi = useApi(apiBase, scopeType === 'all' || scopeValue ? `/collect-preview?${queryString({ type: scopeType, value: scopeValue, demo })}` : null, [scopeType, scopeValue, demo]);
  useEffect(() => { if (business !== 'all') { setScopeType('business'); setScopeValue(business); } }, [business]);
  useEffect(() => {
    if (scopeType === 'all') setScopeValue('');
    else if (scopeType === 'business' && business !== 'all') setScopeValue(business);
    else setScopeValue('');
  }, [scopeType]);
  async function collect(force = false) {
    setNotice('正在创建采集任务…');
    const response = await fetch(`${apiBase}/collect`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ scope: { type: scopeType, value: scopeValue }, demo, force }) });
    const result = await response.json();
    const message = result.message || (result.status === 'completed' ? '只读采集任务已完成。' : result.error || '任务已创建');
    setNotice(message); toast(message, response.ok ? 'success' : 'error');
    reload();
  }
  useEffect(() => { if (!data?.some((run: any) => ['pending', 'running'].includes(run.status))) return; const timer = window.setInterval(reload, 1000); return () => window.clearInterval(timer); }, [data, reload]);
  if (!data) return <Loading error={error} />;
  const inProgress = data.find((run: any) => ['pending', 'running'].includes(run.status));
  const scopeNames: Record<string, string> = { post: '单条视频', account: '账号', platform: '平台', business: '业务线', all: '全部' };
  return <div className="pubhub-grid pubhub-runs-grid">
    <div className="pubhub-card"><div className="pubhub-card-title">发起采集</div><div className="pubhub-field"><span>范围</span><div className="pubhub-segment pubhub-scope-segment">{Object.entries(scopeNames).map(([id, label]) => <button key={id} className={scopeType === id ? 'on' : ''} onClick={() => setScopeType(id)}>{label}</button>)}</div></div>{scopeType !== 'all' && <label className="pubhub-field"><span>{scopeNames[scopeType]}</span><select value={scopeValue} onChange={(event) => setScopeValue(event.target.value)}><option value="">请选择</option>{(optionsApi.data || []).map((option: any) => <option value={option.value} key={option.value}>{option.label}{option.platform ? ` · ${PLATFORM_NAMES[option.platform] || option.platform}` : ''}</option>)}</select></label>}<div className="pubhub-field"><span>包含</span><label className="pubhub-check"><input type="checkbox" defaultChecked />视频数据（近 90 天发布）</label><label className="pubhub-check"><input type="checkbox" defaultChecked />账号粉丝</label></div><div className="pubhub-field"><span>将要采集</span><div className="pubhub-preview-list">{previewApi.data?.length ? previewApi.data.map((target: any) => <div className="pubhub-preview-row" key={target.account_id}><Platform id={target.platform} /><span>{target.handle}</span><small>{target.post_count} 条</small><span className={`pubhub-tag ${target.will_skip ? 'pubhub-bad' : 'pubhub-ok'}`}>{target.will_skip ? `${target.skip_reason} · 将跳过` : '可采集'}</span></div>) : <div className="pubhub-muted">{scopeType !== 'all' && !scopeValue ? '请先选择范围' : '当前范围没有可采集账号'}</div>}</div></div><div className="pubhub-note">外贸 Instagram、Facebook、YouTube 使用只读 API 采集。同平台串行、请求间隔 3–8 秒，单次最多 50 条，429/5xx 不自动重试。</div><button className="primary pubhub-full" disabled={scopeType !== 'all' && !scopeValue} onClick={() => collect(false)}>开始采集</button>{notice && <p className="pubhub-notice">{notice}</p>}</div>
    <div className="pubhub-stack"><div className="pubhub-card"><div className="pubhub-card-title">进行中 {inProgress && <small>{inProgress.scope_label} · {formatDate(inProgress.started_at)}</small>}</div>{inProgress ? inProgress.results.map((item: any, index: number) => <div className="pubhub-progress-row" key={index}><Platform id={item.platform || 'unknown'} name /><div className="pubhub-bar"><b style={{ width: item.status === 'completed' ? '100%' : '45%', background: item.status === 'skipped' ? 'var(--pubhub-bad)' : 'var(--pubhub-trade)' }} /></div><span>{item.message || item.status}</span></div>) : <div className="pubhub-empty">当前没有进行中的采集任务</div>}</div>
    <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">采集记录</div><div className="pubhub-table-scroll"><table><thead><tr><th>开始</th><th>触发</th><th>范围</th><th>状态</th><th>每项结果</th></tr></thead><tbody>{data.map((run: any) => <tr key={run.id}><td>{formatDate(run.started_at)}</td><td><span className="pubhub-tag pubhub-neutral">{TRIGGER_NAMES[run.trigger] || run.trigger}</span></td><td>{run.scope_label}</td><td><span className={`pubhub-tag ${run.status === 'failed' ? 'pubhub-bad' : run.status === 'completed' ? 'pubhub-ok' : 'pubhub-neutral'}`}>{COLLECT_STATUS_NAMES[run.status] || run.status}</span></td><td><div className="pubhub-result-items">{run.results.length ? run.results.map((item: any, index: number) => <span key={index}>{item.platform ? `${PLATFORM_NAMES[item.platform] || item.platform}：` : ''}{item.message || `成功 ${item.success || 0}，失败 ${item.failed || 0}，跳过 ${item.skipped || 0}`}</span>) : '暂无结果'}</div></td></tr>)}</tbody></table></div></div></div>
  </div>;
}

function FollowerSparkline({ points, color = '#1f7ae0' }: any) {
  const values = points.map((point: any) => point.followers).filter((value: any) => value != null);
  if (!values.length) return <span className="pubhub-muted">–</span>;
  const min = Math.min(...values); const max = Math.max(...values);
  const xy = (point: any, index: number) => `${8 + index * 18},${34 - ((point.followers - min) / Math.max(1, max - min)) * 25}`;
  const segments: any[] = []; let current: any[] = [];
  points.forEach((point: any, index: number) => { if (point.followers == null) { if (current.length) segments.push(current); current = []; } else current.push({ point, index }); });
  if (current.length) segments.push(current);
  return <svg className="pubhub-sparkline" viewBox="0 0 142 42" aria-label="近 8 周粉丝变化">{segments.map((segment, index) => <polyline key={index} points={segment.map(({ point, index: pointIndex }: any) => xy(point, pointIndex)).join(' ')} style={{ stroke: color }} />)}</svg>;
}

function Weekly({ apiBase, business, demo, reportId }: any) {
  const reportsApi = useApi(apiBase, `/weekly-reports?${queryString({ business, demo })}`, [business, demo]);
  const weeksApi = useApi(apiBase, `/weekly-report-weeks?${queryString({ business, demo })}`, [business, demo]);
  const notificationApi = useApi(apiBase, '/settings/weekly-notification');
  const aiApi = useApi(apiBase, '/settings/ai-copy');
  const [selectedId, setSelectedId] = useState(reportId || '');
  const [weekStart, setWeekStart] = useState('');
  const [notice, setNotice] = useState('');
  const [editing, setEditing] = useState(false);
  const [findingsText, setFindingsText] = useState('');
  const [preview, setPreview] = useState<any>(null);
  useEffect(() => { if (reportId) setSelectedId(String(reportId)); else if (!selectedId && reportsApi.data?.[0]) setSelectedId(String(reportsApi.data[0].id)); }, [reportId, reportsApi.data]);
  const report = reportsApi.data?.find((item: any) => String(item.id) === String(selectedId)) || reportsApi.data?.[0];
  useEffect(() => { if (report) { setFindingsText(report.findings.join('\n')); apiMutation(apiBase, `/weekly-reports/${report.id}/read`).catch(() => {}); } }, [report?.id, report?.findings_edited]);
  if (!reportsApi.data) return <Loading error={reportsApi.error} />;
  async function generate() {
    try {
      const generated = await apiMutation(apiBase, '/weekly-reports/generate', 'POST', { week_start: weekStart || undefined, business_id: business, demo });
      setSelectedId(String(generated.id)); setNotice('周报已重新生成。'); reportsApi.reload();
    } catch (error: any) { setNotice(error.message); }
  }
  async function saveFindings(restoreAuto = false) {
    try {
      await apiMutation(apiBase, `/weekly-reports/${report.id}/findings`, 'PUT', { findingsText, restoreAuto });
      setEditing(false); setNotice(restoreAuto ? '已恢复规则自动生成的发现。' : '本周发现已保存。'); reportsApi.reload();
    } catch (error: any) { setNotice(error.message); }
  }
  async function openPreview() {
    try { setPreview(await apiMutation(apiBase, `/weekly-reports/${report.id}/feishu-preview`)); }
    catch (error: any) { setNotice(error.message); }
  }
  async function sendFeishu() {
    try { await apiMutation(apiBase, `/weekly-reports/${report.id}/send-feishu`, 'POST', { confirmed: true }); setPreview(null); setNotice('周报摘要已发送到飞书。'); }
    catch (error: any) { setNotice(`发送失败：${error.message}`); }
  }
  const key = new URLSearchParams(window.location.search).get('key');
  const weekPicker = <select value={weekStart} onChange={(event) => setWeekStart(event.target.value)}><option value="">上一个完整自然周</option>{(weeksApi.data || []).map((week: string) => <option value={week} key={week}>{week}</option>)}</select>;
  if (!report) return <><div className="pubhub-toolbar">{weekPicker}<button className="primary" onClick={generate}>生成周报</button></div><div className="pubhub-card pubhub-empty">当前筛选范围还没有周报。选择有数据的历史周后手动生成。</div>{notice && <p className="pubhub-notice">{notice}</p>}</>;
  const payload = report.payload;
  const exportUrl = (format: string) => `${apiBase}/weekly-reports/${report.id}/export.${format}?${queryString({ key })}`;
  const compareText = (value: number | null, points = false) => value == null ? '–' : points ? `${value >= 0 ? '▲' : '▼'} ${Math.abs(value * 100).toFixed(1)}pt` : `${value >= 0 ? '▲' : '▼'} ${Math.abs(value * 100).toFixed(1)}%`;
  return <>
    <div className="pubhub-toolbar"><select value={report.id} onChange={(event) => setSelectedId(event.target.value)}>{reportsApi.data.map((item: any) => <option key={item.id} value={item.id}>{item.week_start} · {item.business_id === 'all' ? '全部业务线' : businessName(item.business_id)}</option>)}</select><span className="pubhub-muted">数据截至 {formatDate(report.data_cutoff)} · 按采集点计算</span><span className="pubhub-spacer" />{weekPicker}<button onClick={generate}>重新生成</button><a className="pubhub-button" href={exportUrl('md')}>导出 Markdown</a><a className="pubhub-button" href={exportUrl('csv')}>导出 CSV</a><button disabled={!notificationApi.data?.enabled} onClick={openPreview}>发到飞书</button></div>
    {report.findings_edited && <div className="pubhub-note">本周发现已手动编辑，重新生成不会覆盖。可在发现卡片中恢复自动内容。</div>}
    <div className="pubhub-kpis pubhub-kpis-6"><Kpi label="发布" value={`${payload.published.videos} 条 · ${payload.published.platform_posts} 平台次`} detail="按实际发布时间" /><Kpi label="新增浏览" value={formatNumber(payload.metrics.views)} detail={payload.comparison ? `${compareText(payload.comparison.views)} 环比` : '环比 –'} /><Kpi label="新增互动" value={formatNumber(payload.metrics.interactions)} detail={payload.comparison ? `${compareText(payload.comparison.interactions)} 环比` : '环比 –'} /><Kpi label="互动率" value={payload.metrics.interaction_rate == null ? '–' : `${(payload.metrics.interaction_rate * 100).toFixed(1)}%`} detail={payload.comparison ? `${compareText(payload.comparison.interaction_rate_points, true)} 环比` : '环比 –'} /><Kpi label="粉丝净增" value={payload.followers.net == null ? '–' : `${payload.followers.net >= 0 ? '+' : ''}${formatNumber(payload.followers.net)}`} detail={`${payload.followers.missing_accounts} 个账号缺快照`} /><Kpi label="发布失败/待核实" value={payload.needs_attention.filter((item: any) => item.source === 'job').length} detail="见下方" /></div>
    {payload.metrics.missing_posts > 0 && <p className="pubhub-note">新增指标缺数据 {payload.metrics.missing_posts} 条。负差值保留原值，本周有 {payload.metrics.negative_posts} 条出现平台修正。</p>}
    {payload.businesses.length > 0 && <div className="pubhub-grid pubhub-grid-3 pubhub-section">{payload.businesses.map((item: any) => <div className="pubhub-card" key={item.id}><div className="pubhub-card-title"><BusinessTag id={item.id} /><small>{item.published.videos} 条 · {item.published.platform_posts} 平台次</small></div><div className="pubhub-setting-row"><span>新增浏览</span><strong>{formatNumber(item.metrics.views)}</strong></div><div className="pubhub-setting-row"><span>粉丝净增</span><strong>{item.followers.net == null ? '–' : `${item.followers.net >= 0 ? '+' : ''}${formatNumber(item.followers.net)}`}</strong></div></div>)}</div>}
    <div className="pubhub-grid pubhub-weekly-main pubhub-section"><div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">本周发布的视频 <small>按互动率排序 · 发布未满 7 天标实际天数</small></div><div className="pubhub-table-scroll"><table><thead><tr><th>视频</th><th>平台</th><th className="number">浏览</th><th className="number">互动率</th><th>同龄对比</th><th>复盘</th></tr></thead><tbody>{payload.videos.length ? payload.videos.map((video: any) => <tr key={video.project_id}><td>{video.title}{video.age_days < 7 && <small className="pubhub-block">发布 {video.age_days} 天</small>}</td><td>{video.platforms.map((id: string) => <Platform id={id} key={id} />)}</td><td className="number"><MetricValue value={video.views} /></td><td className="number">{video.interaction_rate == null ? '–' : `${(video.interaction_rate * 100).toFixed(1)}%`}</td><td>{video.peer?.label || (video.peer?.views_change == null ? '–' : `${video.peer.views_change >= 0 ? '+' : ''}${(video.peer.views_change * 100).toFixed(1)}%`)}</td><td><span className={`pubhub-tag ${video.review === 'written' ? 'pubhub-ok' : 'pubhub-state-filled'}`}>{video.review === 'written' ? '已写' : '待写'}</span></td></tr>) : <tr><td colSpan={6} className="pubhub-empty">本周没有已发布视频</td></tr>}</tbody></table></div></div><div className="pubhub-card"><div className="pubhub-card-title">账号粉丝变化 <small>近 8 周，缺周断开</small></div>{payload.followers.series.map((account: any) => <div className="pubhub-follower-row" key={account.id}><Platform id={account.platform} /><span>{account.handle}</span><FollowerSparkline points={account.points} color={PLATFORM_COLORS[account.platform]} /><strong>{account.points.at(-1)?.followers == null ? '–' : formatNumber(account.points.at(-1).followers)}</strong></div>)}</div></div>
    <div className="pubhub-grid pubhub-grid-2 pubhub-section"><div className="pubhub-card"><div className="pubhub-card-title">本周发现 <small>规则生成，可编辑</small><button onClick={() => setEditing(!editing)}>{editing ? '取消' : '编辑'}</button></div>{editing ? <><textarea value={findingsText} onChange={(event) => setFindingsText(event.target.value)} /><div className="pubhub-action-row"><button onClick={() => saveFindings(true)}>恢复自动</button><button className="primary" onClick={() => saveFindings(false)}>保存</button></div></> : report.findings.length ? <ul className="pubhub-findings">{report.findings.map((item: string, index: number) => <li key={index}>{item}</li>)}</ul> : <div className="pubhub-empty">暂无规则发现</div>}</div><div className="pubhub-card"><div className="pubhub-card-title">需要处理</div>{payload.needs_attention.length ? payload.needs_attention.map((item: any, index: number) => <div className="pubhub-list-row" key={`${item.source}-${item.id}-${index}`}><span className={`pubhub-tag ${item.source === 'account' ? 'pubhub-warn-text' : 'pubhub-bad'}`}>{item.source === 'account' ? '账号' : item.source === 'collect' ? '采集' : '发布'}</span><span>{item.text}</span></div>) : <div className="pubhub-empty">暂无待处理项</div>}</div></div>
    <div className="pubhub-note">周报在每周采集完成后自动生成并保存，历史周可回看。只包含内容数据，不做自动推送。</div>{notice && <p className="pubhub-notice">{notice}</p>}
    {preview && <div className="pubhub-modal-backdrop" onClick={() => setPreview(null)}><div className="pubhub-modal" onClick={(event) => event.stopPropagation()}><div className="pubhub-card-title">飞书卡片预览 <button className="pubhub-icon-button" onClick={() => setPreview(null)}>×</button></div><h2>{preview.card.header.title.content}</h2>{preview.card.elements.filter((item: any) => item.text).map((item: any, index: number) => <p className="pubhub-wrap" key={index}>{item.text.content}</p>)}<div className="pubhub-note">确认后只发送一次，失败不会自动重试。</div><div className="pubhub-action-row"><button onClick={() => setPreview(null)}>取消</button><button className="primary" onClick={sendFeishu}>确认发送</button></div></div></div>}
  </>;
}


export function AssetsDataPage({ route, ...props }: any) {
 const tab = route.subTab; const detail = tab === 'asset' || tab === 'video';
 return <><div className="pubhub-section-tabs">{[['archive','视频档案'],['metrics','内容数据'],['weekly','周报'],['runs','采集记录']].map(([id,label]) => <a className={(tab === id || (tab === 'asset' && id === 'archive') || (tab === 'video' && id === 'metrics')) ? 'on' : ''} href={routeHash('assets-data', props.basePath, { tab: id })} key={id}>{label}</a>)}</div>{detail ? tab === 'asset' ? <AssetDetail {...props} id={route.id} /> : <VideoMetrics {...props} project={route.project} /> : tab === 'metrics' ? <Metrics {...props} /> : tab === 'weekly' ? <Weekly {...props} reportId={route.report} /> : tab === 'runs' ? <Runs {...props} /> : <Archive {...props} />}</>;
}
