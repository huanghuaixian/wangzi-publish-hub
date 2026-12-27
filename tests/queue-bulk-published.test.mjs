import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runSequential, summarizePublishedResults } from '../src/publish-utils.mjs';

test('汇总发布、定时、未找到和错误', () => {
  const result = summarizePublishedResults([
    { item: { id: 1 }, ok: true, value: { found: true, state: 'published' } },
    { item: { id: 2 }, ok: true, value: { found: true, state: 'scheduled' } },
    { item: { id: 3 }, ok: true, value: { found: false } },
    { item: { id: 4 }, ok: false, error: '失败' },
  ]);
  assert.deepEqual([result.synced, result.notFound, result.errors], [2, 1, 1]);
  assert.deepEqual(result.rows.map((row) => row.message), ['已同步：已发布', '已同步：已定时', '平台列表暂未找到', '出错：失败']);
});

test('顺序执行遇错后继续，且没有并发', async () => {
  const calls = []; let active = 0;
  const results = await runSequential([1, 2, 3], async (item) => {
    assert.equal(active++, 0); calls.push(item);
    await Promise.resolve(); active--;
    if (item === 2) throw new Error('失败');
    return item;
  });
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(results.map((result) => result.ok), [true, false, true]);
});

test('队列提供批量按钮，发布同步不使用 prompt', async () => {
  const source = await readFile(new URL('../src/components/FlatFilledQueue.tsx', import.meta.url), 'utf8');
  const queue = source;
  assert.match(queue, /我已全部发布/);
  assert.match(queue, /我已发布所选/);
  assert.doesNotMatch(queue.slice(queue.indexOf('async function published('), queue.indexOf('  return <>', queue.indexOf('async function published('))), /window\.prompt\s*\(/);
});
