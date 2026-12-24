import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ThemeProvider } from '../../../contexts/ThemeContext';
import { createMorningPoster, type MorningPoster } from '../../../api/queue';
import MorningQueuePrint from '../MorningQueuePrint';

vi.mock('../../../api/queue', () => ({ createMorningPoster: vi.fn() }));
vi.mock('../../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const issue = vi.mocked(createMorningPoster);
const doctor = { id: '12', label: 'SYNTHETIC-Cardiology' };
const poster: MorningPoster = {
  scope: 'clinic', target_date: '2032-01-05', specialist_id: null,
  opens_at: '2032-01-05T07:00:00+05:00', qr_url: '/queue/join?token=morning1.SYNTHETIC',
  qr_code_base64: 'data:image/png;base64,YQ==',
};
const view = (selected?: typeof doctor) => (
  <ThemeProvider>
    <div>SYNTHETIC-ROW</div>
    <MorningQueuePrint doctor={selected} />
  </ThemeProvider>
);
const field = () => screen.getByLabelText('misc.mqm_morning_day');
const choose = (value: string) => fireEvent.change(field(), { target: { value } });
const action = (name: string) => screen.getByRole('button', { name: 'misc.mqm_morning_' + name });

describe('morning queue poster', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // Tashkent is already in the next year.
    vi.setSystemTime(new Date('2031-12-31T19:01:00Z'));
    issue.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('allows a day after holidays and blocks past dates or a missing doctor', async () => {
    issue.mockResolvedValueOnce(poster);
    render(view());
    expect(field()).toHaveAttribute('min', '2032-01-01');
    expect(field()).not.toHaveAttribute('max');
    choose('2031-12-31');
    expect(action('clinic')).toBeDisabled();
    choose(poster.target_date);
    expect(action('doctor')).toBeDisabled();
    fireEvent.click(action('clinic'));
    expect(issue).toHaveBeenCalledWith({ scope: 'clinic', target_date: poster.target_date });
    expect(await screen.findByText('05.01.2032')).toBeInTheDocument();
  });

  it('prints the dated doctor sheet in isolation from the registrar and patient rows', async () => {
    const pagePrint = vi.spyOn(window, 'print').mockImplementation(() => {});
    issue.mockResolvedValueOnce({ ...poster, scope: 'doctor', specialist_id: 12 });
    render(view(doctor));
    choose(poster.target_date);
    fireEvent.click(action('doctor'));
    await screen.findByText('05.01.2032');
    expect(issue).toHaveBeenCalledWith({ target_date: poster.target_date, scope: 'doctor', specialist_id: 12 });
    const frame = screen.getByTitle('misc.mqm_morning_print') as HTMLIFrameElement;
    const print = vi.fn();
    if (!frame.contentWindow) throw new Error('Missing print frame');
    frame.contentWindow.print = print;
    fireEvent.click(action('print'));
    const body = frame.contentDocument?.body;
    expect(body?.textContent).toContain(doctor.label);
    expect(body?.textContent).toContain('05.01.2032');
    expect(body?.textContent).toContain('misc.mqm_morning_hours');
    expect(body?.textContent).not.toContain('SYNTHETIC-ROW');
    const qr = body?.querySelector('img');
    expect(qr?.getAttribute('src')).toBe(poster.qr_code_base64);
    expect(print).not.toHaveBeenCalled();
    if (qr) fireEvent.load(qr);
    expect(print).toHaveBeenCalledTimes(1);
    expect(pagePrint).not.toHaveBeenCalled();
  });

  it('discards a late result after date or doctor changes and allows retry', async () => {
    let finish!: (p: MorningPoster) => void;
    issue.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const ui = render(view(doctor));
    choose(poster.target_date);
    fireEvent.click(action('clinic'));
    choose('2032-01-06');
    await act(async () => { finish(poster); });
    expect(screen.queryByText('05.01.2032')).toBeNull();
    issue.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(action('doctor'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument());
    expect(action('doctor')).toBeEnabled();
    ui.rerender(view());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(action('doctor')).toBeDisabled();
  });
});
