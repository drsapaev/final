// Run with the bundled Node.js from the root of a registered worktree.
// Only a local Git revision and an existing source line are read.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { verifyRepositoryEvidence } from '../../.agents/skills/archify/renderers/shared/repository-evidence.mjs';

const git = (...args) => execFileSync('git', ['--no-optional-locks', ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
const root = fs.realpathSync(process.cwd());
assert.equal(fs.realpathSync.native(git('rev-parse', '--show-toplevel')), root);
const parent = path.dirname(root);
const revision = git('rev-parse', 'HEAD');

function verify({ directory = root, line = 1, file = 'AGENTS.md', url = 'https://github.com/drsapaev/final.git' } = {}) {
  return verifyRepositoryEvidence('sequence', {
    meta: { repository: { url, revision, link_mode: 'local-only' } },
    participants: [{ id: 'source', sources: [{ path: file, line }] }],
  }, directory);
}

function expectRejection(options, code) {
  assert.throws(() => verify(options), (err) => err.archifyDiagnostics?.[0]?.code === 'repository-evidence/' + code);
}

function denyNative(t, denied = parent, code = 'EPERM', redirectRoot = false) {
  const original = fs.realpathSync.native;
  let denials = 0;
  t.mock.method(fs.realpathSync, 'native', (p, ...args) => {
    if (path.resolve(p) === denied) {
      denials++;
      throw Object.assign(new Error('Synthetic access failure'), { code });
    }
    if (redirectRoot && path.resolve(p) === root) return parent;
    return original(p, ...args);
  });
  t.after(() => assert.ok(denials > 0, 'fault must have been exercised'));
}

test('current root is normally verified', () => {
  assert.equal(verify().referenceCount, 1);
});

test('local citations reject an unrelated origin, missing blob and invalid line', () => {
  expectRejection({ url: 'https://github.com/example/synthetic.git' }, 'origin-mismatch');
  expectRejection({ file: 'missing-archify-sample.fake' }, 'file-missing');
  expectRejection({ line: 99999999 }, 'line-out-of-range');
});

if (process.platform === 'win32' && parent !== path.parse(root).root) {
  for (const code of ['EPERM', 'EACCES']) {
    test('the actual directory remains verifiable with a restricted parent: ' + code, (t) => {
      denyNative(t, parent, code);
      assert.equal(verify().verified, true);
    });
  }

  test('access failure at the root itself stays indeterminate', (t) => {
    denyNative(t, root);
    expectRejection({}, 'root-identity-indeterminate');
  });

  test('unexpected filesystem errors stay indeterminate', (t) => {
    denyNative(t, parent, 'EIO');
    expectRejection({}, 'root-identity-indeterminate');
  });

  test('a different canonical target is never trusted', (t) => {
    denyNative(t, parent, 'EPERM', true);
    expectRejection({}, 'root-identity-indeterminate');
  });

  for (const scenario of ['different-file', 'different-volume', 'zero-id', 'zero-volume', 'symlink', 'not-directory', 'stat-denied']) {
    test('refuse unprovable directory identity: ' + scenario, (t) => {
      denyNative(t);
      const original = fs.lstatSync;
      let lookups = 0;
      t.mock.method(fs, 'lstatSync', (p, options) => {
        const entry = original(p, options);
        if (!options?.bigint || path.resolve(p) !== root || ++lookups !== 2) return entry;
        if (scenario === 'stat-denied') throw Object.assign(new Error('Denied'), { code: 'EPERM' });
        if (scenario === 'different-file') entry.ino += 1n;
        if (scenario === 'different-volume') entry.dev += 1n;
        if (scenario === 'zero-id') entry.ino = 0n;
        if (scenario === 'zero-volume') entry.dev = 0n;
        if (scenario === 'symlink') entry.isSymbolicLink = () => true;
        if (scenario === 'not-directory') entry.isDirectory = () => false;
        return entry;
      });
      expectRejection({}, 'root-identity-indeterminate');
      assert.equal(lookups, 2);
    });
  }

  test('a subdirectory cannot replace the repository root', (t) => {
    denyNative(t);
    expectRejection({ directory: path.join(root, 'scripts') }, 'root-identity-indeterminate');
  });

  test('origin, blob and source line checks still run after directory confirmation', (t) => {
    denyNative(t);
    expectRejection({ url: 'https://github.com/example/synthetic.git' }, 'origin-mismatch');
    expectRejection({ file: 'missing-archify-sample.fake' }, 'file-missing');
    expectRejection({ line: 99999999 }, 'line-out-of-range');
  });

}
