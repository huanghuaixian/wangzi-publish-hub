import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../server/db.mjs';
import { loadAdapter } from '../server/browser/adapters.mjs';
import { PLATFORM_RULES, validatePlatformCopy } from '../server/browser/adapters/rules.mjs';
import { scanCustomAdapterFinalActions } from '../server/browser/vendor-guard.mjs';
import { createFakeChromeClient, withChromeClient } from '../server/browser/shim.mjs';
import { fillApprovedJob, resetBrowserLocksForTests, resolveCover } from '../server/browser/fill.mjs';
import { collectorRegistry, runRegisteredCollectors } from '../server/collectors/index.mjs';
import { aiMediaAutoPlatforms, copyRuleState, discoverVideoCopy, generatePlatformCopy, parseRuleFile, runChineseCheck, stripSrt, updateAiCopySettings } from '../server/ai/copy.mjs';
import { cleanEnv, runCodex, SOURCE_SHA256 } from '../server/ai/codex-runner.mjs';
import { approvalHashForJob, runPreflight, updateJobDraft } from '../server/publishing.mjs';
import { metricRows } from '../server/app.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NEW_PLATFORMS = ['tiktok', 'linkedin', 'threads', 'pinterest', 'wechat_mp', 'zhihu'];

test('知乎同步使用视频管理页和完整正文，过短正文不匹配', async () => {
  const adapter = await loadAdapter('zhihu');
  assert.match(adapter.listWorks.url, /creation\/zvideo$/);
  let expression = '';
  const client = createFakeChromeClient({ 'debugger.sendCommand': async (_target, method, params = {}) => {
    if (method === 'Runtime.evaluate') expression = params.expression;
    return { result: { value: null } };
  } });
  await withChromeClient(client, () => adapter.listWorks.collect(3, { body: '短正文' }));
  assert.equal(expression, '');
  await withChromeClient(client, () => adapter.listWorks.collect(3, { body: '完整正文'.repeat(12) }));
  assert.match(expression, /CreationManage-CreationCard/);
  assert.match(expression, /cards.length!==1/);
  assert.match(expression, /time:null/);
});

test('知乎封面比例兼容冒号与 x，上传流程仅确认封面', async () => {
  assert.equal(resolveCover({ copy: { cover_ratios: ['16x9'] }, cover_set: '{"16x9":"/tmp/cover.png"}' }, '16:9'), '/tmp/cover.png');
  await loadAdapter('zhihu');
  const { setCover } = await import('../server/browser/adapters/zhihu.mjs');
  const commands = [];
  const client = createFakeChromeClient({ 'debugger.sendCommand': async (_target, method, params = {}) => {
    commands.push({ method, params });
    if (method === 'Runtime.evaluate' && !params.returnByValue) return { result: { objectId: 'cover-input' } };
    if (method === 'Runtime.evaluate') {
      if (params.expression.includes('return {x:r.x')) return { result: { value: { x: 20, y: 30 } } };
      if (params.expression.startsWith("document.querySelector('.VideoUploadForm-image')")) return { result: { value: 'old-cover' } };
      return { result: { value: true } };
    }
    return {};
  } });
  await withChromeClient(client, () => setCover(7, '/tmp/cover.png'));
  assert.deepEqual(commands.find(c => c.method === 'DOM.setFileInputFiles').params.files, ['/tmp/cover.png']);
  assert.equal(commands.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased').length, 3);
  assert.ok(commands.some(c => c.params.expression?.includes('确认选择')));
});

test('知乎话题逐个选择并核对已关联的实体', async () => {
  await loadAdapter('zhihu');
  const { setTopics } = await import('../server/browser/adapters/zhihu.mjs');
  const calls = [];
  const client = createFakeChromeClient({ 'debugger.sendCommand': async (_target, method, params = {}) => {
    calls.push({ method, params });
    if (method === 'Runtime.evaluate') return { result: { value: params.expression.includes('return {x:r.x') ? { x: 20, y: 30 } : true } };
    return {};
  } });
  await withChromeClient(client, () => setTopics(9, ['人工智能', 'AI工具'], true));
  assert.deepEqual(calls.filter(c => c.method === 'Input.insertText').map(c => c.params.text), ['#人工智能', '#AI工具']);
  assert.equal(calls.filter(c => c.method === 'Input.dispatchMouseEvent' && c.params.type === 'mouseReleased').length, 2);
  assert.ok(calls.some(c => c.params.expression?.includes("a.length===2") && c.params.expression.includes('data-topic-id')));
});

function database(t, prefix = 'publish-hub-p4-') {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  const db = openDatabase(resolve(dir, 'test.sqlite3'));
  t.after(() => db.close());
  return { db, dir };
}

function hash(value) { return createHash('sha256').update(value).digest('hex'); }

function fixture(t, platform, state = 'approved') {
  const { db, dir } = database(t, `p4-${platform}-`);
  const business = ['wechat_mp', 'zhihu'].includes(platform) ? 'ai_media' : 'trade';
  const accountId = `${business}-${platform}-p4`;
  const remoteId = `${platform}-remote`;
  db.prepare(`INSERT INTO accounts (id,business_id,platform,handle,remote_id,driver,status,login_required,demo)
    VALUES (?,?,?,?,?,'browser','configured',0,0)`).run(accountId, business, platform, `${platform}测试`, remoteId);
  const video = resolve(dir, `${platform}.mp4`);
  writeFileSync(video, 'p4-offline-video');
  const digest = hash('p4-offline-video');
  const assetId = Number(db.prepare(`INSERT INTO assets
    (business_id,sha256,path,title,duration,width,height,fps,vcodec,acodec,size,faststart,demo)
    VALUES (?,?,?,?,10,1080,1920,30,'h264','aac',16,1,0)`).run(business, digest, video, `${platform}素材`).lastInsertRowid);
  const projectId = `P4-${platform}-${Math.random().toString(16).slice(2, 8)}`;
  db.prepare(`INSERT INTO projects (id,business_id,asset_id,title,video_copy,master_copy,demo) VALUES (?,?,?,?,?,'',0)`)
    .run(projectId, business, assetId, `${platform}标题`, '视频事实文案');
  const copy = {
    tiktok: { body: 'buyer tip', topics: ['factory'], english_reviewed: true, comparison_reviewed: true },
    linkedin: { body: 'buyer tip', link: '', english_reviewed: true, comparison_reviewed: true },
    threads: { body: 'buyer tip', topics: [], english_reviewed: true, comparison_reviewed: true },
    pinterest: { title: 'Buyer tip', body: 'buyer tip', link: '', board: 'Sourcing', english_reviewed: true, comparison_reviewed: true },
    wechat_mp: { title: '离线标题', summary: '摘要', body: '正文', human_reviewed: true },
    zhihu: { title: '离线标题', body: '简介', topics: ['测试'], human_reviewed: true },
  }[platform];
  const jobId = Number(db.prepare(`INSERT INTO jobs (project_id,account_id,asset_id,copy_json,state,approval_hash,demo)
    VALUES (?,?,?,?,?,NULL,0)`).run(projectId, accountId, assetId, JSON.stringify(copy), state).lastInsertRowid);
  if (state === 'approved') db.prepare('UPDATE jobs SET approval_hash=? WHERE id=?').run(approvalHashForJob(db, jobId), jobId);
  return { db, dir, business, accountId, remoteId, assetId, projectId, jobId, video, digest, copy };
}

function fakeCdpSession() {
  let tab = 0;
  const client = createFakeChromeClient({
    'debugger.sendCommand': async (_target, method, params) => {
      if (method === 'Runtime.evaluate' && !params?.returnByValue) return { result: { objectId: 'offline-file-input' } };
      if (method === 'Runtime.evaluate') {
        if (params.expression.includes('return {x:r.x')) return { result: { value: { x: 20, y: 30 } } };
        if (params.expression.includes('return el.value')) return { result: { value: '离线标题' } };
        if (params.expression.includes("?.innerText || ''")) return { result: { value: '简介' } };
        return { result: { value: true } };
      }
      return {};
    },
  });
  return {
    async open() { return ++tab; },
    async evaluate() { return true; },
    async run(action) { return withChromeClient(client, action); },
    async focus() {},
  };
}

test('6 个适配器接口完整，选择器集中且静态扫描无最终动作', async () => {
  assert.deepEqual(scanCustomAdapterFinalActions(), []);
  for (const platform of NEW_PLATFORMS) {
    const adapter = await loadAdapter(platform);
    assert.equal(typeof adapter.upload, 'string');
    assert.equal(typeof adapter.ready, 'string');
    assert.equal(typeof adapter.fill, 'function');
    assert.equal(typeof adapter.identity, 'string');
    assert.equal(typeof adapter.listWorks.collect, 'function');
    const source = readFileSync(resolve(ROOT, `server/browser/adapters/${platform}.mjs`), 'utf8');
    assert.match(source, /export const SELECTORS/);
    assert.match(source, /未经真实页面验证/);
  }
  const copied = mkdtempSync(resolve(tmpdir(), 'p4-adapter-scan-'));
  cpSync(resolve(ROOT, 'server/browser/adapters'), copied, { recursive: true });
  const target = resolve(copied, 'wechat_mp.mjs');
  writeFileSync(target, `${readFileSync(target, 'utf8')}\nbutton.click(); // 保存为草稿\n`);
  assert.equal(scanCustomAdapterFinalActions(copied).length, 1);
});

test('6 个新平台在假 CDP 下只填写并进入 filled', async (t) => {
  resetBrowserLocksForTests();
  for (const platform of NEW_PLATFORMS) {
    const item = fixture(t, platform);
    const real = await loadAdapter(platform);
    const result = await fillApprovedJob(item.db, item.jobId, {
      sessionFactory: async () => fakeCdpSession(), readIdentity: async () => ({ id: item.remoteId }),
      sha256File: async () => item.digest, loadBjTime: async () => () => null, sleep: async () => {},
      loadAdapter: async () => ({ ...real, listWorks: null, links: null }),
    });
    assert.equal(result.state, 'filled', platform);
    assert.equal(item.db.prepare('SELECT state FROM jobs WHERE id=?').get(item.jobId).state, 'filled');
  }
});

test('知乎上传完成前不填写标题和简介', async (t) => {
  const item = fixture(t, 'zhihu');
  const real = await loadAdapter('zhihu');
  const session = fakeCdpSession();
  const events = [];
  let checks = 0;
  session.evaluate = async (_tab, expression) => {
    if (expression === real.uploadDone) { events.push('检查上传'); return ++checks >= 3; }
    return true;
  };
  await fillApprovedJob(item.db, item.jobId, {
    sessionFactory: async () => session, readIdentity: async () => ({ id: item.remoteId }),
    sha256File: async () => item.digest, loadBjTime: async () => () => null,
    sleep: async () => {}, uploadPollMs: 0,
    loadAdapter: async () => ({ ...real, listWorks: null, links: null,
      fill: async () => events.push('上传视频'), afterUpload: async () => events.push('填写文案') }),
  });
  assert.deepEqual(events, ['上传视频', '检查上传', '检查上传', '检查上传', '填写文案']);
});

test('新平台身份不符与远程同名都会失败', async (t) => {
  const mismatch = fixture(t, 'tiktok');
  await assert.rejects(fillApprovedJob(mismatch.db, mismatch.jobId, {
    sessionFactory: async () => fakeCdpSession(), readIdentity: async () => ({ id: 'other' }), sha256File: async () => mismatch.digest,
  }), /账号身份不符/);
  const duplicate = fixture(t, 'linkedin');
  await assert.rejects(fillApprovedJob(duplicate.db, duplicate.jobId, {
    sessionFactory: async () => ({ ...fakeCdpSession(), run: async (action) => action() }), readIdentity: async () => ({ id: duplicate.remoteId }), sha256File: async () => duplicate.digest,
    loadAdapter: async () => ({ upload: 'https://offline.invalid', ready: 'true', fill: async () => {}, listWorks: { url: 'https://offline.invalid/list', ready: 'true', collect: async () => ({ id: 'same' }) } }),
  }), /平台已有同名作品/);
});

test('字段边界、外贸链接白名单与短剧哈希隔离', () => {
  const valid = {
    tiktok: { body: 'x'.repeat(2200), topics: [] }, linkedin: { body: 'x'.repeat(3000), link: 'https://shop.example.com/a' },
    threads: { body: 'x'.repeat(500), topics: [] }, pinterest: { title: 'x'.repeat(100), body: 'x'.repeat(500), link: 'https://example.com/a', board: 'B' },
    wechat_mp: { title: '测'.repeat(64), summary: '测'.repeat(120), body: '' }, zhihu: { title: '测'.repeat(100), body: '测'.repeat(2000), topics: ['1', '2', '3', '4', '5'] },
  };
  for (const [platform, copy] of Object.entries(valid)) {
    const options = { domains: ['example.com'] };
    assert.deepEqual(validatePlatformCopy(platform, copy, options).errors, [], platform);
    const rule = PLATFORM_RULES[platform];
    const limited = Object.entries(rule.fields).find(([, field]) => field.max);
    const invalid = structuredClone(copy);
    invalid[limited[0]] = '测'.repeat(limited[1].max + 1);
    assert.ok(validatePlatformCopy(platform, invalid, options).errors.length > 0, platform);
  }
  assert.match(validatePlatformCopy('linkedin', { body: 'x', link: 'https://evil.invalid' }, { domains: ['example.com'] }).errors.join(), /白名单/);
  assert.match(validatePlatformCopy('pinterest', { title: 'x', body: '', board: 'b', link: 'https://evil.invalid' }, { domains: ['example.com'] }).errors.join(), /白名单/);
  const db = openDatabase(':memory:');
  db.prepare("INSERT INTO accounts(id,business_id,platform,handle,driver,status,demo) VALUES('trade-p4','trade','tiktok','x','browser','configured',0)").run();
  db.prepare("INSERT INTO assets(business_id,sha256,path,title,demo) VALUES('drama','blocked-p4','/tmp/fake','d',0)").run();
  const drama = db.prepare("SELECT id FROM assets WHERE sha256='blocked-p4'").get().id;
  db.prepare("INSERT INTO projects(id,business_id,asset_id,title,demo) VALUES('P4-BLOCK','trade',NULL,'x',0)").run();
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare("UPDATE assets SET business_id='trade' WHERE id=?").run(drama);
  db.exec('PRAGMA foreign_keys = ON');
  assert.throws(() => db.prepare("INSERT INTO jobs(project_id,account_id,asset_id,state,demo) VALUES('P4-BLOCK','trade-p4',?,'draft',0)").run(drama), /短剧黑名单/);
  db.close();
});

test('6 个网页采集器写样本，缺字段为 NULL，曝光平台 raw 标注口径', async (t) => {
  for (const platform of NEW_PLATFORMS) {
    const item = fixture(t, platform, 'published');
    const postId = Number(item.db.prepare(`INSERT INTO posts (job_id,project_id,account_id,platform,remote_id,state,title_snapshot,demo)
      VALUES (?,?,?,?,?,'published',?,0)`).run(item.jobId, item.projectId, item.accountId, platform, `${platform}-post`, platform === 'pinterest' ? item.copy.title : item.copy.body || item.copy.title).lastInsertRowid);
    const rendered = { loggedIn: true, followers: '12', rows: [{ id: `${platform}-post`, title: platform === 'pinterest' ? item.copy.title : item.copy.body || item.copy.title, views: '100', likes: null, comments: '2', shares: null, saves: '3', raw: ['linkedin', 'pinterest'].includes(platform) ? { metric_kind: 'impressions', impressions: '100' } : { rendered: true } }] };
    const result = await runRegisteredCollectors(item.db, { type: 'account', value: item.accountId }, { browserSessionFactory: async () => ({ open: async () => 1, evaluate: async () => rendered }), sleep: async () => {}, random: () => 0, now: new Date('2026-11-25T00:00:00Z') });
    assert.equal(result[0].status, 'completed', platform);
    const sample = item.db.prepare('SELECT * FROM metric_samples WHERE post_id=?').get(postId);
    assert.equal(sample.views, 100);
    assert.equal(sample.likes, null);
    assert.equal(sample.shares, null);
    if (['linkedin', 'pinterest'].includes(platform)) assert.equal(JSON.parse(sample.raw).metric_kind, 'impressions');
  }
  assert.ok(NEW_PLATFORMS.every((platform) => collectorRegistry.has(platform)));
  const loggedOut = fixture(t, 'threads', 'published');
  const skipped = await runRegisteredCollectors(loggedOut.db, { type: 'account', value: loggedOut.accountId }, { browserSessionFactory: async () => ({ open: async () => 1, evaluate: async () => ({ loggedIn: false }) }), sleep: async () => {}, random: () => 0 });
  assert.equal(skipped[0].message, '需登录');
});

test('分组对比默认排除曝光口径，开关后才纳入', (t) => {
  const { db } = database(t, 'p4-impressions-');
  for (const [platform, raw] of [['tiktok', '{}'], ['linkedin', '{"metric_kind":"impressions"}']]) {
    const accountId = `metric-${platform}`;
    db.prepare("INSERT INTO accounts(id,business_id,platform,handle,driver,status,demo) VALUES(?,'trade',?,?,'browser','configured',0)").run(accountId, platform, platform);
    const projectId = `METRIC-${platform}`;
    db.prepare("INSERT INTO projects(id,business_id,title,planned_at,demo) VALUES(?,'trade',?,'2026-11-24T10:00:00Z',0)").run(projectId, platform);
    const postId = Number(db.prepare("INSERT INTO posts(project_id,account_id,platform,remote_id,published_at,state,title_snapshot,demo) VALUES(?,?,?,?,?,'published',?,0)")
      .run(projectId, accountId, platform, `${platform}-1`, '2026-11-24T10:00:00Z', platform).lastInsertRowid);
    db.prepare("INSERT INTO metric_samples(post_id,ts,views,likes,comments,shares,saves,raw,trigger,demo) VALUES(?,'2026-11-25T10:00:00Z',100,1,1,1,NULL,?,'manual',0)").run(postId, raw);
  }
  const base = metricRows(db, new URL('http://local/api/metrics?days=0'));
  assert.equal(base.rows.find((row) => row.platform === 'linkedin').metric_kind, 'impressions');
  assert.equal(base.groupings.time[0].video_count, 1);
  const included = metricRows(db, new URL('http://local/api/metrics?days=0&include_impressions=1'));
  assert.equal(included.groupings.time[0].video_count, 2);
});

test('视频文案自动读取与 SRT 去序号时间轴', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'p4-copy-'));
  const video = resolve(dir, 'demo.mp4');
  writeFileSync(video, 'video');
  writeFileSync(resolve(dir, 'demo.srt'), '1\n00:00:00,000 --> 00:00:01,000\n第一句\n\n2\n00:00:01,000 --> 00:00:02,000\n第二句\n');
  const found = discoverVideoCopy(video);
  assert.equal(found.source, 'demo.srt');
  assert.equal(found.text, '第一句\n第二句');
  assert.equal(stripSrt('1\n00:00:00 --> 00:00:01\nhello'), 'hello');
});

test('AI 规则缺失、draft、disabled 与空视频文案均禁止生成', async (t) => {
  const { db, dir } = database(t, 'p4-rules-');
  const ruleRoot = resolve(dir, 'rules');
  assert.equal(copyRuleState('trade', { ruleRoot }).status, 'missing');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(ruleRoot);
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nbusiness: trade\nstatus: draft\n---\n# rule\n');
  assert.equal(copyRuleState('trade', { ruleRoot }).enabled, false);
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nbusiness: trade\nstatus: disabled\n---\n# rule\n');
  assert.match(copyRuleState('trade', { ruleRoot }).message, /不在工作台/);
  db.prepare("UPDATE settings SET value=? WHERE key='ai_copy'").run(JSON.stringify({ enabled: true, model: 'gpt-5.6-sol', reasoning: 'low' }));
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nbusiness: trade\nstatus: confirmed\nreview_ref: ~/p4-missing-reference.md\n---\n# rule\n');
  await assert.rejects(generatePlatformCopy(db, { businessId: 'trade', videoCopy: 'fact', platforms: ['tiktok'] }, { ruleRoot, runCodex: async () => { throw new Error('不应调用'); } }), /读不到规则引用/);
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nbusiness: trade\nstatus: confirmed\n---\n# rule\n');
  await assert.rejects(generatePlatformCopy(db, { businessId: 'trade', videoCopy: '', platforms: ['tiktok'] }, { ruleRoot, runCodex: async () => { throw new Error('不应调用'); } }), /视频文案为空/);
  await assert.rejects(generatePlatformCopy(db, { businessId: 'trade', videoCopy: 'see /Users/private/file', platforms: ['tiktok'] }, { ruleRoot, runCodex: async () => { throw new Error('不应调用'); } }), /本地路径/);
});

function aiMediaResult(count = 3) {
  return {
    title_candidates: Array.from({ length: count }, (_, index) => ({ title: `标题${index + 1}`, search_term: `搜索词${index + 1}` })),
    description: '简介正文',
    tags: ['标签一', '标签二', '标签三'],
  };
}

test('第二轮规则字段按 rule、voice、audience 顺序引用，公众号追加专用引用', async (t) => {
  const { db, dir } = database(t, 'p4-round2-refs-');
  const ruleRoot = resolve(dir, 'rules');
  const fakeHome = resolve(dir, 'home');
  mkdirSync(ruleRoot);
  mkdirSync(resolve(fakeHome, 'refs'), { recursive: true });
  for (const [name, content] of [['rule.md', 'RULE_REFERENCE'], ['voice.md', 'VOICE_REFERENCE'], ['audience.md', 'AUDIENCE_REFERENCE'], ['review.md', 'REVIEW_REFERENCE'], ['wechat.md', 'WECHAT_REFERENCE']]) {
    writeFileSync(resolve(fakeHome, 'refs', name), content);
  }
  const header = `---
rule_refs:
  - ~/refs/rule.md
voice_refs: [~/refs/voice.md]
audience_refs:
  - ~/refs/audience.md
review_ref: ~/refs/review.md
check_script:
wechat_mp_refs:
  - ~/refs/wechat.md
also_output_zh: false
status: confirmed
---
ROUND2_RULE_BODY
`;
  writeFileSync(resolve(ruleRoot, 'ai_media.md'), header);
  const parsed = parseRuleFile(header);
  assert.deepEqual(parsed.meta.rule_refs, ['~/refs/rule.md']);
  assert.deepEqual(parsed.meta.voice_refs, ['~/refs/voice.md']);
  assert.deepEqual(parsed.meta.audience_refs, ['~/refs/audience.md']);
  assert.equal(parsed.meta.review_ref, '~/refs/review.md');
  assert.equal(parsed.meta.check_script, null);
  db.prepare("UPDATE settings SET value=? WHERE key='ai_copy'").run(JSON.stringify({ enabled: true, model: 'offline-model', reasoning: 'low' }));
  const fakeSubprocess = {};
  await generatePlatformCopy(db, { businessId: 'ai_media', videoCopy: '视频事实', platforms: ['wechat_mp'] }, {
    ruleRoot, homeDir: fakeHome,
    runCodex: async (input) => runCodex({ ...input, spawnProcess: (command, args) => {
      fakeSubprocess.command = command;
      fakeSubprocess.args = args;
      return fakeCodexProcess(fakeSubprocess, 'success', { wechat_mp: aiMediaResult() });
    } }),
  });
  const prompt = fakeSubprocess.stdin;
  const markers = ['RULE_REFERENCE', 'VOICE_REFERENCE', 'AUDIENCE_REFERENCE', 'REVIEW_REFERENCE', 'WECHAT_REFERENCE', 'ROUND2_RULE_BODY', '[平台限制]', '[视频文案]'];
  for (let index = 1; index < markers.length; index += 1) assert.ok(prompt.indexOf(markers[index - 1]) < prompt.indexOf(markers[index]), `${markers[index - 1]} 应先于 ${markers[index]}`);
  assert.match(prompt, /\[引用文件来源：~\/refs\/rule\.md\]/);
  assert.doesNotMatch(prompt, new RegExp(fakeHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('第二轮引用缺失明示配置路径，提示词超 120000 字符时停止且不截断', async (t) => {
  const { db, dir } = database(t, 'p4-round2-limit-');
  const ruleRoot = resolve(dir, 'rules');
  const fakeHome = resolve(dir, 'home');
  mkdirSync(ruleRoot);
  mkdirSync(resolve(fakeHome, 'refs'), { recursive: true });
  db.prepare("UPDATE settings SET value=? WHERE key='ai_copy'").run(JSON.stringify({ enabled: true, model: 'offline-model', reasoning: 'low' }));
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nrule_refs:\n  - ~/refs/missing.md\nvoice_refs: []\naudience_refs: []\nreview_ref:\ncheck_script:\nwechat_mp_refs: []\nalso_output_zh: true\nstatus: confirmed\n---\nRULE\n');
  await assert.rejects(generatePlatformCopy(db, { businessId: 'trade', videoCopy: 'fact', platforms: ['instagram'] }, { ruleRoot, homeDir: fakeHome, runCodex: async () => { throw new Error('不应调用'); } }), /~\/refs\/missing\.md/);
  writeFileSync(resolve(fakeHome, 'refs', 'long.md'), '长'.repeat(120_001));
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nrule_refs:\n  - ~/refs/long.md\nvoice_refs: []\naudience_refs: []\nreview_ref:\ncheck_script:\nwechat_mp_refs: []\nalso_output_zh: true\nstatus: confirmed\n---\nRULE\n');
  await assert.rejects(generatePlatformCopy(db, { businessId: 'trade', videoCopy: 'fact', platforms: ['instagram'] }, { ruleRoot, homeDir: fakeHome, runCodex: async () => { throw new Error('不应调用'); } }), /超过 120000 字符/);
});

function fakeCheckProcess(capture, mode, output = '') {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.end = (chunk) => {
    capture.stdin = String(chunk || '');
    if (mode === 'timeout') return;
    queueMicrotask(() => {
      if (output) child.stdout.write(output);
      child.stdout.end();
      child.emit('close', mode === 'pass' ? 0 : mode === 'revision' ? 1 : 2);
    });
  };
  child.kill = (signal) => { capture.killed = signal; };
  return child;
}

test('check_script 只从 stdin 收中文字段，并覆盖通过、需修改、超时和不存在', async () => {
  const script = { configured: '~/checks/check.py', path: '/offline/check.py' };
  const passCapture = {};
  const passed = await runChineseCheck('中文标题', script, { exists: () => true, spawnProcess: (command, args) => { passCapture.command = command; passCapture.args = args; return fakeCheckProcess(passCapture, 'pass'); } });
  assert.equal(passed.status, 'pass');
  assert.equal(passCapture.stdin, '中文标题');
  assert.deepEqual(passCapture.args, ['-I', '/offline/check.py', '-']);
  const revisionCapture = {};
  const revision = await runChineseCheck('需要润色', script, { exists: () => true, spawnProcess: () => fakeCheckProcess(revisionCapture, 'revision', '需要修改：去掉套话\n第二项') });
  assert.equal(revision.status, 'needs_revision');
  assert.deepEqual(revision.items, ['需要修改：去掉套话', '第二项']);
  const timeoutCapture = {};
  const timedOut = await runChineseCheck('超时字段', script, { exists: () => true, timeout: 5, spawnProcess: () => fakeCheckProcess(timeoutCapture, 'timeout') });
  assert.equal(timedOut.status, 'not_run');
  assert.match(timedOut.message, /超时/);
  assert.equal(timeoutCapture.killed, 'SIGKILL');
  const missing = await runChineseCheck('字段', script, { exists: () => false });
  assert.equal(missing.status, 'not_run');
  assert.match(missing.message, /检查未运行/);
});

test('AI 自媒体标题不足三条判失败，未选候选不能过预检，人工确认写日志', async (t) => {
  const item = fixture(t, 'zhihu', 'draft');
  const ruleRoot = resolve(item.dir, 'rules');
  mkdirSync(ruleRoot);
  writeFileSync(resolve(ruleRoot, 'ai_media.md'), '---\nrule_refs: []\nvoice_refs: []\naudience_refs: []\nreview_ref:\ncheck_script:\nwechat_mp_refs: []\nalso_output_zh: false\nstatus: confirmed\n---\nRULE\n');
  item.db.prepare("UPDATE settings SET value=? WHERE key='ai_copy'").run(JSON.stringify({ enabled: true, model: 'offline-model', reasoning: 'low' }));
  const generated = await generatePlatformCopy(item.db, { businessId: 'ai_media', projectId: item.projectId, videoCopy: '中文事实', platforms: ['zhihu'] }, { ruleRoot, runCodex: async () => ({ result: { zhihu: aiMediaResult(2) } }) });
  assert.match(generated.validation.zhihu.errors.join('；'), /至少 3 条/);

  const candidates = aiMediaResult().title_candidates;
  const aiCopy = { ...item.copy, ai_generated: true, ai_title_candidates: candidates, ai_selected_title_index: null, ai_checks: { title_candidates: candidates.map(() => ({ status: 'pass' })), description: { status: 'pass' } } };
  updateJobDraft(item.db, item.jobId, { copy: aiCopy });
  const options = { exists: () => true, sha256File: async () => item.digest, probeVideo: () => ({ duration: 10, width: 1080, height: 1920, fps: 30, vcodec: 'h264', acodec: 'aac', size: 16, faststart: true }) };
  const unselected = await runPreflight(item.db, item.jobId, options);
  assert.equal(unselected.checks.find((check) => check.id === 'ai-title-selected').status, 'fail');

  updateJobDraft(item.db, item.jobId, { copy: { ...aiCopy, ai_selected_title_index: 0, ai_checks: { title_candidates: [{ status: 'needs_revision', message: '需要修改' }], description: { status: 'pass' } }, ai_check_confirmed: true } });
  const confirmed = await runPreflight(item.db, item.jobId, options);
  assert.equal(confirmed.checks.find((check) => check.id === 'ai-title-selected').status, 'pass');
  assert.equal(confirmed.checks.find((check) => check.id === 'ai-liveness-check').status, 'pass');
  assert.equal(item.db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action='ai.copy.check.manual-confirmation'").get().count, 1);
});

test('外贸 Meta 共用 caption 末尾标签数不等于 5 时标红，P5 已启用 B站与海外平台', async (t) => {
  const { db, dir } = database(t, 'p4-round2-trade-');
  const ruleRoot = resolve(dir, 'rules');
  mkdirSync(ruleRoot);
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nrule_refs: []\nvoice_refs: []\naudience_refs: []\nreview_ref:\ncheck_script:\nwechat_mp_refs: []\nalso_output_zh: true\nstatus: confirmed\n---\nRULE\n');
  db.prepare("UPDATE settings SET value=? WHERE key='ai_copy'").run(JSON.stringify({ enabled: true, model: 'offline-model', reasoning: 'low' }));
  const generated = await generatePlatformCopy(db, { businessId: 'trade', videoCopy: 'buyer fact', platforms: ['instagram'] }, { ruleRoot, runCodex: async () => ({ result: { instagram: { title: '', text: 'Body\nCTA\n\n#one #two #three #four', link: '', board: '', zh_text: '中文对照' } } }) });
  assert.match(generated.validation.instagram.errors.join('；'), /正好 5 个标签/);
  assert.equal(generated.platforms.instagram.text, 'Body\nCTA\n\n#one #two #three #four');
  assert.deepEqual(aiMediaAutoPlatforms().sort(), ['bilibili', 'channels', 'douyin', 'facebook', 'instagram', 'x', 'xhs', 'youtube', 'zhihu']);
  for (const file of ['PublishHub.tsx', ...['lib', 'components', 'pages'].flatMap(dir => readdirSync(resolve(ROOT, 'src', dir)).filter(name => /\.(tsx?|mjs)$/.test(name)).map(name => `${dir}/${name}`))]) assert.doesNotMatch(readFileSync(resolve(ROOT, 'src', file), 'utf8'), /B站暂不启用，见规则文件/);
});

function fakeCodexProcess(capture, mode = 'success', result = { ok: true }) {
  const child = new EventEmitter();
  child.pid = 987654;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const originalEnd = child.stdin.end.bind(child.stdin);
  child.stdin.end = (chunk) => {
    capture.stdin = String(chunk || '');
    originalEnd();
    if (mode === 'success') queueMicrotask(() => {
      child.stdout.write(`${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(result) } })}\n`);
      child.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1 } })}\n`);
      child.stdout.end();
      child.emit('close', 0);
    });
  };
  child.kill = (signal) => { capture.killed = signal; queueMicrotask(() => child.emit('close', null)); };
  return child;
}

test('runner 参数含全部加固项，环境无 API key，临时目录清理且来源哈希匹配', async () => {
  const capture = {};
  process.env.OPENAI_API_KEY = 'P4_FAKE_OPENAI_KEY';
  process.env.CODEX_API_KEY = 'P4_FAKE_CODEX_KEY';
  let taskDir;
  const response = await runCodex({ prompt: 'offline', schema: { type: 'object' }, runtime: tmpdir(), onProcess: ({ dir }) => { taskDir = dir; }, spawnProcess: (command, args, options) => { capture.command = command; capture.args = args; capture.env = options.env; return fakeCodexProcess(capture); } });
  delete process.env.OPENAI_API_KEY;
  delete process.env.CODEX_API_KEY;
  assert.deepEqual(response.result, { ok: true });
  for (const value of ['--ignore-user-config', '--strict-config', '--skip-git-repo-check', '--ephemeral', 'read-only', '--json', '--output-schema']) assert.ok(capture.args.includes(value), value);
  for (const value of ['forced_login_method="chatgpt"', 'web_search="disabled"', 'mcp_servers={}', 'features.shell_tool=false', 'features.plugins=false', 'features.multi_agent=false', 'features.browser_use=false']) assert.ok(capture.args.includes(value), value);
  assert.equal(capture.env.OPENAI_API_KEY, undefined);
  assert.equal(capture.env.CODEX_API_KEY, undefined);
  assert.equal(existsSync(taskDir), false);
  assert.match(SOURCE_SHA256, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(cleanEnv()).sort(), ['HOME', 'LANG', 'PATH', ...(process.env.TMPDIR ? ['TMPDIR'] : [])].sort());
});

test('runner 超时杀进程组、不重试并清理临时目录', async () => {
  const capture = {};
  let calls = 0;
  let taskDir;
  await assert.rejects(runCodex({ prompt: 'offline timeout', schema: { type: 'object' }, runtime: tmpdir(), timeout: 5, onProcess: ({ dir }) => { taskDir = dir; }, spawnProcess: () => { calls += 1; return fakeCodexProcess(capture, 'timeout'); } }), /timeout/);
  assert.equal(calls, 1);
  assert.equal(capture.killed, 'SIGKILL');
  assert.equal(existsSync(taskDir), false);
});

test('AI 输入无路径凭据，超限标红不截断，生成时 job 不变而保存后批准失效', async (t) => {
  const item = fixture(t, 'tiktok');
  const ruleRoot = resolve(item.dir, 'rules');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(ruleRoot);
  writeFileSync(resolve(ruleRoot, 'trade.md'), '---\nbusiness: trade\nstatus: confirmed\nlanguage: en\nalso_output_zh: true\n---\nUse only supplied facts.\n');
  writeFileSync(resolve(ruleRoot, 'ai_media.md'), '---\nbusiness: ai_media\nstatus: confirmed\n---\nOTHER_BUSINESS_SECRET_MARKER\n');
  item.db.prepare("UPDATE settings SET value=? WHERE key='ai_copy'").run(JSON.stringify({ enabled: true, model: 'gpt-5.6-sol', reasoning: 'low' }));
  let calls = 0;
  let received;
  const long = 'x'.repeat(2201);
  const generated = await generatePlatformCopy(item.db, { businessId: 'trade', projectId: item.projectId, videoCopy: 'Only one buyer fact.', masterCopy: '', platforms: ['tiktok'] }, { ruleRoot, runCodex: async (input) => { calls += 1; received = input; return { result: { tiktok: { title: '', body: long, summary: '', topics: [], link: '', board: '' }, zh_copy: '中文对照' } }; } });
  assert.equal(calls, 1);
  assert.doesNotMatch(received.prompt, /\/Users\/|localKey|P4_FAKE|OTHER_BUSINESS_SECRET_MARKER/);
  assert.equal(generated.platforms.tiktok.body.length, 2201);
  assert.ok(generated.validation.tiktok.errors.length > 0);
  assert.equal(item.db.prepare('SELECT state FROM jobs WHERE id=?').get(item.jobId).state, 'approved');
  assert.equal(item.db.prepare("SELECT COUNT(*) AS count FROM logs WHERE action='ai.copy.generate'").get().count, 1);
  const log = item.db.prepare("SELECT detail FROM logs WHERE action='ai.copy.generate'").get().detail;
  assert.doesNotMatch(log, /Only one buyer fact|xxxxxx/);
  updateJobDraft(item.db, item.jobId, { copy: { ...item.copy, body: generated.platforms.tiktok.body } });
  const changed = item.db.prepare('SELECT state,approval_hash FROM jobs WHERE id=?').get(item.jobId);
  assert.equal(changed.state, 'draft');
  assert.equal(changed.approval_hash, null);
});

test('开启 AI 文案时必须通过 Codex ChatGPT 登录检测', async (t) => {
  const { db } = database(t, 'p4-settings-');
  await assert.rejects(updateAiCopySettings(db, { enabled: true, model: 'gpt-5.6-sol', reasoning: 'low' }, { loginStatus: async () => ({ available: true, loggedIn: false }) }), /未登录/);
  const saved = await updateAiCopySettings(db, { enabled: true, model: 'gpt-5.6-sol', reasoning: 'low' }, { loginStatus: async () => ({ available: true, loggedIn: true }) });
  assert.equal(saved.enabled, true);
  assert.ok(saved.login_checked_at);
});
