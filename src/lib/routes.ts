import { useEffect, useState } from 'react';
export type Route = { page: string; params: URLSearchParams };
export function routeFromHash(basePath = ''): Route {
  const prefix = basePath.replace(/^#?\/?|\/$/g, '');
  let value = window.location.hash.replace(/^#\/?/, '');
  if (prefix && value.startsWith(`${prefix}/`)) value = value.slice(prefix.length + 1);
  const [page = 'workbench', query = ''] = value.split('?');
  return { page: page || 'workbench', params: new URLSearchParams(query) };
}

export function routeHash(page: string, basePath = '', params?: Record<string, string | number>) {
  const prefix = basePath.replace(/^#?\/?|\/$/g, '');
  const query = params ? `?${new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)])).toString()}` : '';
  return `#/${prefix ? `${prefix}/` : ''}${page}${query}`;
}

export function useRoute(basePath = '') {
  const [route, setRoute] = useState(() => routeFromHash(basePath));
  useEffect(() => {
    const update = () => setRoute(routeFromHash(basePath));
    window.addEventListener('hashchange', update);
    if (!window.location.hash) window.location.hash = routeHash('workbench', basePath);
    return () => window.removeEventListener('hashchange', update);
  }, [basePath]);
  return route;
}


export function resolveModuleRoute(route: Route): any {
  const p = route.page, q = route.params;
  if (['overview', 'workbench'].includes(p)) return { module: 'workbench' };
  if (['publish', 'editor', 'queue', 'import', 'articles'].includes(p)) return { module: 'publish', subTab: ['short', 'ideas'].includes(q.get('tab') || '') ? 'short' : p === 'articles' || q.get('tab') === 'articles' ? 'articles' : 'video', action: q.get('action') || '', openImport: p === 'import' || q.get('action') === 'import', project: q.get('project') || '', queueTab: p === 'queue' ? q.get('tab') || '' : '', articlePlatform: q.get('platform') || '', articleId: q.get('article') || '' };
  if (p === 'calendar') return { module: 'calendar' };
  if (['assets-data', 'archive', 'asset', 'metrics', 'video', 'weekly', 'runs'].includes(p)) return { module: 'assets-data', subTab: p === 'assets-data' ? q.get('tab') || 'archive' : p, id: q.get('id') || '', project: q.get('project') || '', report: q.get('report') || '' };
  if (['settings-accounts', 'accounts', 'settings'].includes(p)) return { module: 'settings-accounts', subTab: p === 'settings' || q.get('tab') === 'automation' ? 'automation' : 'accounts' };
  return { module: 'workbench' };
}
