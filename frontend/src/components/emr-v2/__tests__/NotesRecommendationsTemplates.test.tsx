/**
 * #2775: exercise both actual sections, their actual panels and the shared hook.
 * The mock reflects the current service contract: a read without ICD returns
 * general and diagnosis-specific templates; a read with ICD returns general
 * and matching templates. This tests frontend routing and reuse, not SQL filtering.
 */
import React, { useState } from 'react';
import '@testing-library/jest-dom';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  delete: vi.fn(),
}));

vi.mock('../../../api/client', () => ({
  default: apiMocks,
}));

vi.mock('../../../stores/auth', () => ({
  getState: () => ({ profile: { id: 482 } }),
}));

import { ThemeProvider } from '../../../contexts/ThemeContext';
import { NotesSection } from '../sections/NotesSection';
import { RecommendationsSection } from '../sections/RecommendationsSection';

const generalPath = '/section-templates/recommendations?limit=10';
const icdPath = '/section-templates/recommendations?icd10_code=I10&limit=10';

const general = {
  id: 'synthetic-general', template_text: 'Synthetic general phrase',
  icd10_code: null, is_pinned: false, reviewed_at: '2027-01-01T00:00:00Z',
  template_revision: 1,
};
const specificI10 = {
  ...general, id: 'synthetic-i10', template_text: 'Synthetic I10 phrase',
  icd10_code: 'I10',
};
const specificI20 = {
  ...general, id: 'synthetic-i20', template_text: 'Synthetic I20 phrase',
  icd10_code: 'I20',
};

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function templateReads() {
  return apiMocks.get.mock.calls.map(([path]) => String(path))
    .filter(path => path.startsWith('/section-templates/'));
}

function Pair({ icd10Code }: { icd10Code: string }) {
  const [notes, setNotes] = useState('Existing notes');
  const [recommendations, setRecommendations] = useState('Existing recommendations');
  return (
    <ThemeProvider>
      <div data-testid="notes-section">
        <NotesSection value={notes} onChange={setNotes} defaultOpen />
      </div>
      <div data-testid="recommendations-section">
        <RecommendationsSection value={recommendations}
          onChange={setRecommendations} icd10Code={icd10Code} />
      </div>
    </ThemeProvider>
  );
}

function panelButton(section: 'notes' | 'recommendations') {
  return within(screen.getByTestId(`${section}-section`))
    .getByRole('button', { name: /Сохранённые шаблоны/ });
}

describe('#2775: real section and panel shared template reads', () => {
  it('shares the unfiltered request, reads I10 once and inserts only in notes', async () => {
    const generalRead = deferred<{ data: { templates: Array<typeof general | typeof specificI20> } }>();
    const icdRead = deferred<{ data: { templates: Array<typeof general | typeof specificI10> } }>();
    apiMocks.get.mockImplementation((path: string) => {
      if (path === generalPath) return generalRead.promise;
      if (path === icdPath) return icdRead.promise;
      if (path === '/users/me/preferences') return Promise.resolve({ data: {} });
      return Promise.reject(new Error(`Unexpected mocked GET: ${path}`));
    });

    const view = render(<Pair icd10Code="" />);
    // Both sections and both panels mount and share the same in-flight GET.
    expect(templateReads()).toEqual([generalPath]);
    await act(async () => {
      generalRead.resolve({ data: { templates: [general, specificI20] } });
      await generalRead.promise;
    });
    await waitFor(() => {
      expect(panelButton('notes')).toHaveTextContent('2');
      expect(panelButton('recommendations')).toHaveTextContent('2');
      expect(panelButton('notes')).toBeEnabled();
      expect(panelButton('recommendations')).toBeEnabled();
    });
    expect(templateReads()).toEqual([generalPath]);

    view.rerender(<Pair icd10Code="I10" />);
    expect(templateReads()).toEqual([generalPath, icdPath]);
    await act(async () => {
      icdRead.resolve({ data: { templates: [general, specificI10] } });
      await icdRead.promise;
    });
    await waitFor(() => {
      expect(panelButton('notes')).toHaveTextContent('2');
      expect(panelButton('recommendations')).toHaveTextContent('2');
      expect(panelButton('recommendations')).toBeEnabled();
    });

    fireEvent.click(panelButton('notes'));
    const notesDialog = await screen.findByRole('dialog');
    expect(within(notesDialog).getByText(general.template_text)).toBeInTheDocument();
    expect(within(notesDialog).getByText(specificI20.template_text)).toBeInTheDocument();
    expect(within(notesDialog).queryByText(specificI10.template_text)).toBeNull();
    const generalRow = within(notesDialog).getByText(general.template_text).closest('.doctor-templates-item');
    if (!(generalRow instanceof HTMLElement)) throw new Error('General template row is missing');
    fireEvent.click(within(generalRow).getByRole('button', { name: 'Быстрая вставка' }));
    expect(within(screen.getByTestId('notes-section')).getByRole('textbox')).toHaveValue('Existing notes\n\nSynthetic general phrase');
    expect(within(screen.getByTestId('recommendations-section')).getByRole('textbox')).toHaveValue('Existing recommendations');

    fireEvent.click(panelButton('recommendations'));
    const recommendationsDialog = await screen.findByRole('dialog');
    expect(within(recommendationsDialog).getByText(general.template_text)).toBeInTheDocument();
    expect(within(recommendationsDialog).getByText(specificI10.template_text)).toBeInTheDocument();
    expect(within(recommendationsDialog).queryByText(specificI20.template_text)).toBeNull();
    expect(templateReads()).toEqual([generalPath, icdPath]);
    expect(apiMocks.post).not.toHaveBeenCalled();
    expect(apiMocks.put).not.toHaveBeenCalled();
    expect(apiMocks.delete).not.toHaveBeenCalled();
  });
});
