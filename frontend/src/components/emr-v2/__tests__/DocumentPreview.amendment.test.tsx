import type { ComponentProps, ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentPreview } from '../workspace/DocumentPreview';

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@/api/client', () => ({ apiClient: { get } }));
vi.mock('@/i18n/useTranslation', () => ({ useTranslation: () => ({
  t: (key: string, values?: { date?: string }) => values?.date ? `${key} ${values.date}` : key,
  language: 'ru',
}) }));
vi.mock('../../ui/macos', () => ({
  Button: (props: ComponentProps<'button'>) => <button {...props} />,
  Modal: ({ children, actions }: { children: ReactNode; actions: ReactNode }) => <div>{children}{actions}</div>,
}));

const base = { visitId: 22, status: 'amended', data: {}, dirty: false, onClose: () => {} };

it('shows a late UTC signature on the following clinic day, including local time', () => {
  render(<DocumentPreview {...base} status="signed" signedAt="2026-01-14T20:30:00Z" />);
  expect(screen.getByText(/emr_workspace.signature_time/)).toHaveTextContent('15.01.2026 01:30');
});

it('distinguishes the source visit date from the time a field was copied', () => {
  const field = {
    field: 'treatment', source_visit_id: 12, source_version: 2, source_visit_date: '2026-01-14',
    transferred_at: '2026-01-20T10:00:00Z', text: 'DEV-DEMO', confirmed_current: false,
  };
  render(<DocumentPreview {...base} status="draft" data={{ follow_up: { transferred_fields: [field] } }} />);
  expect(screen.getByText(/14\.01\.2026/)).toHaveTextContent('emr_workspace.visit_number');
  expect(screen.getByText('emr_workspace.historical_only')).toBeVisible();
});

describe('Diagnosis in the EMR preview', () => {
  it.each([
    { diagnosis_main: 'SYNTHETIC-value' },
    { diagnosis: 'SYNTHETIC-value', diagnosis_main: 'SYNTHETIC-old' },
    { diagnosis: { main: 'SYNTHETIC-value' }, diagnosis_main: 'SYNTHETIC-old' },
  ])('shows the applicable value once without mixing formats %#', data => {
    render(<DocumentPreview {...base} data={data} status="signed" version={2} />);
    expect(screen.getByText('emr_workspace.diagnosis')).toBeVisible();
    expect(screen.getByText('SYNTHETIC-value')).toBeVisible();
    expect(screen.queryByText('SYNTHETIC-old')).toBeNull();
  });

  it.each([
    { diagnosis: { main: '' }, diagnosis_main: 'SYNTHETIC-old' },
    { diagnosis: '', diagnosis_main: 'SYNTHETIC-old' },
    { diagnosis_main: { text: 'SYNTHETIC-invalid' } },
    { diagnosis_main: '  ' },
  ])('does not restore cleared text or display malformed legacy data %#', data => {
    render(<DocumentPreview {...base} data={data} status="signed" version={2} />);
    expect(screen.queryByText('emr_workspace.diagnosis')).toBeNull();
    expect(screen.queryByText(/SYNTHETIC-/)).toBeNull();
  });
});

describe('Printing an amended EMR', () => {
  beforeEach(() => get.mockReset());

  it('renders only the authored reason and preserves a delimiter inside it', async () => {
    get.mockResolvedValueOnce({ data: { version: 3, change_type: 'amended',
      change_summary: 'Changed: notes | Reason: DEV-DEMO correction | Reason: two' } });
    render(<DocumentPreview {...base} version={3} />);
    expect(await screen.findByText('DEV-DEMO correction | Reason: two')).toBeVisible();
    expect(screen.queryByText(/Changed: notes/)).toBeNull();
  });

  it('does not treat the generated change summary as the missing reason', async () => {
    get.mockResolvedValueOnce({ data: { version: 3, change_type: 'amended', change_summary: 'Changed: notes | Reason: ' } });
    render(<DocumentPreview {...base} version={3} />);
    await screen.findByRole('button', { name: 'emr_workspace.retry' });
    expect(screen.getByRole('button', { name: 'emr_workspace.print' })).toBeDisabled();
  });

  it('identifies the amendment immediately and waits for the exact revision', async () => {
    let finish!: (value: { data: { version: number; change_type: string; change_summary: string } }) => void;
    get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const { rerender } = render(<DocumentPreview {...base} version={3} />);
    const print = screen.getByRole('button', { name: 'emr_workspace.print' });
    expect(screen.getByText('emr_workspace.amended_after_signing')).toBeVisible();
    expect(print).toBeDisabled();

    await act(async () => finish({ data: { version: 3, change_type: 'amended', change_summary: 'SYNTHETIC correction' } }));
    expect(print).toBeEnabled();
    expect(screen.getByText('SYNTHETIC correction')).toBeInTheDocument();

    get.mockResolvedValueOnce({ data: { version: 3, change_type: 'amended', change_summary: 'SYNTHETIC stale' } });
    rerender(<DocumentPreview {...base} version={4} />);
    await screen.findByRole('alert');
    expect(print).toBeDisabled();
    expect(screen.queryByText('SYNTHETIC correction')).toBeNull();
    expect(screen.queryByText('SYNTHETIC stale')).toBeNull();

    get.mockResolvedValueOnce({ data: { version: 4, change_type: 'amended', change_summary: 'SYNTHETIC current' } });
    fireEvent.click(screen.getByRole('button', { name: 'emr_workspace.retry' }));
    await waitFor(() => expect(print).toBeEnabled());
    expect(screen.getByText('SYNTHETIC current')).toBeInTheDocument();
  });

  it('can print a signed version directly', () => {
    render(<DocumentPreview {...base} status="signed" version={2} />);
    expect(screen.getByRole('button', { name: 'emr_workspace.print' })).toBeEnabled();
    expect(get).not.toHaveBeenCalled();
  });
});
