import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import FamilyRelationsCard from '../patient/FamilyRelationsCard';
import apiClient from '../../api/client';

const translate = (key: string) => key;
vi.mock('@/contexts/ThemeContext', () => ({ useTheme: () => ({}) }));
vi.mock('../../i18n/useTranslation', () => ({
  useTranslation: () => ({ t: translate }),
}));
vi.mock('../../api/client', () => {
  const client = { get: vi.fn(), post: vi.fn(), delete: vi.fn() };
  return { default: client, api: client };
});
vi.mock('../../utils/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const get = vi.mocked(apiClient.get);
const post = vi.mocked(apiClient.post);
const target = { id: 150, first_name: 'SYNTHETIC-Relative', last_name: 'DEV-DEMO-Search' };
const own = { id: 1, first_name: 'SYNTHETIC-Own', last_name: 'DEV-DEMO-Search' };

describe('family patient search uses the backend query contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    get.mockImplementation(async (url, config) => {
      if (url === '/patients/1/family') return { data: { family: [], is_relative_of: [] } } as never;
      const params = config?.params as { q?: string; limit?: number } | undefined;
      if (url === '/patients/' && params?.q === 'DEV-DEMO-Search' && params.limit === 10) {
        return { data: [target, own] } as never;
      }
      return { data: [{ id: 5, first_name: 'SYNTHETIC-Unrelated', last_name: 'DEV-DEMO-Other' }] } as never;
    });
  });

  it('searches by trimmed q beyond the first page, excludes current patient, and never links automatically', async () => {
    render(<FamilyRelationsCard patientId={1} patientName="SYNTHETIC-Own" canEdit />);
    fireEvent.click(await screen.findByRole('button', { name: 'patient.pat_fam_add' }));
    fireEvent.change(screen.getByLabelText('Search patient by name or phone'), {
      target: { value: ' DEV-DEMO-Search ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'patient.pat_fam_search_button' }));
    await waitFor(() => expect(get).toHaveBeenCalledWith('/patients/', {
      params: { q: 'DEV-DEMO-Search', limit: 10 },
    }));
    expect(await screen.findByText(/SYNTHETIC-Relative/)).toBeInTheDocument();
    expect(screen.queryByText(/SYNTHETIC-Unrelated/)).not.toBeInTheDocument();
    expect(screen.queryByText(/DEV-DEMO-Search SYNTHETIC-Own/)).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });
});
