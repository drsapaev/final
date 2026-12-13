/**
 * PR-39 — Frontend security cluster: P0-2, P0-5, P0-6, Medium-11, Medium-12.
 *
 * Tests for:
 * 1. Medium-11: CSRF bootstrap enabled by default (no env var needed)
 * 2. Medium-12: JWT token preview NOT logged to console in production
 * 3. P0-5: At least one production form uses useSafeInput or useSafeForm
 * 4. P0-6: CSP does NOT have 'unsafe-inline' for script-src (uses nonces or hashes)
 * 5. P0-2: tokenManager does NOT store tokens in localStorage (uses sessionStorage or memory)
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(process.cwd());
const CLIENT_JS = path.join(ROOT, 'src/api/client.ts');
const TOKEN_MANAGER = path.join(ROOT, 'src/utils/tokenManager.ts');
const NGINX_PROD = path.join(ROOT, 'docker/nginx.conf');
const NGINX_STAGING = path.join(ROOT, 'docker/nginx.staging.conf');

// ---------- 1. Medium-11: CSRF bootstrap enabled by default ----------

describe('Medium-11: CSRF bootstrap default', () => {
  const src = fs.readFileSync(CLIENT_JS, 'utf-8');

  it('CSRF bootstrap is enabled by default (without VITE_CSRF_BOOTSTRAP=1)', () => {
    // The old code: const CSRF_BOOTSTRAP_ENABLED = import.meta.env.VITE_CSRF_BOOTSTRAP === '1';
    // This means CSRF is OFF unless explicitly enabled. Fix: default to ON.
    // We accept either:
    // (a) CSRF_BOOTSTRAP_ENABLED defaults to true (e.g., !== '0')
    // (b) The check is removed entirely and CSRF always bootstraps
    const stripped = src
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    // Must NOT have the strict === '1' check that defaults to OFF
    expect(stripped).not.toMatch(/VITE_CSRF_BOOTSTRAP\s*===\s*['"]1['"]/);
  });
});

// ---------- 2. Medium-12: JWT preview not logged ----------

describe('Medium-12: JWT preview not logged', () => {
  const src = fs.readFileSync(CLIENT_JS, 'utf-8');

  it('does not log tokenPreview in the request interceptor', () => {
    const stripped = src
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    // Must NOT have tokenPreview in logger output
    expect(stripped).not.toMatch(/tokenPreview/);
  });
});

// ---------- 3. P0-5: Sanitizers wired to at least one form ----------

describe('P0-5: Sanitizers wired to production forms', () => {
  it('at least one production form uses useSafeInput or useSafeForm', () => {
    const srcDir = path.join(ROOT, 'src');
    const files = collectSourceFiles(srcDir);
    const filesUsingSafeInput: string[] = [];
    for (const file of files) {
      if (file.includes('/examples/') || file.includes('/__tests__/')) continue;
      const src = fs.readFileSync(file, 'utf-8');
      if (/from\s+['"][^'"]*useSafeInput['"]/.test(src) || /from\s+['"][^'"]*useSafeForm['"]/.test(src)) {
        filesUsingSafeInput.push(path.relative(ROOT, file));
      }
    }
    expect(filesUsingSafeInput.length).toBeGreaterThan(0);
  });
});

// ---------- 4. P0-6: CSP script-src without unsafe-inline ----------

describe('P0-6: CSP script-src without unsafe-inline', () => {
  it('prod nginx CSP does not allow unsafe-inline for script-src', () => {
    const src = fs.readFileSync(NGINX_PROD, 'utf-8');
    const cspMatch = src.match(/Content-Security-Policy\s+"([^"]+)"/);
    expect(cspMatch).not.toBeNull();
    if (!cspMatch) return;
    const csp = cspMatch[1];
    const scriptSrcMatch = csp.match(/script-src\s+([^;]+)/);
    expect(scriptSrcMatch).not.toBeNull();
    if (!scriptSrcMatch) return;
    const scriptSrc = scriptSrcMatch[1];
    // Must NOT have 'unsafe-inline' for script-src
    // (style-src 'unsafe-inline' is acceptable for Tailwind, but script-src is XSS-critical)
    expect(scriptSrc).not.toMatch(/'unsafe-inline'/);
  });

  it.each([NGINX_PROD, NGINX_STAGING])('limits the Telegram SDK source to the Mini App in %s', (file) => {
    const src = fs.readFileSync(file, 'utf-8');
    const map = src.match(/map \$request_uri \$telegram_sdk_source \{\s*default "";\s*~(\S+) (\S+);\s*\}/);
    expect(map).not.toBeNull();
    if (!map) return;

    const route = new RegExp(map[1]);
    expect(map[2]).toBe('https://telegram.org/js/telegram-web-app.js');
    expect(route.test('/telegram/mini-app/patient')).toBe(true);
    expect(route.test('/telegram/mini-app/patient?section=cabinet')).toBe(true);
    for (const url of ['/ru/doctors', '/login', '/index.html', '/telegram/mini-app/patient-extra']) {
      expect(route.test(url)).toBe(false);
    }
    expect(src).toContain('script-src \'self\' $telegram_sdk_source;');
    expect(src).toContain('Cross-Origin-Embedder-Policy "require-corp"');
  });
});

const SDK_SOURCE = 'https://telegram.org/js/telegram-web-app.js';
const NGINX_CONFIGS = [
  ['prod', NGINX_PROD],
  ['staging', path.join(ROOT, 'docker/nginx.staging.conf')],
] as const;

describe.each(NGINX_CONFIGS)('%s Mini App SDK CSP boundary', (_name, configPath) => {
  const src = fs.readFileSync(configPath, 'utf-8');
  const map = src.match(/map\s+\$request_uri\s+\$telegram_sdk_source\s*\{([^}]+)\}/);
  const scriptSrc = src.match(/Content-Security-Policy\s+"[^"]*script-src\s+([^;]+)/)?.[1].trim();
  const rules = [...(map?.[1] || '').matchAll(/^\s*~(\S+)\s+(\S+);/gm)];
  const sdkSourceFor = (requestUri: string) =>
    rules.find((rule) => new RegExp(rule[1]).test(requestUri))?.[2] || '';

  it('keeps self-only script policy by default and permits only the fixed official SDK', () => {
    expect(map).not.toBeNull();
    expect(map?.[1]).toMatch(/\bdefault\s+""\s*;/);
    expect(rules).toHaveLength(1);
    expect(rules[0][2]).toBe(SDK_SOURCE);
    expect(scriptSrc?.split(/\s+/)).toEqual(['\'self\'', '$telegram_sdk_source']);
    expect(src).toContain('add_header Cross-Origin-Embedder-Policy "require-corp" always;');
    expect(src).toContain('add_header Cross-Origin-Opener-Policy "same-origin" always;');
    expect(src).toContain('add_header Cross-Origin-Resource-Policy "same-origin" always;');
    // The map must be in conf.d's HTTP context and must survive try_files.
    expect(src.indexOf(map?.[0] || '')).toBeLessThan(src.search(/^\s*server\s*\{/m));
    expect(src).not.toMatch(/map\s+\$uri\s+\$telegram_sdk_source/);
    expect(src).toContain('try_files $uri $uri/ /index.html;');
  });

  it.each([
    '/telegram/mini-app/patient',
    '/telegram/mini-app/patient?',
    '/telegram/mini-app/patient?section=cabinet',
    '/telegram/mini-app/patient?section=cabinet&mode=SYNTHETIC',
  ])('allows the SDK for the canonical patient request %s', (uri) => {
    expect(sdkSourceFor(uri)).toBe(SDK_SOURCE);
  });

  it.each([
    '/',
    '/login',
    '/admin/telegram-settings',
    '/index.html',
    '/telegram/mini-app/patient/',
    '/telegram/mini-app/patient/results',
    '/telegram/mini-app/patient-invalid',
    '/telegram/mini-app/patient;extra',
    '/TELEGRAM/mini-app/patient',
    '/login?next=/telegram/mini-app/patient',
    '/telegram/mini-app/patient%2Fresults',
    '/telegram/mini-app/%70atient',
  ])('keeps the SDK unavailable on other original requests %s', (uri) => {
    expect(sdkSourceFor(uri)).toBe('');
  });
});


// ---------- 5. P0-2: tokenManager does not use localStorage for tokens ----------

describe('P0-2: tokenManager storage', () => {
  const src = fs.readFileSync(TOKEN_MANAGER, 'utf-8');

  it('tokenManager does not store tokens in localStorage', () => {
    const stripped = src
      .replace(/\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    // Must NOT use localStorage.setItem/getItem for auth_token or refresh_token
    // We accept sessionStorage or in-memory storage as alternatives.
    // The old code: localStorage.setItem('auth_token', ...)
    expect(stripped).not.toMatch(/localStorage\.setItem\(\s*['"]auth_token['"]/);
    expect(stripped).not.toMatch(/localStorage\.setItem\(\s*['"]refresh_token['"]/);
    expect(stripped).not.toMatch(/localStorage\.getItem\(\s*['"]auth_token['"]/);
    expect(stripped).not.toMatch(/localStorage\.getItem\(\s*['"]refresh_token['"]/);
  });
});

function collectSourceFiles(dir: string) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (fullPath.includes('__tests__')) continue;
      files.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (/\.(js|jsx|ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(js|jsx|ts|tsx)$/.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}
