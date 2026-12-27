import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor, publishActionFor, oneClickPlan, runSequential, summarizePublishedResults } from '../publish-utils.mjs';
import { BUSINESSES, PLATFORM_NAMES, PLATFORM_SHORT, PLATFORM_COLORS, STATE_NAMES, TRIGGER_NAMES, COLLECT_STATUS_NAMES, TITLE_TYPE_NAMES, HOOK_NAMES, VERDICT_NAMES, ARTICLE_STEPS, ZHIHU_ARTICLE_STEPS, ARTICLE_PLATFORM_STATES, PACKAGE_STATUS_CLASSES } from '../lib/constants';
import { formatNumber, xWeightedLength, formatDate, formatBeijingDate, formatDuration, videoRatio, resolutionLabel, businessName, beijingTodayCursor, calendarDateKey, packageCopyStats } from '../lib/format';
import { queryString, useApi, apiMutation } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, StatusTag, MetricValue, Kpi, Loading } from '../components/Common';
export function WorkbenchPage({ apiBase, basePath, business, demo }: any) {
  const basePathForOverview = () => basePath;
  const path = `/summary?${queryString({ business, demo })}`;
  const { data, error } = useApi(apiBase, path, [business, demo]);
  if (!data) return <Loading error={error} />;
  return <>
    <div className="pubhub-workbench-entry"><div><h1>工作台</h1><p>管理发布、日程与内容表现</p></div><div><a className="pubhub-button primary" href={routeHash('publish', basePath, { action: 'import' })}>+ 导入成片包</a> <a className="pubhub-button" href={routeHash('publish', basePath, { action: 'new' })}>新建发布</a> <a className="pubhub-button" href={routeHash('publish', basePath, { tab: 'articles' })}>文章发布</a></div></div>
    <div className="pubhub-kpis pubhub-kpis-5">
      <Kpi label="视频总数" value={formatNumber(data.totals.videoCount)} detail="当前筛选范围" />
      <Kpi label="近 7 天发布" value={`${data.totals.posts7d} 条`} detail="按实际发布时间统计" />
      <Kpi label="近 7 天浏览" value={formatNumber(data.totals.views7d)} detail="按最近采集点" />
      <Kpi label="近 7 天互动" value={formatNumber(data.totals.interactions7d)} detail="赞、评、转、藏合计" />
      <Kpi label="全平台粉丝" value={formatNumber(data.totals.followers)} detail="按账号最近采集点" />
    </div>
    <div className="pubhub-grid pubhub-overview-primary pubhub-section">
      <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">需要你处理 <small>{data.actions.length} 项</small></div><div className="pubhub-table-scroll"><table><thead><tr><th>事项</th><th>业务线</th><th>平台</th><th>时间</th><th>状态</th></tr></thead><tbody>
        {data.actions.length ? data.actions.map((item: any, index: number) => { const clickable = item.kind === 'weekly_report' || item.action_page; return <tr className={clickable ? 'pubhub-clickable' : ''} onClick={() => { if (item.kind === 'weekly_report') window.location.hash = routeHash('weekly', basePathForOverview(), { report: item.id }); else if (item.action_page) window.location.hash = routeHash(item.action_page, basePathForOverview(), item.action_page === 'articles' ? { platform: item.action_platform, article: item.article_id } : { tab: item.action_tab, ...(item.project_id ? { project: item.project_id } : {}) }); }} key={`${item.kind}-${item.project_id || item.id}-${index}`}><td><strong>{item.kind === 'account' ? `${item.handle} 登录状态异常` : item.title}</strong></td><td>{item.business_id === 'all' ? '全部' : <BusinessTag id={item.business_id} />}</td><td>{item.kind === 'account' ? <Platform id={item.platform} name /> : item.platforms.map((id: string) => <Platform id={id} key={id} />)}</td><td className="pubhub-muted">{item.kind === 'account' ? '等待重新登录' : formatDate(item.planned_at)}</td><td>{item.kind === 'weekly_report' ? <span className="pubhub-tag pubhub-ok">查看周报</span> : item.kind === 'account' ? <span className="pubhub-tag pubhub-bad">需登录</span> : <StatusTag state={item.state} />}</td></tr>; }) : <tr><td colSpan={5} className="pubhub-empty">暂无待处理项</td></tr>}
      </tbody></table></div></div>
      <div className="pubhub-card"><div className="pubhub-card-title">本周日程 <small>{data.schedule.length} 项</small></div>{data.schedule.length ? data.schedule.map((item: any) => <div className="pubhub-schedule-row pubhub-clickable" onClick={() => { window.location.hash = item.kind === 'article' ? routeHash('articles', basePath, { platform: item.action_platform, article: item.article_id }) : routeHash('editor', basePath, { project: item.project_id }); }} key={`${item.project_id}-${item.calendar_date}`}><time>{formatBeijingDate(item.planned_at)}</time><BusinessTag id={item.business_id} /><span>{item.title}</span><StatusTag state={item.state} /></div>) : <div className="pubhub-empty">本周暂无日程</div>}</div>
    </div>
    <div className="pubhub-grid pubhub-grid-3 pubhub-section">
      {data.businesses.map((item: any) => <div className="pubhub-card" key={item.id}>
        <div className="pubhub-card-title"><BusinessTag id={item.id} /><span>{item.name}</span><small>最近采集 {formatDate(item.last_collected_at)}</small></div>
        <div>{item.platforms.map((id: string) => <Platform id={id} key={id} />)}</div>
        <div className="pubhub-business-summary">
          <Kpi label="粉丝" value={formatNumber(item.followers)} compact />
          <Kpi label="近 7 天浏览" value={formatNumber(item.views_7d)} compact />
          <Kpi label="互动率" value={item.interaction_rate == null ? '–' : `${(item.interaction_rate * 100).toFixed(1)}%`} compact />
        </div>
      </div>)}
    </div>
    <div className="pubhub-card pubhub-table-card pubhub-section"><div className="pubhub-card-title pubhub-pad">近 7 天表现最好的视频 <small>按浏览 · 数据截至最近一次采集</small></div><div className="pubhub-table-scroll"><table><thead><tr><th>视频</th><th>业务线</th><th>平台</th><th className="number">浏览</th><th className="number">点赞</th><th className="number">评论</th><th className="number">转发</th><th className="number">收藏</th><th className="number">互动率</th></tr></thead><tbody>{data.topVideos.length ? data.topVideos.map((row: any) => <tr key={row.project_id}><td><strong>{row.title}</strong></td><td><BusinessTag id={row.business_id} /></td><td>{row.platforms.map((id: string) => <Platform id={id} key={id} />)}</td>{['views', 'likes', 'comments', 'shares', 'saves'].map((key) => <td className="number" key={key}><MetricValue value={row[key]} /></td>)}<td className="number">{row.interaction_rate == null ? '–' : `${(row.interaction_rate * 100).toFixed(1)}%`}</td></tr>) : <tr><td colSpan={9} className="pubhub-empty">暂无近 7 天指标</td></tr>}</tbody></table></div></div>
  </>;
}

