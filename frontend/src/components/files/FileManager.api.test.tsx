import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanceledError } from 'axios';

const state = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), confirm: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('../../api/client', () => ({ api: { get: state.get, post: state.post, delete: state.delete } }));
vi.mock('../../i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../contexts/ThemeContext', () => ({ useTheme: () => ({ theme: 'light', actualTheme: 'light', isDark: false }) }));
vi.mock('../../utils/tokenManager', () => ({ tokenManager: { getAccessToken: () => 'synthetic-only' } }));
vi.mock('../../utils/logger', () => ({ default: { error: state.error, warn: state.warn, debug: vi.fn(), info: vi.fn() } }));
vi.mock('../common/ConfirmDialog', () => ({ useConfirm: () => [state.confirm, null] }));

import FileManager from './FileManager';

const stored = { id: 7, filename: 'SYNTHETIC.txt', file_type: 'document', file_size: 12, permission: 'private' };
const list = { files: [stored], total: 1 };
const stats = { total_files: 1, total_size: 12 };
const plain = new Blob(['SYNTHETIC'], { type: 'text/plain' });
const originalCreateUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

let fetchMock: ReturnType<typeof vi.fn>;
let createUrl: ReturnType<typeof vi.fn>;
let revokeUrl: ReturnType<typeof vi.fn>;
let openWindow: ReturnType<typeof vi.spyOn>;
let clickLink: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  state.get.mockReset(); state.post.mockReset(); state.delete.mockReset(); state.confirm.mockReset();
  state.warn.mockReset(); state.error.mockReset();
  state.get.mockImplementation(async (path: string) => {
    if (path === '/files/') return { data: list };
    if (path === '/files/statistics') return { data: stats };
    if (path === '/files/7/download' || path === '/files/7/preview') return { data: plain };
    throw new Error(`Unexpected API GET ${path}`);
  });
  state.post.mockResolvedValue({ data: stored });
  state.delete.mockResolvedValue({ data: { success: true } });
  state.confirm.mockResolvedValue(true);
  // Make the previous wrong route produce synthetic responses: assertions
  // must fail because it uses fetch instead of our canonical authenticated API.
  fetchMock = vi.fn(async (path: string) => ({ ok: true,
    json: async () => path.includes('statistics') ? stats : list,
    blob: async () => plain,
  }));
  vi.stubGlobal('fetch', fetchMock);
  createUrl = vi.fn(() => 'blob:synthetic-preview');
  revokeUrl = vi.fn();
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createUrl });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeUrl });
  openWindow = vi.spyOn(window, 'open').mockReturnValue(null);
  clickLink = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalCreateUrl) Object.defineProperty(URL, 'createObjectURL', originalCreateUrl);
  else Reflect.deleteProperty(URL, 'createObjectURL');
  if (originalRevokeUrl) Object.defineProperty(URL, 'revokeObjectURL', originalRevokeUrl);
  else Reflect.deleteProperty(URL, 'revokeObjectURL');
});

function openUploadDialog() {
  // Resolve the visible label to its native button without computing every
  // accessible name in the large FileManager tree.
  const button = screen.getByText('misc.fm_btn_upload', { exact: true }).closest('button');
  if (!button) throw new Error('Upload control is not a native button');
  expect(button).toBeVisible();
  expect(button).toBeEnabled();
  expect(button).toHaveAccessibleName('misc.fm_btn_upload');
  fireEvent.click(button);
}

async function renderManager() {
  render(<FileManager />);
  await screen.findByText('SYNTHETIC.txt');
}

describe('FileManager canonical API routes', () => {
  it('loads list and statistics through the shared authenticated client', async () => {
    await renderManager();
    expect(state.get).toHaveBeenCalledWith('/files/statistics');
    expect(state.get).toHaveBeenCalledWith('/files/', { params: expect.any(URLSearchParams) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('uses multipart for upload, retaining the private permission', async () => {
    await renderManager();
    openUploadDialog();
    const file = new File(['SYNTHETIC'], 'SYNTHETIC.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('misc.fm_aria_files_input'), { target: { files: [file] } });
    await waitFor(() => expect(state.post).toHaveBeenCalledTimes(1));
    const [path, payload, config] = state.post.mock.calls[0];
    expect(path).toBe('/files/upload');
    expect(payload.get('file')).toBe(file);
    expect(payload.get('file_type')).toBe('document');
    expect(payload.get('permission')).toBe('private');
    expect(config).toEqual({ headers: { 'Content-Type': 'multipart/form-data' } });
    expect(fetchMock).not.toHaveBeenCalled();
    await waitFor(() => expect(state.get.mock.calls.filter(([url]) => url === '/files/').length).toBeGreaterThan(1));
  });

  it('downloads the authorized blob rather than frontend HTML', async () => {
    await renderManager();
    fireEvent.click(screen.getByRole('button', { name: 'misc.fm_aria_download_file' }));
    await waitFor(() => expect(state.get).toHaveBeenCalledWith('/files/7/download', { responseType: 'blob' }));
    expect(createUrl).toHaveBeenCalledWith(plain);
    expect(clickLink).toHaveBeenCalledTimes(1);
    expect(revokeUrl).toHaveBeenCalledWith('blob:synthetic-preview');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('opens a safe preview without an opener and revokes it on unmount', async () => {
    await renderManager();
    fireEvent.click(screen.getByRole('button', { name: 'misc.fm_aria_preview_file' }));
    await waitFor(() => expect(openWindow).toHaveBeenCalledWith('blob:synthetic-preview', '_blank', 'noopener,noreferrer'));
    expect(state.get).toHaveBeenCalledWith('/files/7/preview', { responseType: 'blob' });
    expect(fetchMock).not.toHaveBeenCalled();
    cleanup();
    expect(revokeUrl).toHaveBeenCalledWith('blob:synthetic-preview');
  });

  it.each(['text/html', 'image/svg+xml'])('does not open active document type %s as a same-origin blob', async (type) => {
    const unsafe = new Blob(['SYNTHETIC ONLY'], { type });
    const originalGet = state.get.getMockImplementation();
    state.get.mockImplementation(async (path: string) => path === '/files/7/preview' ? { data: unsafe } : originalGet?.(path));
    await renderManager();
    fireEvent.click(screen.getByRole('button', { name: 'misc.fm_aria_preview_file' }));
    await waitFor(() => expect(state.warn).toHaveBeenCalledWith('Неподдерживаемый тип предварительного просмотра'));
    expect(state.get).toHaveBeenCalledWith('/files/7/preview', { responseType: 'blob' });
    expect(openWindow).not.toHaveBeenCalled();
    expect(createUrl).not.toHaveBeenCalled();
  });

  it('stops a multi-file upload when the API cancels an old authenticated session', async () => {
    state.post.mockRejectedValueOnce(new CanceledError('synthetic replaced session'));
    await renderManager();
    openUploadDialog();
    const first = new File(['SYNTHETIC'], 'SYNTHETIC-A.txt', { type: 'text/plain' });
    const second = new File(['SYNTHETIC'], 'SYNTHETIC-B.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('misc.fm_aria_files_input'), { target: { files: [first, second] } });
    await waitFor(() => expect(state.post).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('misc.fm_uploading_progress')).not.toBeInTheDocument());
    expect(state.post).toHaveBeenCalledTimes(1);
    expect(state.get.mock.calls.filter(([url]) => url === '/files/')).toHaveLength(1);
  });

  it('does not pass a malformed file identifier into the authenticated client', async () => {
    const baseGet = state.get.getMockImplementation();
    state.get.mockImplementation(async (path: string) => path === '/files/'
      ? { data: { files: [{ ...stored, id: '../unexpected' }] } }
      : baseGet?.(path));
    await renderManager();
    fireEvent.click(screen.getByRole('button', { name: 'misc.fm_aria_preview_file' }));
    await waitFor(() => expect(state.error).toHaveBeenCalledWith('Ошибка предварительного просмотра'));
    expect(state.get.mock.calls.map(([url]) => url)).toEqual(['/files/', '/files/statistics']);
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('deletes only after confirmation through the authenticated API', async () => {
    state.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await renderManager();
    const remove = screen.getByRole('button', { name: 'misc.fm_aria_delete_file' });
    fireEvent.click(remove);
    await waitFor(() => expect(state.confirm).toHaveBeenCalledTimes(1));
    expect(state.delete).not.toHaveBeenCalled();
    fireEvent.click(remove);
    await waitFor(() => expect(state.delete).toHaveBeenCalledWith('/files/7'));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
