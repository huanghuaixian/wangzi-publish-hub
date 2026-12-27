import test from 'node:test';
import assert from 'node:assert/strict';
import { enableXhsOriginal } from '../server/browser/fill.mjs';

function fakeSession(initial, success = true) {
  let checked = initial;
  const events = [];
  return { events, client: { debugger: { async sendCommand(target, method, params) { events.push({ target, method, ...params }); if (params.type === 'mouseReleased' && success) checked = true; } } },
    async focus() {}, async evaluate(_id, expression) {
      if (expression.includes('scrollIntoView')) return { x: 30, y: 40 };
      if (expression.includes('return input?')) return checked === null ? null : { checked };
      return checked;
    } };
}

test('小红书原创声明只在关闭时点击并验证状态', async () => {
  const session = fakeSession(false);
  await enableXhsOriginal(session, 7);
  assert.deepEqual(session.events.map(e => e.type), ['mousePressed', 'mouseReleased']);
  assert.ok(session.events.every(e => e.target.tabId === 7 && e.x === 30 && e.y === 40));
  const already = fakeSession(true);
  await enableXhsOriginal(already, 7);
  assert.equal(already.events.length, 0);
});

test('原创声明缺失或未生效时停止填写', async () => {
  await assert.rejects(enableXhsOriginal(fakeSession(null), 7), /找不到唯一可见/);
  await assert.rejects(enableXhsOriginal(fakeSession(false, false), 7, { originalTimeoutMs: 1, sleep: async () => {} }), /未生效/);
});
