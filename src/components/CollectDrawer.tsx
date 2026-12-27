import { Runs } from '../pages/AssetsDataPages';
export function CollectDrawer({ open, onClose, ...props }: any) {
 if (!open) return null;
 return <div className="pubhub-drawer-backdrop" onClick={onClose}><aside className="pubhub-drawer" role="dialog" aria-label="采集数据" onClick={event => event.stopPropagation()}><div className="pubhub-card-title">采集数据<button className="pubhub-icon-button" onClick={onClose}>×</button></div><Runs {...props} /></aside></div>;
}
