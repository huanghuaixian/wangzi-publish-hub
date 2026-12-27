import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor, publishActionFor, oneClickPlan, runSequential, summarizePublishedResults } from '../publish-utils.mjs';
import { BUSINESSES, PLATFORM_NAMES, PLATFORM_SHORT, PLATFORM_COLORS, STATE_NAMES, TRIGGER_NAMES, COLLECT_STATUS_NAMES, TITLE_TYPE_NAMES, HOOK_NAMES, VERDICT_NAMES, ARTICLE_STEPS, ZHIHU_ARTICLE_STEPS, ARTICLE_PLATFORM_STATES, PACKAGE_STATUS_CLASSES } from '../lib/constants';
import { formatNumber, xWeightedLength, formatDate, formatBeijingDate, formatDuration, videoRatio, resolutionLabel, businessName, beijingTodayCursor, calendarDateKey, packageCopyStats } from '../lib/format';
import { queryString, useApi, apiMutation } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, StatusTag, MetricValue, Kpi, Loading } from '../components/Common';
export function Calendar({ apiBase, basePath, business, demo }: any) {
  const [view, setView] = useState<'week' | 'triweek' | 'month'>('triweek');
  const [cursor, setCursor] = useState(beijingTodayCursor);
  const [selected, setSelected] = useState<any>(null);
  const range = useMemo(() => {
    const start = new Date(cursor);
    if (view === 'week') {
      const offset = (start.getDay() + 6) % 7;
      start.setDate(start.getDate() - offset);
    } else if (view === 'triweek') start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - 7); // 上周一起，共三周
    else start.setDate(1);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    if (view === 'week') end.setDate(start.getDate() + 6);
    else if (view === 'triweek') end.setDate(start.getDate() + 20);
    else end.setMonth(start.getMonth() + 1, 0);
    return { start, end };
  }, [cursor, view]);
  const path = `/calendar?${queryString({ from: calendarDateKey(range.start), to: calendarDateKey(range.end), business, demo })}`;
  const { data, error } = useApi(apiBase, path, [business, demo, range.start.getTime(), range.end.getTime()]);
  if (!data) return <Loading error={error} />;
  const days: Date[] = [];
  for (let day = new Date(range.start); day <= range.end; day.setDate(day.getDate() + 1)) days.push(new Date(day));
  const events = data.reduce((map: Map<string, any[]>, item: any) => {
    const key = item.calendar_date;
    map.set(key, [...(map.get(key) || []), item]); return map;
  }, new Map());
  return <>
    <div className="pubhub-toolbar">
      <div className="pubhub-segment"><button className={view === 'week' ? 'on' : ''} onClick={() => setView('week')}>周</button><button className={view === 'triweek' ? 'on' : ''} onClick={() => setView('triweek')}>三周</button><button className={view === 'month' ? 'on' : ''} onClick={() => setView('month')}>月</button></div>
      <button onClick={() => setCursor((date) => { const next = new Date(date); view === 'month' ? next.setMonth(next.getMonth() - 1) : next.setDate(next.getDate() - (view === 'triweek' ? 21 : 7)); return next; })}>‹</button>
      <strong>{formatDate(range.start, false)} 至 {formatDate(range.end, false)}</strong>
      <button onClick={() => setCursor((date) => { const next = new Date(date); view === 'month' ? next.setMonth(next.getMonth() + 1) : next.setDate(next.getDate() + (view === 'triweek' ? 21 : 7)); return next; })}>›</button>
      <button onClick={() => setCursor(beijingTodayCursor())}>今天</button>
      <span className="pubhub-spacer" />
      <span className="pubhub-muted">同一项目同一天已合并</span>
    </div>
    <div className="pubhub-legend pubhub-calendar-legend"><span><i style={{ background: '#7b5cff' }} />AI自媒体</span><span><i style={{ background: '#1f7ae0' }} />外贸</span><span><i style={{ background: '#e8743b' }} />短剧</span><span>条目状态显示当前最需要处理的一项</span></div>
    <div className={`pubhub-calendar ${view}`}>
      {days.map((day) => { const key = calendarDateKey(day); return <div className="pubhub-calendar-day" key={key}>
        <div className="pubhub-day-number">{day.getMonth() + 1}月{day.getDate()}日 · 周{'日一二三四五六'[day.getDay()]}</div>
        {(events.get(key) || []).map((event: any) => <button className={`pubhub-event pubhub-event-${event.business_id}`} key={`${event.project_id}-${key}`} onClick={() => setSelected(event)}>
          <strong>{event.title}</strong><span>{event.platforms.map((id: string) => <Platform id={id} key={id} />)}<StatusTag state={event.state} /></span>
        </button>)}
      </div>; })}
    </div>
    {selected && <div className="pubhub-drawer-backdrop" onClick={() => setSelected(null)}><div className="pubhub-drawer" onClick={(event) => event.stopPropagation()}>
      <div className="pubhub-card-title">发布日历详情 <button className="pubhub-icon-button" onClick={() => setSelected(null)}>×</button></div>
      <dl className="pubhub-kv"><dt>内容</dt><dd>{selected.title}</dd><dt>业务线</dt><dd><BusinessTag id={selected.business_id} /></dd><dt>实际或计划时间</dt><dd>{formatBeijingDate(selected.planned_at)}</dd><dt>汇总状态</dt><dd><StatusTag state={selected.state} /></dd><dt>发布目标</dt><dd>{selected.targets.map((target: any, index: number) => <div className="pubhub-target" key={`${target.platform}-${index}`}><Platform id={target.platform || 'unknown'} name /><span>{target.account || '–'}</span><StatusTag state={target.state} /></div>)}</dd></dl><a className="pubhub-button primary" href={selected.kind === 'article' ? routeHash('articles', basePath, { platform: selected.action_platform, article: selected.article_id }) : routeHash('publish', basePath, { project: selected.project_id })}>{selected.kind === 'article' ? '去文章发布处理' : '在发布中心处理'}</a>
    </div></div>}
  </>;
}

