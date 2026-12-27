import { BUSINESSES } from './constants';
export function formatNumber(value: number | null | undefined) {
  if (value == null) return '–';
  if (Math.abs(value) >= 10_000) return `${(value / 10_000).toFixed(1)}万`;
  return value.toLocaleString('zh-CN');
}

export function xWeightedLength(value: string) {
  let total = 0;
  const rest = String(value || '').replace(/https?:\/\/\S+/g, () => { total += 23; return ''; });
  for (const character of rest) total += /[ᄀ-ᇿ⺀-꓏가-힯豈-﫿︰-﹏＀-￯]|\p{Extended_Pictographic}/u.test(character) ? 2 : 1;
  return total;
}

export function formatDate(value: string | null | undefined, includeTime = true) {
  if (!value) return '–';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', includeTime
    ? { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }
    : { year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

export function formatBeijingDate(value: string | null | undefined) {
  if (!value) return '–';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hour12: false,
  }).format(date);
}

export function formatDuration(value: number | null | undefined) {
  if (value == null) return '–';
  const seconds = Math.round(value);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function videoRatio(width: number | null, height: number | null) {
  if (!width || !height) return '–';
  const divisor = (left: number, right: number): number => right ? divisor(right, left % right) : left;
  const common = divisor(width, height);
  return `${width / common}:${height / common}`;
}

export function resolutionLabel(width: number | null, height: number | null) {
  if (!width || !height) return '–';
  const longest = Math.max(width, height);
  if (longest >= 3840) return '4K';
  if (longest >= 1920) return '1080p';
  if (longest >= 1280) return '720p';
  return `${width}×${height}`;
}

export function businessName(id: string) {
  return BUSINESSES.find(([key]) => key === id)?.[1] || id;
}

export function beijingTodayCursor() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date()).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return new Date(`${parts.year}-${parts.month}-${parts.day}T12:00:00`);
}

export function calendarDateKey(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function packageCopyStats(platform: string, copy: any) {
  const title = copy.title || copy.shortTitle || '';
  const body = copy.body || copy.desc || copy.text || '';
  const topics = copy.topics || copy.tags || [];
  return { title, body, topics };
}

