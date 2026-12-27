import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiErrorHint, beijingDateTimeInput, currentArticlePreflight, editorCopyFor, publishActionFor, oneClickPlan, runSequential, summarizePublishedResults } from '../publish-utils.mjs';
import { BUSINESSES, PLATFORM_NAMES, PLATFORM_SHORT, PLATFORM_COLORS, STATE_NAMES, TRIGGER_NAMES, COLLECT_STATUS_NAMES, TITLE_TYPE_NAMES, HOOK_NAMES, VERDICT_NAMES, ARTICLE_STEPS, ZHIHU_ARTICLE_STEPS, ARTICLE_PLATFORM_STATES, PACKAGE_STATUS_CLASSES } from '../lib/constants';
import { formatNumber, xWeightedLength, formatDate, formatBeijingDate, formatDuration, videoRatio, resolutionLabel, businessName, beijingTodayCursor, calendarDateKey, packageCopyStats } from '../lib/format';
import { queryString, useApi, apiMutation } from '../lib/api';
import { routeHash } from '../lib/routes';
import { BusinessTag, Platform, StatusTag, MetricValue, Kpi, Loading } from '../components/Common';
import { ConfirmModal } from '../components/Modal';
import { useToast } from '../components/Toast';
function Accounts({ apiBase, business, demo }: any) {
  const [confirmAccount, setConfirmAccount] = useState<any>(null);
  const toast = useToast();
  const [platform, setPlatform] = useState('');
  const [status, setStatus] = useState('');
  const [notice, setNotice] = useState('');
  const [busyAccounts, setBusyAccounts] = useState<string[]>([]);
  const [busyGroup, setBusyGroup] = useState<string>('');
  const [modeBusy, setModeBusy] = useState(false);
  const busyAccountRef = useRef(new Set<string>());
  const { data, error, reload } = useApi(apiBase, `/accounts?${queryString({ business, demo })}`, [business, demo]);
  const browserMode = useApi(apiBase, '/settings/browser-mode');
  if (!data) return <Loading error={error} />;
  async function changeMode(mode: string) {
    if (modeBusy) return;
    setModeBusy(true);
    try { await apiMutation(apiBase, '/settings/browser-mode', 'PUT', { mode }); browserMode.reload(); reload(); toast(mode === 'shared' ? '已切换为统一浏览器模式' : '已切换为独立浏览器模式'); }
    catch (error: any) { setNotice(error.message); toast(error.message); }
    finally { setModeBusy(false); }
  }
  async function groupAction(id: string, action: 'group-login' | 'group-check') {
    const key = `${id}:${action}`;
    if (busyGroup) return;
    setBusyGroup(key);
    try {
      setNotice(action === 'group-check' ? `正在批量体检 ${businessName(id)} 的浏览器账号…` : `正在统一打开 ${businessName(id)} 未登录平台…`);
      const result = await apiMutation(apiBase, `/accounts/${action}`, 'POST', { businessId: id });
      setNotice(result.message || (action === 'group-check' ? `体检完成：${result.checked} 个成功，${result.failed} 个失败` : `已在共享浏览器打开 ${result.opened.length} 个登录页，${result.failed.length} 个失败`));
      reload();
    } catch (error: any) { setNotice(error.message); }
    finally { setBusyGroup(''); }
  }
  const filtered = data.filter((item: any) => {
    const unbound = item.driver === 'browser' && !item.remote_id;
    const statusMatches = status === 'needs_login'
      ? !unbound && (item.login_required || item.status === 'needs_login')
      : status === 'not_connected' ? unbound || item.status === 'not_connected' : item.status === status;
    return (!platform || item.platform === platform) && (!status || statusMatches);
  });
  const groups = filtered.reduce((map: Map<string, any[]>, item: any) => { map.set(item.business_id, [...(map.get(item.business_id) || []), item]); return map; }, new Map());
  async function checkAccount(account: any) {
    if (busyAccountRef.current.has(account.id)) return;
    busyAccountRef.current.add(account.id); setBusyAccounts([...busyAccountRef.current]);
    try {
      setNotice(`正在检查 ${account.handle}…`);
      const result = await apiMutation(apiBase, `/accounts/${encodeURIComponent(account.id)}/check`);
      setNotice(Array.isArray(result) ? (result[0]?.message || '检查已结束。') : result.identity ? `${result.message ? `${result.message}；` : ''}检测到：${result.identity.name || account.handle}（${result.identity.id}）` : result.message || '体检完成，当前账号需登录。');
      reload();
    } catch (error: any) { setNotice(error.message); }
    finally { busyAccountRef.current.delete(account.id); setBusyAccounts([...busyAccountRef.current]); }
  }
  async function loginAccount(account: any) {
    if (busyAccountRef.current.has(account.id)) return;
    busyAccountRef.current.add(account.id); setBusyAccounts([...busyAccountRef.current]);
    try { await apiMutation(apiBase, `/accounts/${encodeURIComponent(account.id)}/login`); setNotice(account.browser_shared ? '已在共享浏览器打开登录页，请自行扫码。' : '已在专属 Chrome 打开登录页，请自行扫码。'); }
    catch (error: any) { setNotice(error.message); }
    finally { busyAccountRef.current.delete(account.id); setBusyAccounts([...busyAccountRef.current]); }
  }
  async function facebookBrowserAction(account: any, action: 'browser-login' | 'browser-check') {
    try {
      const result = await apiMutation(apiBase, `/accounts/${encodeURIComponent(account.id)}/${action}`);
      setNotice(action === 'browser-login' ? (account.browser_shared ? '已在共享浏览器打开登录页，请自行扫码。' : '已在专属 Chrome 打开登录页，请自行扫码。') : result.message || 'Facebook 浏览器体检完成。');
      reload();
    } catch (error: any) { setNotice(error.message); }
  }
  async function bindAccount(account: any, confirmed = false) {
    const manual = account.id === 'ai-facebook-main' && account.status === 'needs_reauth' && String(account.status_message || '').includes('Meta 不提供主页 tasks 字段');
    if (manual && !confirmed) { setConfirmAccount(account); return; }
    try { await apiMutation(apiBase, `/accounts/${encodeURIComponent(account.id)}/bind`, 'POST', { remoteId: account.identity_candidate, confirmCreateContent: manual }); setNotice('身份绑定已确认。'); toast('身份绑定已确认。'); setConfirmAccount(null); reload(); }
    catch (error: any) { setNotice(error.message); }
  }
  return <><ConfirmModal open={Boolean(confirmAccount)} onClose={() => setConfirmAccount(null)} title="确认主页权限" description="请确认已在 me/accounts 核对该主页具有 CREATE_CONTENT 权限，并确认主页名称和 ID。" onConfirm={() => bindAccount(confirmAccount, true)} /><div className="pubhub-toolbar"><select disabled={modeBusy} value={browserMode.data?.mode || "shared"} onChange={event => changeMode(event.target.value)}><option value="shared">统一浏览器</option><option value="isolated">独立浏览器</option></select><small className="pubhub-muted">共享模式使用独立的新资料目录，旧独立登录目录原样保留，随时可切回</small><select value={platform} onChange={(event) => setPlatform(event.target.value)}><option value="">全部平台</option>{Object.entries(PLATFORM_NAMES).filter(([id]) => id !== 'unknown').map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select><select value={status} onChange={(event) => setStatus(event.target.value)}><option value="">全部状态</option><option value="configured">正常</option><option value="needs_reauth">需重新授权</option><option value="needs_login">需登录</option><option value="not_connected">未接入</option></select><span className="pubhub-spacer" /></div>{notice && <p className="pubhub-notice">{notice}</p>}{[...groups.entries()].map(([id, rows]: any) => <div className="pubhub-card pubhub-table-card pubhub-section" key={id}><div className="pubhub-card-title pubhub-pad"><BusinessTag id={id} /> {businessName(id)} <small>{rows.length} 个账号 · 只能发布本业务线素材</small>{rows.some((a: any) => a.driver === "browser" || a.id === "ai-facebook-main") && <span className="pubhub-row-actions">{browserMode.data?.mode === "shared" && rows.find((a: any) => a.browser_shared) && <span className="pubhub-tag pubhub-neutral">统一浏览器 · 端口 {rows.find((a: any) => a.browser_shared).cdp_port}</span>}<button disabled={Boolean(busyGroup)} onClick={() => groupAction(id, "group-login")}>{busyGroup === `${id}:group-login` ? '打开中…' : '一键打开未登录平台'}</button><button disabled={Boolean(busyGroup)} onClick={() => groupAction(id, "group-check")}>{busyGroup === `${id}:group-check` ? '体检中…' : '一键批量体检'}</button></span>}</div><div className="pubhub-table-scroll"><table><thead><tr><th>平台</th><th>账号</th><th>远端 ID</th><th>驱动</th><th>Chrome 端口</th><th>登录/授权</th><th className="number">粉丝</th><th>最近采集</th><th></th></tr></thead><tbody>{rows.map((account: any) => { const reauth = account.status === 'needs_reauth'; const browser = account.driver === 'browser'; const unbound = browser && !account.remote_id; const apiFacebook = account.id === 'ai-facebook-main' && account.driver === 'api'; const notConnected = account.status === 'not_connected' || unbound; const supported = browser || apiFacebook || ['youtube', 'facebook', 'instagram'].includes(account.platform); const browserHealth = account.browser_health; return <tr key={account.id}><td><Platform id={account.platform} name /></td><td>{account.handle}</td><td className="pubhub-muted">{account.remote_id || '待绑定'}{!account.remote_id && account.identity_candidate && <small className="pubhub-block">检测到 {account.identity_candidate_name || account.handle}（{account.identity_candidate}）</small>}</td><td><span className="pubhub-tag pubhub-neutral">{account.driver}</span>{apiFacebook && <small className="pubhub-block">API 与浏览器并存</small>}</td><td>{account.cdp_port || '–'} {account.cdp_port && <small>{account.browser_shared ? "共享" : "独立"}</small>}</td><td><span className={`pubhub-tag ${unbound ? 'pubhub-neutral' : reauth || account.status === 'needs_login' || account.login_required ? 'pubhub-bad' : account.status === 'configured' ? 'pubhub-ok' : 'pubhub-neutral'}`}>{unbound ? '未接入' : reauth ? '需重新授权' : account.status === 'needs_login' || account.login_required ? '需登录' : account.status === 'configured' ? '正常' : account.status === 'identity_mismatch' ? '身份不符' : '未接入'}</span>{apiFacebook && <small className={`pubhub-block ${browserHealth?.status === 'configured' ? 'pubhub-ok-text' : 'pubhub-warn-text'}`}>浏览器：{browserHealth?.message || '尚未体检'}</small>}{account.status_message && <small className="pubhub-block pubhub-warn-text pubhub-wrap">{account.status_message}</small>}</td><td className="number"><MetricValue value={account.followers} /></td><td>{formatDate(account.collected_at || account.health_checked_at)}</td><td><div className="pubhub-row-actions">{browser && <button disabled={busyAccounts.includes(account.id)} onClick={() => loginAccount(account)}>去登录</button>}{apiFacebook && <button onClick={() => facebookBrowserAction(account, 'browser-login')}>去登录（浏览器）</button>}{apiFacebook && <button onClick={() => facebookBrowserAction(account, 'browser-check')}>浏览器体检</button>}{(browser || !notConnected) && <button disabled={!supported || busyAccounts.includes(account.id)} onClick={() => checkAccount(account)}>{apiFacebook ? '体检（API）' : '体检'}</button>}{(browser || (apiFacebook && (account.status === 'configured' || (account.status === 'needs_reauth' && String(account.status_message || '').includes('Meta 不提供主页 tasks 字段'))))) && !account.remote_id && account.identity_candidate && <button className="primary" onClick={() => bindAccount(account)}>确认绑定</button>}</div></td></tr>; })}</tbody></table></div></div>)}<p className="pubhub-muted">API 账号从钥匙串读取凭据；浏览器账号默认按业务线共享统一浏览器（同业务线不同平台共用窗口，可在配置中按账号设为独立），旧独立登录目录均完整保留。</p></>;
}

function Settings({ apiBase }: any) {
  const toast = useToast();
  const { data, error, reload, key } = useApi(apiBase, '/settings/weekly-collect');
  const notificationApi = useApi(apiBase, '/settings/weekly-notification');
  const aiApi = useApi(apiBase, '/settings/ai-copy');
  const articleApi = useApi(apiBase, '/settings/wechat-article');
  const packageApi = useApi(apiBase, '/settings/release-packages');
  const [form, setForm] = useState<any>(null);
  const [notificationForm, setNotificationForm] = useState<any>({ enabled: false, webhook: '', signing_secret: '' });
  const [aiForm, setAiForm] = useState<any>({ enabled: false, model: 'gpt-5.6-sol', reasoning: 'low' });
  const [articleForm, setArticleForm] = useState<any>(null);
  const [packageForm, setPackageForm] = useState<any>(null);
  const [notice, setNotice] = useState('');
  useEffect(() => { if (notice) toast(notice); }, [notice, toast]);
  useEffect(() => { if (data) setForm({ enabled: data.enabled, weekday: data.weekday, time: data.time }); }, [data]);
  useEffect(() => { if (notificationApi.data) setNotificationForm((current: any) => ({ ...current, enabled: notificationApi.data.enabled })); }, [notificationApi.data]);
  useEffect(() => { if (aiApi.data) setAiForm({ enabled: aiApi.data.enabled, model: aiApi.data.model, reasoning: aiApi.data.reasoning }); }, [aiApi.data]);
  useEffect(() => { if (articleApi.data) setArticleForm({ author: articleApi.data.author, original: { ...articleApi.data.original }, reward: { ...articleApi.data.reward }, source_dir: articleApi.data.source_dir }); }, [articleApi.data]);
  useEffect(() => { if (packageApi.data) setPackageForm({ ...packageApi.data }); }, [packageApi.data]);
  if (!form) return <Loading error={error} />;
  async function save() {
    const response = await fetch(`${apiBase}/settings/weekly-collect`, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(form) });
    const result = await response.json();
    setNotice(response.ok ? '设置已保存' : result.error);
    reload();
  }
  async function saveNotification() {
    try {
      await apiMutation(apiBase, '/settings/weekly-notification', 'PUT', notificationForm);
      setNotificationForm((current: any) => ({ ...current, webhook: '', signing_secret: '' }));
      setNotice('通知设置已保存，敏感值只写入 macOS 钥匙串。'); notificationApi.reload();
    } catch (error: any) { setNotice(error.message); }
  }
  async function saveAi() {
    try {
      await apiMutation(apiBase, '/settings/ai-copy', 'PUT', { ...aiForm, check_login: aiForm.enabled && !aiApi.data?.enabled });
      setNotice(aiForm.enabled ? 'AI 文案已开启，Codex ChatGPT 登录检测通过。' : 'AI 文案已关闭。'); aiApi.reload();
    } catch (error: any) { setAiForm((current: any) => ({ ...current, enabled: false })); setNotice(error.message); }
  }
  async function saveArticle() {
    try { await apiMutation(apiBase, '/settings/wechat-article', 'PUT', articleForm); setNotice('公众号默认设置已保存并写入日志。'); articleApi.reload(); }
    catch (error: any) { setNotice(error.message); }
  }
  async function savePackages() {
    try { await apiMutation(apiBase, '/settings/release-packages', 'PUT', packageForm); setNotice('发布包只读来源已保存并写入日志。'); packageApi.reload(); }
    catch (error: any) { setNotice(error.message); }
  }
  return <div className="pubhub-grid pubhub-grid-2">
    <div className="pubhub-card"><div className="pubhub-card-title">每周自动采集</div><label className="pubhub-switch"><input type="checkbox" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} /><span />启用</label><div className="pubhub-grid pubhub-grid-2"><label className="pubhub-field"><span>星期</span><select value={form.weekday} onChange={(event) => setForm({ ...form, weekday: Number(event.target.value) })}>{['周日', '周一', '周二', '周三', '周四', '周五', '周六'].map((name, index) => <option key={name} value={index}>{name}</option>)}</select></label><label className="pubhub-field"><span>时间（北京时间）</span><input type="time" value={form.time} onChange={(event) => setForm({ ...form, time: event.target.value })} /></label></div><label className="pubhub-field"><span>范围</span><input disabled value="近 90 天发布的视频 + 所有账号粉丝" /></label><label className="pubhub-field"><span>下次运行（北京时间）</span><input disabled value={data.nextRun ? formatBeijingDate(data.nextRun) : '已关闭'} /></label><button className="primary" onClick={save}>保存设置</button>{notice && <span className="pubhub-notice">{notice}</span>}</div>
    <div className="pubhub-card"><div className="pubhub-card-title">采集保护</div>{[['同平台请求间隔', '3–8 秒随机'], ['小红书单次上限', '20 条'], ['重复点击提示', '同范围 30 分钟内'], ['账号掉线时', '跳过并标记'], ['采集失败时', '保留上次数据']].map(([label, value]) => <div className="pubhub-setting-row" key={label}><span>{label}</span><strong>{value}</strong></div>)}</div>
    <div className="pubhub-card"><div className="pubhub-card-title">AI 文案</div><label className="pubhub-switch"><input type="checkbox" checked={aiForm.enabled} onChange={(event) => setAiForm({ ...aiForm, enabled: event.target.checked })} /><span />默认关闭</label><label className="pubhub-field"><span>模型</span><input value={aiForm.model} onChange={(event) => setAiForm({ ...aiForm, model: event.target.value })} /></label><label className="pubhub-field"><span>推理强度</span><select value={aiForm.reasoning} onChange={(event) => setAiForm({ ...aiForm, reasoning: event.target.value })}><option value="low">low</option><option value="medium">medium</option><option value="high">high</option></select></label><div className="pubhub-setting-row"><span>Codex 登录检测</span><strong>{aiApi.data?.login_checked_at ? formatDate(aiApi.data.login_checked_at) : '开启时检测'}</strong></div>{Object.entries(aiApi.data?.rules || {}).map(([id, rule]: any) => <div className="pubhub-setting-row" key={id}><span>{businessName(id)}</span><strong className={rule.status === 'confirmed' ? 'pubhub-ok-text' : 'pubhub-warn-text'}>{rule.message}</strong></div>)}<button className="primary" onClick={saveAi}>保存 AI 文案设置</button><p className="pubhub-muted">只生成发布文案草稿，不写口播稿，不替代人工审核。</p></div>
    {articleForm && <div className="pubhub-card">
      <div className="pubhub-card-title">公众号默认设置 <small>ai-wechat-main</small></div>
      <label className="pubhub-field"><span>默认作者 <small>{articleForm.author.length} / 8</small></span><input value={articleForm.author} onChange={(event) => setArticleForm({ ...articleForm, author: event.target.value })} /></label>
      <label className="pubhub-switch"><input type="checkbox" checked={articleForm.original.enabled} onChange={(event) => setArticleForm({ ...articleForm, original: { ...articleForm.original, enabled: event.target.checked } })} /><span />默认开启文字原创</label>
      <label className="pubhub-field"><span>原创作者</span><input value={articleForm.original.author} onChange={(event) => setArticleForm({ ...articleForm, original: { ...articleForm.original, author: event.target.value } })} /></label>
      <label className="pubhub-switch"><input type="checkbox" checked={articleForm.original.quick_reprint} onChange={(event) => setArticleForm({ ...articleForm, original: { ...articleForm.original, quick_reprint: event.target.checked } })} /><span />开启快捷转载</label>
      <label className="pubhub-switch"><input type="checkbox" checked={articleForm.original.acknowledge} onChange={(event) => setArticleForm({ ...articleForm, original: { ...articleForm.original, acknowledge: event.target.checked } })} /><span />同意原创声明须知</label>
      <label className="pubhub-switch"><input type="checkbox" checked={articleForm.reward.enabled} onChange={(event) => setArticleForm({ ...articleForm, reward: { ...articleForm.reward, enabled: event.target.checked } })} /><span />默认开启赞赏</label>
      <label className="pubhub-field"><span>赞赏账户</span><input value={articleForm.reward.account} onChange={(event) => setArticleForm({ ...articleForm, reward: { ...articleForm.reward, account: event.target.value } })} /></label>
      <label className="pubhub-field"><span>文章来源目录，只读扫描</span><input value={articleForm.source_dir} onChange={(event) => setArticleForm({ ...articleForm, source_dir: event.target.value })} /></label>
      <button className="primary" onClick={saveArticle}>保存公众号默认设置</button><p className="pubhub-muted">文章填写不加入每周任务，一次只处理一篇。</p>
    </div>}
    <div className="pubhub-card"><div className="pubhub-card-title">知乎发布 <small>ai-zhihu-main</small></div><p className="pubhub-muted">知乎编辑页没有赞赏、付费开关。工作台只填写到编辑页，赞赏和付费请在知乎点发布时自己打开。</p></div>
    {packageForm && <div className="pubhub-card"><div className="pubhub-card-title">发布包来源 <small>AI 自媒体</small></div><label className="pubhub-field"><span>发布包目录，只读扫描 */成片/</span><input value={packageForm.package_source_dir} onChange={(event) => setPackageForm({ ...packageForm, package_source_dir: event.target.value })} /></label><label className="pubhub-field"><span>旧位置三件套目录，只读</span><input value={packageForm.package_copy_fallback_dir} onChange={(event) => setPackageForm({ ...packageForm, package_copy_fallback_dir: event.target.value })} /></label><button className="primary" onClick={savePackages}>保存发布包设置</button><p className="pubhub-muted">扫描与导入只读取来源文件，工作台只新建或更新本地草稿任务。</p></div>}
    <div className="pubhub-card pubhub-table-card"><div className="pubhub-card-title pubhub-pad">业务线规则</div><div className="pubhub-table-scroll"><table><thead><tr><th>业务线</th><th>发布前必须</th><th>素材限制</th></tr></thead><tbody><tr><td><BusinessTag id="ai_media" /></td><td>人工审核</td><td>同业务线素材</td></tr><tr><td><BusinessTag id="trade" /></td><td>英文 B2B 内容审核 + 人工审核</td><td>拒绝短剧哈希</td></tr><tr><td><BusinessTag id="drama" /></td><td>人工审核</td><td>入库即登记全局黑名单</td></tr></tbody></table></div></div>
    <div className="pubhub-card"><div className="pubhub-card-title">通知与访问</div><label className="pubhub-switch"><input type="checkbox" checked={notificationForm.enabled} onChange={(event) => setNotificationForm({ ...notificationForm, enabled: event.target.checked })} /><span />飞书群机器人，默认关闭</label><label className="pubhub-field"><span>Webhook <small>{notificationApi.data?.configured ? '已存钥匙串，留空保持' : '尚未配置'}</small></span><input type="password" autoComplete="off" value={notificationForm.webhook} onChange={(event) => setNotificationForm({ ...notificationForm, webhook: event.target.value })} placeholder="仅本次提交，页面不会回显" /></label><label className="pubhub-field"><span>签名密钥，可选 <small>{notificationApi.data?.signing_configured ? '已存钥匙串，留空保持' : '未配置'}</small></span><input type="password" autoComplete="off" value={notificationForm.signing_secret} onChange={(event) => setNotificationForm({ ...notificationForm, signing_secret: event.target.value })} /></label><button onClick={saveNotification}>保存通知设置</button><div className="pubhub-setting-row"><span>访问口令</span><strong>已生成于 data/config.local.json</strong></div><div className="pubhub-setting-row"><span>监听地址</span><strong>127.0.0.1:3300，仅本机</strong></div><div className="pubhub-setting-row"><span>演示数据</span><strong>默认隐藏，可在设置与账号中整体显示</strong></div>{notice && <span className="pubhub-notice">{notice}</span>}</div>
  </div>;
}


export function SettingsAccountsPage({ route, demo, setDemo, ...props }: any) { return <><div className="pubhub-section-tabs"><a className={route.subTab === 'accounts' ? 'on' : ''} href={routeHash('settings-accounts', props.basePath)}>账号与登录态</a><a className={route.subTab === 'automation' ? 'on' : ''} href={routeHash('settings-accounts', props.basePath, { tab: 'automation' })}>自动化与目录</a></div><div className="pubhub-card pubhub-demo-setting"><label className="pubhub-switch"><input type="checkbox" checked={demo} onChange={(event) => setDemo(event.target.checked)} /><span />显示演示数据</label></div>{route.subTab === 'automation' ? <Settings {...props} /> : <Accounts {...props} demo={demo} />}</>; }
