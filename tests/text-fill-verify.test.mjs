import test from 'node:test';
import assert from 'node:assert/strict';
import { installChromeShim, createFakeChromeClient, withChromeClient } from '../server/browser/shim.mjs';
installChromeShim();
const { wrapTextAdapter, compareText } = await import('../server/browser/adapters/text-verify.mjs');
import { scanFinalPublishClicks } from '../server/browser/vendor-guard.mjs';

for (const [name, refill] of [['抖音', true], ['小红书', true], ['视频号', true], ['YouTube', false]]) {
  for (const [label, reads, expectedFailure] of [
    ['一致', ['正文', '正文'], false],
    ['首次为空', ['', '正文', '正文'], !refill],
    ['始终为空', ['', ''], true],
    ['上传后清空', ['正文', ''], true],
  ]) test(`${name} ${label}`, async () => {
    const logs = [], notes = [], failures = [];
    let after = 0;
    const vendor = { async fill() {}, async afterUpload() { after++; } };
    const adapter = wrapTextAdapter(vendor, { name, box: 'document.querySelector(".editor")', field: 'body', refill });
    const client = createFakeChromeClient({ 'debugger.sendCommand': async (_target, method, params = {}) => {
      if (method === 'Runtime.evaluate') return { result: { value: String(params.expression).includes('?.innerText ?? null') ? reads.shift() : true } };
      return {};
    } });
    const ctx = { tabId: 1, p: { body: '正文' }, log: x => logs.push(x), note: x => notes.push(x), fail: x => failures.push(x), withFocus: async fn => fn() };
    await withChromeClient(client, async () => { await adapter.fill(ctx); if (!failures.length) await adapter.afterUpload(ctx); });
    assert.equal(!!failures.length, expectedFailure);
    if (expectedFailure) assert.match(failures[0], /正文未填入/);
    else { assert.ok(logs.some(x => x.includes('已回读确认'))); assert.equal(after, 1); }
  });
}
test('话题块和缺失话题只影响提示', () => {
  assert.deepEqual(compareText('正文\n#话题#', '正文', ['话题']), { status: 'match', matches: true, missing: [] });
  assert.deepEqual(compareText('正文', '正文', ['话题']), { status: 'match', matches: true, missing: ['话题'] });
  assert.equal(compareText('正文丢字', '正文', ['话题']).matches, false);
});
test('新包装层纳入静态扫描', () => assert.deepEqual(scanFinalPublishClicks(), []));

test('只剔除带井号的话题，普通同名文字保留', () => {
  assert.equal(compareText('AI剪辑 是正文 #AI剪辑#Claude  ', 'AI剪辑 是正文', ['AI剪辑', 'Claude']).matches, true);
  assert.equal(compareText('是正文 #AI剪辑', 'AI剪辑 是正文', ['AI剪辑']).matches, false);
  assert.deepEqual(compareText('AI剪辑 是正文', 'AI剪辑 是正文', ['AI剪辑']).missing, ['AI剪辑']);
});

test('话题块连写、空格及缺失话题在包装层只提示', async () => {
  for (const [actual, missing] of [['正文\n#AI剪辑 #Claude  ', false], ['正文\n#AI剪辑#Claude  ', false], ['正文\n#AI剪辑  ', true]]) {
    const notes = [], failures = [];
    const adapter = wrapTextAdapter({ async fill() {} }, { name: '测试', box: 'document.querySelector(".editor")', field: 'body', topics: true });
    const client = createFakeChromeClient({ 'debugger.sendCommand': async () => ({ result: { value: actual } }) });
    const ctx = { tabId: 1, p: { body: '正文', topics: ['AI剪辑', 'Claude'] }, log() {}, note: x => notes.push(x), fail: x => failures.push(x), withFocus: async fn => fn() };
    await withChromeClient(client, () => adapter.fill(ctx));
    assert.deepEqual(failures, []);
    assert.equal(notes.some(x => x.includes('话题未确认')), missing);
  }
});
