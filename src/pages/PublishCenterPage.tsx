import { useEffect, useState } from 'react';
import { groupQueueByProject } from '../publish-utils.mjs';
import { useApi } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, Loading } from '../components/Common';
import { Articles } from './ArticlesPage';
import { ShortPostsPage } from './ShortPostsPage';
import { VideoWorkspace } from '../components/VideoWorkspace';
import { ImportPackageDrawer } from '../components/ImportPackageDrawer';
import { FlatFilledQueue } from '../components/FlatFilledQueue';
function queueTabToGroup(tab: string) {
  if (tab === 'filled') return 'ready_to_publish';
  if (['draft', 'ready', 'approved'].includes(tab)) return 'preparing';
  if (['unknown', 'failed'].includes(tab)) return 'attention';
  if (tab === 'complete') return 'done';
  return 'all';
}

export function PublishCenterPage({ route, ...props }: any) {
  const [selected, setSelected] = useState(route.project || '');
  const [creating, setCreating] = useState(route.action === 'new');
  const [open, setOpen] = useState(route.openImport);
  const [filter, setFilter] = useState(() => queueTabToGroup(route.queueTab));
  const [flat, setFlat] = useState(route.queueTab === 'filled');
  const queue = useApi(props.apiBase, `/queue?business=${props.business}`, [props.business]);
  useEffect(() => {
    if (route.project) { setSelected(route.project); setCreating(false); setFlat(false); }
    if (route.action === 'new') { setSelected(''); setCreating(true); setFlat(false); }
    if (route.openImport) setOpen(true);
    if (route.queueTab) {
      setFilter(queueTabToGroup(route.queueTab));
      if (route.queueTab === 'filled') setFlat(true);
    }
  }, [route.project, route.action, route.openImport, route.queueTab]);
  const groups = groupQueueByProject(queue.data || []);
  const filters = [['all', '全部'], ['preparing', '准备中'], ['ready_to_publish', '待你点发布'], ['attention', '异常/待核实'], ['done', '已完成']];
  const visibleGroups = groups.filter((g: any) => filter === 'all' || g.group === filter);
  return <>
    <div className="pubhub-section-tabs">
      <a className={route.subTab === 'video' ? 'on' : ''} href={routeHash('publish', props.basePath)}>视频发布</a>
      <a className={route.subTab === 'articles' ? 'on' : ''} href={routeHash('publish', props.basePath, { tab: 'articles' })}>文章发布</a>
      <a className={route.subTab === 'short' ? 'on' : ''} href={routeHash('publish', props.basePath, { tab: 'short' })}>短文案发布</a>
      {route.subTab === 'video' && <>
        <span className="pubhub-spacer" />
        <button className="primary" onClick={() => setOpen(true)}>＋ 导入成片包</button>
        <button onClick={() => { setSelected(''); setCreating(true); setFlat(false); }}>新建发布</button>
      </>}
    </div>
    {route.subTab === 'short' ? <ShortPostsPage {...props} project={route.project} /> : route.subTab === 'articles' ? <Articles {...props} initialPlatform={route.articlePlatform} initialArticle={route.articleId} /> : <>
      {creating || selected ? <section className="pubhub-center-workspace">
        <button className="pubhub-back" onClick={() => { setSelected(''); setCreating(false); setFlat(false); }}>← 返回发布列表</button>
        <VideoWorkspace key={`${props.business}:${selected}:${creating}`} {...props} initialProject={selected} creating={creating} onQueueChanged={queue.reload} onProjectCreated={(id: string) => { setSelected(id); setCreating(false); queue.reload(); }} />
      </section> : <div className="pubhub-center-grid">
        <aside className="pubhub-card pubhub-center-list">
          <div className="pubhub-card-title">发布列表 <small>{visibleGroups.length} 个工程</small></div>
          <div className="pubhub-filter-pills">{filters.map(([id, label]) => <button key={id} className={filter === id ? 'on' : ''} onClick={() => { setFilter(id); setFlat(false); }}>{label} <span>{id === 'all' ? groups.length : groups.filter((g: any) => g.group === id).length}</span></button>)}</div>
          {filter === 'ready_to_publish' && <div className="pubhub-tabs"><button className={!flat ? 'on' : ''} onClick={() => setFlat(false)}>按工程</button><button className={flat ? 'on' : ''} onClick={() => setFlat(true)}>按单条任务平铺</button></div>}
          {!queue.data ? <Loading error={queue.error} /> : visibleGroups.length ? visibleGroups.map((g: any) => <button className={`pubhub-project-card ${selected === g.project_id && !creating ? 'on' : ''}`} key={g.project_id} onClick={() => { setSelected(g.project_id); setCreating(false); setFlat(false); }}>
            <div className="pubhub-project-card-head"><strong>{g.title}</strong><BusinessTag id={g.business_id} /></div>
            <div className="pubhub-project-card-foot"><span className="pubhub-project-platforms">{g.platforms.map((p: string) => <Platform key={p} id={p} />)}</span><span className={`pubhub-tag ${g.group === 'attention' ? 'pubhub-bad' : g.group === 'ready_to_publish' ? 'pubhub-state-filled' : g.group === 'done' ? 'pubhub-ok' : 'pubhub-neutral'}`}>{filters.find(([id]) => id === g.group)?.[1]}</span></div>
          </button>) : <div className="pubhub-empty">当前筛选下没有发布工程</div>}
        </aside>
        {flat && <section><FlatFilledQueue {...props} onQueueChanged={queue.reload} /></section>}
      </div>}
      <ImportPackageDrawer {...props} open={open} onClose={() => setOpen(false)} onImported={(id: string) => { setSelected(id); setCreating(false); setFlat(false); queue.reload(); }} />
    </>}
  </>;
}
