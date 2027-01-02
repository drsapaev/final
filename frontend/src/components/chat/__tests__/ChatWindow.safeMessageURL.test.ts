import { describe, expect, it } from 'vitest';
import { safeMessageURL } from '../ChatWindow';
import { resolveChatAttachment } from '../ChatAttachment';

const filename = '20270102_080000_7_synthetic_отчёт.pdf';
const canonical = '/api/v1/messages/download/42/' + filename + '?name=отчёт.pdf';

describe('BS-53 chat attachment URL boundary', () => {
  it.each([
    'javascript:alert(1)',
    '  JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:alert(1)',
    'blob:https://clinic.invalid/synthetic',
  ])('rejects unsafe protocols at the shared gate: %s', raw => {
    expect(safeMessageURL(raw)).toBeNull();
    expect(resolveChatAttachment(safeMessageURL(raw), 42)).toBeNull();
  });

  it.each([
    'https://external.invalid' + canonical,
    '//external.invalid' + canonical,
    '/api/v1/messages/download/43/' + filename,
    '/api/v1/messages/download/42/20270102_080000_bad%2f..',
    '/api/v1/messages/download/42/20270102_080000_bad%5c..',
    ' ' + canonical,
  ])('does not let shared sanitization rewrite a disallowed attachment into an allowed path: %s', raw => {
    expect(resolveChatAttachment(safeMessageURL(raw), 42)).toBeNull();
  });

  it('preserves the original canonical and legacy paths before strict parsing', () => {
    expect(safeMessageURL(canonical)).toBe(canonical);
    expect(resolveChatAttachment(safeMessageURL(canonical), 42)).toEqual({
      path: '/messages/download/42/' + encodeURIComponent(filename),
      name: 'отчёт.pdf',
    });
    const legacy = '/api/v1/messages/download/' + filename;
    expect(safeMessageURL(legacy)).toBe(legacy);
    expect(resolveChatAttachment(safeMessageURL(legacy), 42)).toEqual({
      path: '/messages/download/' + encodeURIComponent(filename),
      name: null,
    });
  });

  it.each([null, undefined, 42, {}])('rejects non-string message content: %s', raw => {
    expect(safeMessageURL(raw)).toBeNull();
  });
});
