import '@testing-library/jest-dom';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider } from '../../../../contexts/ThemeContext';
import TreatmentSection from '../TreatmentSection';

const saved = vi.hoisted(() => ({ reviewed: false }));
vi.mock('@/hooks/useDoctorSectionTemplates', () => ({
  SECTION_LABELS: { treatment: 'Лечение' },
  useDoctorSectionTemplates: () => ({
    templates: [{ id: 42, template_revision: 7, template_text: 'SYNTHETIC-SAVED',
      reviewed_at: saved.reviewed ? '2026-12-01' : null }],
    hasTemplates: true,
  }),
}));
vi.mock('@/hooks/useDoctorPhrases', () => ({
  useDoctorPhrases: () => ({ suggestions: [], loading: false }),
}));
vi.mock('@/hooks/useDoctorTreatmentTemplates', () => ({
  useDoctorTreatmentTemplates: () => ({ templates: [{ id: 3, treatment_text: 'SYNTHETIC-HISTORY' }] }),
}));
vi.mock('@/data/treatmentTemplates.json', () => ({
  default: { general: Object.fromEntries(['medications', 'examinations', 'labs', 'followup'].map(key =>
    [key, [{ id: key, title: key, body: 'SYNTHETIC-' + key, tags: ['SYNTHETIC-TAG'] }]],
  )) },
}));

function setup(defaultOpen = true) {
  const onChange = vi.fn();
  const orders = vi.fn();
  const undo = vi.fn();
  const view = (visitKey: number, disabled = false, code = 'SYNTHETIC', canUndo = false, text = '  ORIGINAL  ') => (
    <ThemeProvider>
      <TreatmentSection defaultOpen={defaultOpen} value={text} onChange={onChange} onMedicationsChange={orders}
        doctorId={1} icd10Code={code} visitKey={visitKey} disabled={disabled}
        onUndoInsertion={canUndo ? undo : undefined} />
    </ThemeProvider>
  );
  const { rerender } = render(view(1));
  return { onChange, orders, undo, view, rerender };
}

function click(name: string | RegExp) {
  // Match literal controls by their visible label before computing the
  // accessible name. Pattern queries can include text from several nodes.
  if (typeof name === 'string') {
    const button = screen.getByText(name).closest('button');
    expect(button).toHaveRole('button');
    expect(button).toHaveAccessibleName(name);
    expect(button).toBeVisible();
    fireEvent.click(button!);
    return;
  }
  fireEvent.click(screen.getByRole('button', { name }));
}

describe('treatment source boundaries', () => {
  beforeEach(() => { saved.reviewed = false; });

  it('reveals the inserted text and undo action when launched from a collapsed treatment section', () => {
    saved.reviewed = true;
    const { onChange, orders, undo, view, rerender } = setup(false);
    const section = screen.getByRole('button', { name: /Лечение/ });
    expect(section).toHaveAttribute('aria-expanded', 'false');
    click('Шаблоны и фразы');
    click('Вставить в план лечения');
    const inserted = onChange.mock.calls[0]![0];
    rerender(view(1, false, 'SYNTHETIC', true, inserted));
    expect(section).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByDisplayValue(/SYNTHETIC-SAVED/)).toBeVisible();
    click('Отменить вставку');
    expect(undo).toHaveBeenCalledTimes(1);
    expect(orders).not.toHaveBeenCalled();
  });

  it('keeps historical phrases read-only in the visit and explains missing diagnosis codes', () => {
    const { view, rerender, onChange } = setup();
    click('Шаблоны и фразы');
    click(/Фразы из прошлых приёмов/);
    expect(screen.getByText('SYNTHETIC-HISTORY')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Вставить/ })).toBeNull();
    rerender(view(2, false, ''));
    click(/Фразы из прошлых приёмов/);
    expect(screen.getByText(/укажите код МКБ-10/i)).toBeVisible();
    expect(screen.queryByText('SYNTHETIC-HISTORY')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('requires a reviewed saved template and preserves the reviewed revision', () => {
    const { onChange, orders, rerender, view } = setup();
    click('Шаблоны и фразы');
    click(/SYNTHETIC-SAVED/);
    expect(screen.queryByRole('button', { name: /Вставить/ })).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    click('Отмена');
    saved.reviewed = true;
    rerender(view(1));
    click('Вставить в план лечения');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('  ORIGINAL  \n\nSYNTHETIC-SAVED',
      { source: 'section_template', templateId: '42', templateRevision: 7 });
    expect(orders).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('inserts only explicit medication example text, never lab, examination or follow-up orders', () => {
    const { onChange, orders, undo, rerender, view } = setup();
    click('Шаблоны и фразы');
    click('Встроенные примеры');
    for (const section of ['Обследования', 'Анализы', 'Контроль']) {
      click(section);
      expect(within(screen.getByRole('dialog')).getByText(/только для справки\./i)).toBeVisible();
      expect(screen.queryByRole('button', { name: /Вставить/ })).toBeNull();
    }
    expect(onChange).not.toHaveBeenCalled();
    click('Медикаменты');
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'NO-MATCH' } });
    expect(screen.queryByRole('button', { name: /Вставить/ })).toBeNull();
    fireEvent.change(search, { target: { value: 'synthetic-tag' } });
    click('Вставить в план лечения');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('  ORIGINAL  \n\n---\nSYNTHETIC-medications',
      { source: 'template', templateId: 'medications' });
    expect(orders).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(view(1, false, 'SYNTHETIC', true));
    click('Отменить вставку');
    expect(undo).toHaveBeenCalledTimes(1);
    rerender(view(1));
    expect(screen.queryByText('Отменить вставку')).toBeNull();
    click('Шаблоны и фразы');
    rerender(view(1, true, 'SYNTHETIC', true));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Отменить вставку')).toBeNull();
    expect(screen.getByRole('button', { name: 'Шаблоны и фразы' })).toBeDisabled();
  });
});
