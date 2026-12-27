import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { openDatabase } from '../server/db.mjs';
import { approvalHashForJob } from '../server/publishing.mjs';
import { fillApprovedJob, resetBrowserLocksForTests } from '../server/browser/fill.mjs';
import { loadAdapter } from '../server/browser/adapters.mjs';
import { createFakeChromeClient, withChromeClient, installChromeShim } from '../server/browser/shim.mjs';
installChromeShim();
const { normalizeXText } = await import('../server/browser/adapters/x.mjs');
import { scanFinalPublishClicks, CUSTOM_ADAPTER_ROOT, VENDOR_ROOT } from '../server/browser/vendor-guard.mjs';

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


test('X 文字规范化只忽略行间空白、零宽字符与 NBSP', () => {
  assert.equal(normalizeXText(' 甲\u00a0乙\n\n  丙\u200b '), normalizeXText('甲 乙\n丙'));
  assert.notEqual(normalizeXText('甲乙丙'), normalizeXText('甲丙'));
});

for (const [name, reads, failed, focusCount] of [
  ['首次一致', ['离线 X 正文', '离线 X 正文'], false, 1],
  ['重打一致', ['', '离线 X 正文', '离线 X 正文'], false, 2],
  ['两次为空', ['', ''], true, 2],
  ['上传后清空', ['离线 X 正文', ''], true, 1],
]) test(`X ${name}`, async (t) => {
  resetBrowserLocksForTests();
  const item = browserFixture(t, 'x');
  const events = [];
  let tab = 0;
  const client = createFakeChromeClient({
    'debugger.sendCommand': async (_target, method, params = {}) => {
      events.push([method, params]);
      if (method === 'Runtime.evaluate' && !params.returnByValue) return { result: { objectId: 'file' } };
      if (method === 'Runtime.evaluate') {
        if (String(params.expression).includes("?.innerText ?? null")) return { result: { value: reads.shift() } };
        return { result: { value: true } };
      }
      return {};
    },
  });
  const session = {
    async open() { return ++tab; }, async evaluate() { return true; },
    async run(action) { return withChromeClient(client, action); },
    async focus() { events.push(['focus']); }, async closeTab() {}, close() {},
  };
  const options = { sessionFactory: async () => session, readIdentity: async () => ({ id: item.remoteId }),
    loadAdapter: async () => { const adapter = await loadAdapter('x'); return { ...adapter, links: null }; },
    loadBjTime: async () => () => null, sleep: async () => {} };
  if (failed) await assert.rejects(fillApprovedJob(item.db, item.jobId, options), /X 正文未填入/);
  else assert.equal((await fillApprovedJob(item.db, item.jobId, options)).state, 'filled');
  const job = item.db.prepare('SELECT state, failure_reason FROM jobs WHERE id=?').get(item.jobId);
  assert.equal(job.state, failed ? 'failed' : 'filled');
  if (failed) assert.match(job.failure_reason, /X 正文未填入/);
  else assert.ok(item.db.prepare("SELECT detail FROM logs WHERE action='browser.fill.log'").all().some(row => row.detail.includes('已回读确认')));
  assert.equal(events.filter(([method]) => method === 'focus').length, focusCount);
  assert.ok(events.findIndex(([method]) => method === 'focus') < events.findIndex(([method]) => method === 'Input.insertText'));
  assert.equal(events.filter(([method, params]) => method === 'Input.dispatchKeyEvent' && params.key === 'Backspace' && params.type === 'rawKeyDown').length, focusCount - 1);
  assert.ok(events.every(([method, params]) => method !== 'Input.dispatchMouseEvent' && !String(params?.expression || '').includes('.click(')));
  assert.deepEqual(scanFinalPublishClicks(), []);
});

test('静态扫描覆盖 X 包装层的最终按钮点击', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'x-scan-'));
  cpSync(CUSTOM_ADAPTER_ROOT, dir, { recursive: true });
  const path = resolve(dir, 'x.mjs');
  writeFileSync(path, readFileSync(path, 'utf8') + "\nawait click(T, POST);\n");
  assert.ok(scanFinalPublishClicks(VENDOR_ROOT, dir).some(row => row.file === 'x.mjs'));
});
