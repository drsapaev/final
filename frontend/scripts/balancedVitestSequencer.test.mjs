import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BalancedVitestSequencer } from '../vitest.config.ts';

function fixtures(t, sizes) {
  const dir = mkdtempSync(join(tmpdir(), 'vitest-balance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return sizes.map((size, i) => {
    const moduleId = join(dir, `case-${i}.test.ts`);
    writeFileSync(moduleId, 'x'.repeat(size));
    return { moduleId };
  });
}

function group(files, index, count = 2) {
  const sequencer = new BalancedVitestSequencer({ config: { shard: { index, count } } });
  return sequencer.shard(files);
}

test('assigns a large file against several smaller files without changing input', async t => {
  const files = fixtures(t, [2, 10, 5, 3]);
  const original = [...files];
  assert.deepEqual(await group(files, 1), [original[1]]);
  assert.deepEqual(await group(files, 2), [original[2], original[3], original[0]]);
  assert.deepEqual(files, original);
});

test('ties and independent discovery orders give a complete, disjoint partition', async t => {
  const files = fixtures(t, [7, 7, 7, 7, 7, 7, 7]);
  const selected = [];
  for (const index of [1, 2, 3]) {
    const shard = await group(files, index, 3);
    assert.deepEqual(await group([...files].reverse(), index, 3), shard);
    assert.ok(shard.length >= 2);
    selected.push(...shard);
  }
  assert.equal(selected.length, files.length);
  assert.deepEqual(new Set(selected), new Set(files));
});
