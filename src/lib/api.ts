import { useCallback, useEffect, useState } from 'react';
export function queryString(data: Record<string, string | number | boolean | null | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(data)) if (value !== '' && value != null && value !== false) query.set(key, value === true ? '1' : String(value));
  return query.toString();
}

export function useApi(apiBase: string, path: string | null, dependencies: unknown[] = []) {
  const [state, setState] = useState<{ data: any; error: any; status: number | null; loading: boolean }>({ data: null, error: null, status: null, loading: Boolean(path) });
  const key = new URLSearchParams(window.location.search).get('key') || '';
  const reload = useCallback(() => {
    if (!path) return;
    let active = true;
    setState((current) => ({ ...current, loading: true, error: null, status: null }));
    fetch(`${apiBase}${path}`, { headers: key ? { Authorization: `Bearer ${key}` } : {} })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) {
          const error: any = new Error(data.error || `请求失败（${response.status}）`);
          error.status = response.status;
          throw error;
        }
        return data;
      })
      .then((data) => active && setState({ data, error: null, status: 200, loading: false }))
      .catch((error) => active && setState({ data: null, error, status: error.status || null, loading: false }));
    return () => { active = false; };
  }, [apiBase, path, key, ...dependencies]);
  useEffect(() => reload(), [reload]);
  return { ...state, reload, key };
}

export async function apiMutation(apiBase: string, path: string, method = 'POST', body?: unknown) {
  const key = new URLSearchParams(window.location.search).get('key') || '';
  const response = await fetch(`${apiBase}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}

