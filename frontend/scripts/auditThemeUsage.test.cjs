const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

test('theme audit scans nested files and reports violations under a literal project root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-audit-[fixture]-'));
  try {
    const frontend = path.join(root, 'frontend');
    const fixtures = {
      'src/components/A.jsx': '// #123456\n',
      'src/components/nested/B.tsx': '// safe component\n',
      'src/pages/C.tsx': '// theme.spacing(2)\n',
      'src/styles/base.css': '/* legacy */\n',
      'src/styles/Panel.module.css': '/* legacy */\n',
      'src/readme.txt': '#ffffff\n',
      'src/components/fake.ts': '#ff0000\n',
    };
    for (const [name, content] of Object.entries(fixtures)) {
      const filename = path.join(frontend, name);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, content);
    }
    const result = spawnSync(process.execPath, [path.join(__dirname, 'auditThemeUsage.js')], {
      cwd: root, encoding: 'utf8',
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout, /Scanned 2 component files/);
    assert.match(result.stdout, /Found 2 CSS file\(s\)/);
    assert.match(result.stdout, /Found 1 import issue\(s\)/);
    assert.match(result.stdout, /HARDCODED_HEX:/);
    assert.match(result.stdout, /MISSING_THEME_HOOK:/);
    assert.match(result.stdout, /AUDIT FAILED/);
  } finally {
    // Only remove the unique directory created by this test.
    const tmp = fs.realpathSync(os.tmpdir());
    const target = fs.realpathSync(root);
    assert.equal(path.dirname(target), tmp);
    assert.match(path.basename(target), /^theme-audit-\[fixture\]-/);
    fs.rmSync(target, { recursive: true, force: true });
  }
});
