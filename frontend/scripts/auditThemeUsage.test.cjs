const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const script = path.join(__dirname, 'auditThemeUsage.js');
const packageFile = path.join(__dirname, '..', 'package.json');
const actualPackage = JSON.parse(fs.readFileSync(packageFile, 'utf8'));

function fixture(files, exercise) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-audit-[fixture]-'));
  try {
    const frontend = path.join(root, 'frontend');
    fs.mkdirSync(path.join(frontend, 'src'), { recursive: true });
    fs.copyFileSync(packageFile, path.join(frontend, 'package.json'));
    for (const [name, content] of Object.entries(files)) {
      const filename = path.join(frontend, name);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, content);
    }
    exercise(root, frontend);
  } finally {
    // Only remove the unique directory created by this test.
    const tmp = fs.realpathSync(os.tmpdir());
    const target = fs.realpathSync(root);
    assert.equal(path.dirname(target), tmp);
    assert.match(path.basename(target), /^theme-audit-\[fixture\]-/);
    fs.rmSync(target, { recursive: true, force: true });
  }
}

function run(cwd, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

test('CLI runs with the actual frontend ESM package contract', () => {
  assert.equal(actualPackage.type, 'module');
});

for (const location of ['root', 'frontend']) {
  const cwd = (root, frontend) => location === 'root' ? root : frontend;

  test(`theme audit reports violations from ${location} under a literal project root`, () => {
    fixture({
      'src/components/A.jsx': '// #123456\n',
      'src/components/nested/B.tsx': '// safe component\n',
      'src/pages/C.tsx': '// theme.spacing(2)\n',
      'src/styles/base.css': '/* legacy */\n',
      'src/styles/Panel.module.css': '/* legacy */\n',
      'src/readme.txt': '#ffffff\n',
      'src/components/fake.ts': '#ff0000\n',
    }, (root, frontend) => {
      const result = run(cwd(root, frontend));
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stdout, /Scanned 2 component files/);
      assert.match(result.stdout, /Found 2 CSS file\(s\)/);
      assert.match(result.stdout, /Found 1 import issue\(s\)/);
      assert.match(result.stdout, /HARDCODED_HEX:/);
      assert.match(result.stdout, /MISSING_THEME_HOOK:/);
      assert.match(result.stdout, /AUDIT FAILED/);
    });
  });

  test(`clean nonempty input passes from ${location}`, () => {
    fixture({'src/components/Safe.tsx': '// safe component\n'}, (root, frontend) => {
      const result = run(cwd(root, frontend));
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Scanned 1 component files/);
      assert.match(result.stdout, /AUDIT PASSED/);
    });
  });

  test(`empty input fails from ${location}`, () => {
    fixture({}, (root, frontend) => {
      const result = run(cwd(root, frontend));
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /No theme audit source files found/);
      assert.doesNotMatch(result.stdout, /AUDIT PASSED/);
    });
  });
}

test('unrelated cwd cannot report an empty successful audit', () => {
  fixture({'src/components/Safe.tsx': '// safe component\n'}, (root) => {
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    const result = run(other);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /No theme audit source files found/);
    assert.doesNotMatch(result.stdout, /AUDIT PASSED/);
  });
});

test('nonempty CSS-only input retains existing warning severity', () => {
  fixture({'src/styles/base.css': '/* legacy */\n'}, (root) => {
    const result = run(root);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Found 1 CSS file\(s\)/);
    assert.match(result.stdout, /LEGACY_CSS_FILE:/);
    assert.match(result.stdout, /AUDIT PASSED/);
  });
});
