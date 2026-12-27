import { createContext, useCallback, useContext, useState } from 'react';
type Tone = 'success' | 'info' | 'warn' | 'error';
const ToastContext = createContext<(message: string, tone?: Tone) => void>(() => {});
export function useToast() { return useContext(ToastContext); }
export function ToastProvider({ children }: { children: React.ReactNode }) {
 const [items, setItems] = useState<{ id: number; message: string; tone: Tone }[]>([]);
 const remove = (id: number) => setItems(current => current.filter(item => item.id !== id));
 const show = useCallback((message: string, tone: Tone = 'info') => { const id = Date.now() + Math.random(); setItems(current => [...current, { id, message, tone }]); window.setTimeout(() => remove(id), 3500); }, []);
 return <ToastContext.Provider value={show}>{children}<div className="pubhub-toast-container" aria-live="polite">{items.map(item => <div className={`pubhub-toast pubhub-toast-${item.tone}`} key={item.id}>{item.message}<button aria-label="关闭" onClick={() => remove(item.id)}>×</button></div>)}</div></ToastContext.Provider>;
}
