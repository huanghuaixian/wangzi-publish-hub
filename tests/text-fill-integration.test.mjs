import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { openDatabase } from '../server/db.mjs';
import { approvalHashForJob } from '../server/publishing.mjs';
import { fillApprovedJob, resetBrowserLocksForTests } from '../server/browser/fill.mjs';
import { loadAdapter } from '../server/browser/adapters.mjs';
import { createFakeChromeClient, withChromeClient, installChromeShim } from '../server/browser/shim.mjs';
import { scanFinalPublishClicks, CUSTOM_ADAPTER_ROOT, VENDOR_ROOT } from '../server/browser/vendor-guard.mjs';
installChromeShim();
function database(t, prefix = 'publish-hub-p5-') {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  const db = openDatabase(resolve(dir, 'test.sqlite3'));
  t.after(() => db.close());
  return { db, dir };
}

function digest(value) { return createHash('sha256').update(value).digest('hex'); }

function browserFixture(t, platform, overrides = {}) {
  const { db, dir } = database(t, `p5-${platform}-`);
  const accountId = `ai-${platform}-p5`;
  const remoteId = platform === 'youtube' ? 'UC-p5' : platform === 'facebook' ? '123456' : '@p5';
  db.prepare(`INSERT INTO accounts (id,business_id,platform,handle,remote_id,driver,status,login_required,demo)
    VALUES (?,'ai_media',?,?,?,'browser','configured',0,0)`).run(accountId, platform, `${platform}测试号`, remoteId);
  const video = resolve(dir, `${platform}.mp4`);
  writeFileSync(video, 'p5-offline-video');
  const sha256 = digest('p5-offline-video');
  const assetId = Number(db.prepare(`INSERT INTO assets
    (business_id,sha256,path,title,duration,width,height,fps,vcodec,acodec,size,faststart,demo)
    VALUES ('ai_media',?,?,?,10,1080,1920,30,'h264','aac',16,1,0)`).run(sha256, video, `${platform}素材`).lastInsertRowid);
  const projectId = `P5-${platform}-${Math.random().toString(16).slice(2, 8)}`;
  db.prepare("INSERT INTO projects (id,business_id,asset_id,title,video_copy,demo) VALUES (?,'ai_media',?,?,?,0)")
    .run(projectId, assetId, `${platform}标题`, '视频事实');
  const copy = {
    douyin: { title: '标题', body: '正文', topics: [], human_reviewed: true },
    xhs: { title: '标题', body: '正文', topics: [], human_reviewed: true },
    channels: { title: '标题', shortTitle: '标题', body: '正文', topics: [], human_reviewed: true },
    youtube: { title: '离线 YouTube 标题', desc: '离线说明', tags: ['测试'], madeForKids: false, visibility: 'private', human_reviewed: true },
    x: { text: '离线 X 正文', human_reviewed: true },
    facebook: { body: '离线 Facebook 正文', human_reviewed: true },
    instagram: { caption: '离线 Instagram 配文', hashtags: ['测试'], human_reviewed: true },
  }[platform];
  Object.assign(copy, overrides.copy || {});
  const jobId = Number(db.prepare(`INSERT INTO jobs (project_id,account_id,asset_id,copy_json,state,approval_hash,demo)
    VALUES (?,?,?,?,?,NULL,0)`).run(projectId, accountId, assetId, JSON.stringify(copy), overrides.state || 'approved').lastInsertRowid);
  if ((overrides.state || 'approved') === 'approved') db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(approvalHashForJob(db, jobId), jobId);
  return { db, dir, accountId, remoteId, assetId, projectId, jobId, video, sha256, copy };
}

for (const platform of ['douyin', 'xhs', 'channels', 'youtube']) {
  for (const scenario of ['match', 'missing', 'mismatch']) test(`${platform} 真实包装层 ${scenario}`, async t => {
    resetBrowserLocksForTests();
    const item = browserFixture(t, platform);
    const expected = platform === 'youtube' ? item.copy.desc : item.copy.body;
    const events = [];
    const client = createFakeChromeClient({ 'debugger.sendCommand': async (_target, method, params = {}) => {
      if (method === 'Runtime.evaluate' && !params.returnByValue) return { result: { objectId: 'file' } };
      if (method === 'Runtime.evaluate') {
        const expression = String(params.expression || '');
        if (expression.includes('?.innerText ?? null')) {
          events.push('verify');
          const text = scenario === 'missing' ? null : scenario === 'mismatch' ? '错误正文' : expected;
          if (platform === 'channels') {
            const document = { querySelector: selector => selector === 'wujie-app' ? { shadowRoot: { querySelector: selector => selector === '.input-editor' && text !== null ? { innerText: text } : null } } : null };
            return { result: { value: runInNewContext(expression, { document }) } };
          }
          return { result: { value: text } };
        }
        if (expression.endsWith('.value')) return { result: { value: item.copy.title } };
        if (expression.includes("][0].innerText")) return { result: { value: item.copy.title } };
        if (expression.includes(".innerText.split('\\n').length")) return { result: { value: 1 } };
        return { result: { value: true } };
      }
      return {};
    } });
    const session = { open: async () => 1, evaluate: async (_tab, expression) => String(expression).includes('custom-switch-card') ? { checked: true } : true, run: async fn => withChromeClient(client, fn), focus: async () => {} };
    const adapter = await loadAdapter(platform);
    const originalVendor = platform === 'xhs' || platform === 'channels' ? (await import(`../vendor/maitian-publisher/lib/platforms/${platform}.js`)).default : null;
    const originalAfter = originalVendor?.afterUpload;
    if (originalVendor) originalVendor.afterUpload = async ctx => { events.push('cover'); return originalAfter(ctx); };
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = (fn, _ms, ...args) => timer(fn, 0, ...args);
    try {
      const options = { sessionFactory: async () => session, readIdentity: async () => ({ id: item.remoteId }), sha256File: async () => item.sha256, loadBjTime: async () => () => null, loadAdapter: async () => ({ ...adapter, links: null, listWorks: null }), sleep: async () => {}, uploadPollMs: 0 };
      if (scenario === 'mismatch') await assert.rejects(fillApprovedJob(item.db, item.jobId, options), /正文未填入/);
      else assert.equal((await fillApprovedJob(item.db, item.jobId, options)).state, 'filled');
      assert.equal(item.db.prepare('SELECT state FROM jobs WHERE id=?').get(item.jobId).state, scenario === 'mismatch' ? 'failed' : 'filled');
      if (scenario === 'missing') assert.ok(item.db.prepare("SELECT detail FROM logs WHERE detail LIKE '%无法回读正文%'").get());
      if (originalVendor && scenario !== 'mismatch') assert.ok(events.indexOf('cover') < events.lastIndexOf('verify'));
    } finally { globalThis.setTimeout = timer; if (originalVendor) originalVendor.afterUpload = originalAfter; }
  });
}

test('包装层注入最终按钮点击被静态扫描拦截', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'text-scan-'));
  cpSync(CUSTOM_ADAPTER_ROOT, dir, { recursive: true });
  const path = resolve(dir, 'text-verify.mjs');
  writeFileSync(path, readFileSync(path, 'utf8') + "\nbutton.click(); // 发布\n");
  assert.ok(scanFinalPublishClicks(VENDOR_ROOT, dir).some(row => row.file === 'text-verify.mjs'));
});
