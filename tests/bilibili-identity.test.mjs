import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { readIdentity } from '../server/browser/identity.mjs';

const home = 'https://member.bilibili.com/platform/home';

function readBilibiliIdentity({ cookie = '', elements = {}, url = home } = {}) {
  const document = {
    cookie,
    querySelector(selectors) {
      for (const selector of selectors.split(',')) {
        if (Object.hasOwn(elements, selector)) return { innerText: elements[selector] };
      }
      return null;
    },
  };
  const session = {
    evaluate: (_tabId, expression) => runInNewContext(expression, { document, location: new URL(url) }),
  };
  return readIdentity(session, 'bilibili', 1, { timeoutMs: 0 });
}

test('B站有 UID 和昵称时优先使用昵称', async () => {
  const identity = await readBilibiliIdentity({
    cookie: 'other=fixture; DedeUserID=123456; another=fixture',
    elements: { '.user-info': '账号区', '.user-name': ' 测试昵称 ' },
  });
  assert.deepEqual(identity, { id: '123456', name: '测试昵称' });
});

test('B站有 UID 且没有昵称元素时用 UID 生成名称', async () => {
  assert.deepEqual(await readBilibiliIdentity({ cookie: 'DedeUserID=123456' }), {
    id: '123456', name: 'B站 UID 123456',
  });
});

test('B站没有 UID 但有昵称时不返回身份', async () => {
  assert.equal(await readBilibiliIdentity({
    cookie: 'OtherDedeUserID=123456; other=DedeUserID=123456',
    elements: { '.user-name': '测试昵称' },
  }), null);
});

test('B站没有 UID 和昵称时不返回身份', async () => {
  assert.equal(await readBilibiliIdentity(), null);
});

test('B站昵称为空时沿用旧的账号区选择器', async () => {
  const identity = await readBilibiliIdentity({
    cookie: 'DedeUserID=123456',
    elements: { '.user-name': ' ', '[class*=user-info]': ' 旧版昵称 ' },
  });
  assert.deepEqual(identity, { id: '123456', name: '旧版昵称' });
});

test('B站 UID 必须是完整的数字 cookie 值', async () => {
  for (const cookie of ['DedeUserID=', 'DedeUserID=123abc']) {
    assert.equal(await readBilibiliIdentity({ cookie }), null);
  }
});

test('B站登录页即使保留 UID 也不返回身份', async () => {
  for (const url of ['https://passport.bilibili.com/', 'https://member.bilibili.com/platform/login.html']) {
    assert.equal(await readBilibiliIdentity({ cookie: 'DedeUserID=123456', url }), null);
  }
});
