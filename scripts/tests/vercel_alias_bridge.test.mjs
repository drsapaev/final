import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardedAlias } from '../vercel_alias_bridge.mjs';

const original = {
  alias: 'finalclinic.fyi', projectId: 'prj_QQmq4y7N7KoTKWKXXOcPrfcERUnB',
  updatedAt: 1799000000000, deploymentId: 'dpl_' + 'a'.repeat(27), redirect: null,
};
const candidate = { ...original, updatedAt: original.updatedAt + 100, deploymentId: 'dpl_' + 'b'.repeat(27) };
const teamId = 'team_X2m0ic4NS292Ma0HsD1T6eDf';

for (const [label, expected, next] of [['publish', original, candidate], ['rollback', candidate, {
  ...original, updatedAt: candidate.updatedAt + 100,
}]]) {
  const event = {action: 'assign_if_current', expected, target: next.deploymentId};
  test(label + ': check owner immediately before a single assignment, then verify', async () => {
    const actions = [];
    let current = expected;
    const result = await guardedAlias(event, async args => {
      assert.deepEqual(args, {teamId, projectId: original.projectId, idOrAlias: original.alias});
      actions.push('read');
      return current;
    }, async args => {
      assert.deepEqual(args, {teamId, id: next.deploymentId, requestBody: {alias: original.alias, redirect: null}});
      actions.push('write');
      current = next;
    });
    assert.deepEqual(result, next);
    assert.deepEqual(actions, ['read', 'write', 'read']);
  });
  test(label + ': manual owner changes or reassignment to the same ID stop a stale write', async () => {
    for (const delta of [
      {deploymentId: 'dpl_' + 'x'.repeat(27)}, {updatedAt: expected.updatedAt + 1},
      {alias: 'another.invalid'}, {projectId: 'other'}, {redirect: 'https://example.invalid'},
      {deletedAt: 1}, {updatedAt: 1799000000},
    ]) {
      let writes = 0;
      await assert.rejects(guardedAlias(event, async () => ({...expected, ...delta}), () => { writes++; }));
      assert.equal(writes, 0);
    }
  });
  test(label + ': inconclusive results never repeat a write', async () => {
    let writes = 0;
    await assert.rejects(guardedAlias(event, async () => expected, async () => { writes++; }));
    assert.equal(writes, 1);
  });
}
