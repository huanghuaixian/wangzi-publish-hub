import { PLATFORM_COLORS, PLATFORM_SHORT, PLATFORM_NAMES, STATE_NAMES } from '../lib/constants';
import { businessName, formatNumber } from '../lib/format';
import { apiErrorHint } from '../publish-utils.mjs';
export function BusinessTag({ id }: { id: string }) {
  return <span className={`pubhub-tag pubhub-business-${id}`}>{businessName(id)}</span>;
}

export function Platform({ id, name = false }: { id: string; name?: boolean }) {
  return <span className="pubhub-platform-wrap"><span className="pubhub-platform" style={{ background: PLATFORM_COLORS[id] || '#777' }}>{PLATFORM_SHORT[id] || '?'}</span>{name ? PLATFORM_NAMES[id] || id : null}</span>;
}

export function StatusTag({ state }: { state: string }) {
  return <span className={`pubhub-tag pubhub-state-${state}`}>{STATE_NAMES[state] || state}</span>;
}

export function MetricValue({ value }: { value: number | null | undefined }) {
  return <>{value == null ? <span className="pubhub-na">–</span> : formatNumber(value)}</>;
}

export function Loading({ error }: { error?: any }) {
  if (error) return <div className="pubhub-card pubhub-error"><strong>数据读取失败</strong><span>{error.message || String(error)}</span><small>{apiErrorHint(error.status)}</small></div>;
  return <div className="pubhub-card pubhub-loading">正在读取本地数据…</div>;
}

export function Kpi({ label, value, detail, compact = false, tone = '' }: any) {
  return <div className={compact ? 'pubhub-kpi pubhub-kpi-compact' : 'pubhub-card pubhub-kpi'}>
    <div className="pubhub-kpi-label">{label}</div><div className={`pubhub-kpi-value ${tone}`}>{value}</div>{detail && <div className="pubhub-muted">{detail}</div>}
  </div>;
}

