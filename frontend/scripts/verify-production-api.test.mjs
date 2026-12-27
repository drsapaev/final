import assert from 'node:assert/strict';
import { test } from 'node:test';
import { productionApiMarker } from '../src/api/productionBuild.ts';

const sha = 'c'.repeat(40);
const origin = 'https://api.finalclinic.fyi';

test('the production marker binds the resolved client API and exact Git commit', () => {
  assert.equal(productionApiMarker('production', sha, origin + '/'),
    `// FinalClinic-API ${sha} https://api.finalclinic.fyi/api/v1\n`);
});

test('an unset, same-origin, staging or otherwise ambiguous production target stops the build', () => {
  for (const value of [undefined, '', 'same-origin', 'http://api.finalclinic.fyi', 'https://example.invalid',
    origin + '/api/v1', origin + '?other', origin + '.example.invalid', 'https://finalclinic.fyi']) {
    assert.throws(() => productionApiMarker('production', sha, value));
  }
  assert.throws(() => productionApiMarker('production', 'local', origin));
  assert.throws(() => productionApiMarker('production', sha, origin, '"https://example.invalid"'));
});

test('preview and local builds do not receive production release evidence', () => {
  for (const target of ['preview', 'development', undefined]) {
    assert.equal(productionApiMarker(target, sha, origin), '');
    assert.equal(productionApiMarker(target, 'local', 'same-origin'), '');
  }
});
