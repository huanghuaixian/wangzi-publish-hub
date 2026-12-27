import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';

const COLLECTORS_DIR = resolve(import.meta.dirname, '../server/collectors');
const EXPRESSION_ASSIGNMENT = /(?:\bexpression\s*:|\bdefinition\.expression\s*=)\s*(String\.raw\s*)?(`(?:\\.|[^`])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/gs;

function evaluatedExpressions(file) {
  const source = readFileSync(file, 'utf8');
  const assignments = source.match(/(?:\bexpression\s*:|\bdefinition\.expression\s*=)/g) || [];
  const matches = [...source.matchAll(EXPRESSION_ASSIGNMENT)];
  assert.equal(matches.length, assignments.length, `${basename(file)} 的 expression 必须使用可求值的字符串字面量`);
  return matches.map((match) => {
    const initializer = `${match[1] || ''}${match[2]}`;
    return new Function(`return ${initializer}`)();
  });
}

test('所有网页采集表达式均可解析并能在最小 DOM 中执行', () => {
  const files = readdirSync(COLLECTORS_DIR)
    .filter((name) => name.endsWith('.mjs'))
    .map((name) => resolve(COLLECTORS_DIR, name));
  const found = [];

  for (const file of files) {
    for (const expression of evaluatedExpressions(file)) {
      found.push(basename(file));
      assert.doesNotThrow(
        () => new Function(`return ${expression}`),
        `${basename(file)} 的 expression 必须是可解析的 JavaScript`,
      );
      const document = {
        body: { innerText: '' },
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      const result = runInNewContext(expression, { document });
      assert.equal(result?.loggedIn, true, `${basename(file)} 应能在最小 DOM 中执行`);
      assert.equal(typeof result, 'object', `${basename(file)} 应返回结果对象`);
      if ('rows' in result) assert.ok(Array.isArray(result.rows), `${basename(file)} 的 rows 应为数组`);
    }
  }

  assert.ok(found.length > 0, '应至少发现一个采集表达式');
  for (const name of ['bilibili.mjs', 'channels.mjs', 'douyin.mjs', 'zhihu.mjs']) {
    assert.equal(found.filter((file) => file === name).length, 2, `${name} 应同时覆盖作品页和粉丝页表达式`);
  }
});
