import { useState } from 'react';
import { BUSINESSES, NAV } from './lib/constants';
import { routeHash, useRoute, resolveModuleRoute } from './lib/routes';
import { CollectDrawer } from './components/CollectDrawer';
import { ToastProvider } from './components/Toast';
import { WorkbenchPage } from './pages/WorkbenchPage';
import { Calendar } from './pages/CalendarPage';
import { PublishCenterPage } from './pages/PublishCenterPage';
import { AssetsDataPage } from './pages/AssetsDataPages';
import { SettingsAccountsPage } from './pages/SettingsAccountsPages';
export type PublishHubProps = { basePath?: string; apiBase?: string };
export function PublishHub({ basePath = '', apiBase = '/api' }: PublishHubProps) {
 const original = useRoute(basePath), route = resolveModuleRoute(original);
 const [business, setBusiness] = useState('all'), [demo, setDemo] = useState(false), [collectOpen, setCollectOpen] = useState(false);
 const pageBusiness = route.openImport ? 'ai_media' : business;
 const common = { apiBase, basePath, business: pageBusiness, demo, onCollect: () => setCollectOpen(true) };
 return <div className="pubhub"><ToastProvider><header className="pubhub-header"><div className="pubhub-logo"><i />发布工作台</div><nav>{NAV.map(([id, title]) => <a key={id} className={route.module === id ? 'on' : ''} href={routeHash(id, basePath)}>{title}</a>)}</nav><span className="pubhub-spacer" /><div className="pubhub-business-tabs">{BUSINESSES.map(([id, name, color]) => <button key={id} disabled={route.openImport ? id !== 'ai_media' : route.module === 'publish' && route.subTab === 'video' && !['all', 'ai_media', 'trade', 'drama'].includes(id)} className={pageBusiness === id ? 'on' : ''} onClick={() => setBusiness(id)}>{color && <i style={{ background: color }} />}{name}</button>)}</div><button onClick={() => setCollectOpen(true)}>采集数据</button></header>
 <main>{route.module === 'publish' ? <PublishCenterPage {...common} route={route} originalPage={original.page} /> : route.module === 'calendar' ? <Calendar {...common} /> : route.module === 'assets-data' ? <AssetsDataPage {...common} route={route} /> : route.module === 'settings-accounts' ? <SettingsAccountsPage {...common} route={route} setDemo={setDemo} /> : <WorkbenchPage {...common} />}</main><CollectDrawer open={collectOpen} onClose={() => setCollectOpen(false)} {...common} /></ToastProvider></div>;
}
export default PublishHub;
