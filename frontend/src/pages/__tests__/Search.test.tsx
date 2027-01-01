import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test/renderWithProviders';
import type { UserProfile } from '../../types/domain/auth';
import { api } from '../../api/client';
import Search from '../Search';

const session = { profile: null as UserProfile | null };
vi.mock('../../stores/auth', () => ({
  getState: () => session,
  subscribe: () => () => {},
  default: {
    getState: () => session,
    subscribe: () => () => {},
  },
}));

const patient = {
  id: 98462, first_name: 'DEMO', last_name: 'SYNTHETIC-SEARCH',
  created_at: '2026-01-01T00:00:00Z',
};
const visit = { id: 98480, doctor_id: 98881, patient_id: patient.id, status: 'open' };
const doctor = { role: 'Doctor', id: 98333, doctor_id: visit.doctor_id };

function Location() {
  const { pathname, search } = useLocation();
  return <output>{pathname}{search}</output>;
}

function renderSearch(profile: UserProfile = doctor) {
  session.profile = profile;
  renderWithProviders(<><Search /><Location /></>, {
    routerProps: { initialEntries: ['/clinical/search'] },
  });
}

function submit(query = 'SYNTHETIC') {
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: query } });
  fireEvent.submit(input.closest('form')!);
  return input;
}

afterEach(() => vi.restoreAllMocks());

describe('clinical search destinations', () => {
  it.each([
    [doctor, '/doctor?patientId=98462'],
    [{ role: 'Registrar' }, '/registrar?patientId=98462'],
    [{ role: 'Cashier' }, '/cashier?patientId=98462'],
    [{ role: 'Lab' }, '/clinical/pickup/98462'],
    [{ role: 'Admin' }, '/clinical/pickup/98462'],
    [{ ...doctor, specialty: 'dentist' }, '/doctor/dentistry?patientId=98462'],
  ] as const)('opens a patient in the correct workspace for %o', async (profile, path) => {
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] }).mockResolvedValue({ data: [] });
    renderSearch(profile);
    submit();
    fireEvent.click(await screen.findByText('SYNTHETIC-SEARCH DEMO'));
    expect(screen.getByText(path)).toBeInTheDocument();
  });

  it.each([
    ['Doctor', 'dentist', 'dentistry'],
    ['cardio', '', 'cardiology'],
    ['derma', '', 'dermatology'],
    ['dentist', '', 'dentistry'],
  ])('scopes %s lists to the active doctor and opens the exact visit', async (role, specialty, panel) => {
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] }).mockResolvedValue({ data: [visit] });
    renderSearch({ ...doctor, role, specialty });
    submit();
    const card = await screen.findByRole('button', { name: /98480/ });
    expect(get).toHaveBeenCalledWith('/visits/visits', expect.objectContaining({
      params: { patient_id: patient.id, doctor_id: visit.doctor_id, limit: 5 },
    }));
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(screen.getByText('/doctor/' + panel + '?patientId=98462&visitId=98480')).toBeInTheDocument();
  });

  it('keeps unsupported visits readable without a misleading action', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] }).mockResolvedValue({ data: [visit] });
    renderSearch({ role: 'Registrar', doctor_id: 99999 });
    submit();
    fireEvent.click(await screen.findByText(/98480/));
    expect(screen.queryByRole('button', { name: /98480/ })).toBeNull();
    expect(screen.getByText(/Переход недоступен/)).toBeVisible();
    expect(screen.getByText('/clinical/search')).toBeInTheDocument();
    expect(get.mock.calls[1][1]?.params).not.toHaveProperty('doctor_id');
  });
});

describe('identity and request boundaries', () => {
  it('finds a patient by exact ID even when the text endpoint and both visit lookups have no matches', async () => {
    const get = vi.spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/patients/98462') return { data: patient };
      if (path === '/visits/visits/98462') throw { response: { status: 404 } };
      return { data: [] };
    });
    renderSearch({ role: 'Registrar' });
    submit('98462');
    fireEvent.click(await screen.findByText('SYNTHETIC-SEARCH DEMO'));
    expect(screen.getByText('/registrar?patientId=98462')).toBeInTheDocument();
    expect(get).toHaveBeenCalledWith('/patients/98462', expect.objectContaining({ signal: get.mock.calls[0][1]?.signal }));
  });

  it.each([403, 404])('keeps independent text and visit matches when the patient ID lookup returns %i', async status => {
    const get = vi.spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/patients/98480') throw { response: { status } };
      if (path === '/patients/') return { data: [patient] };
      if (path === '/visits/visits/98480') return { data: { visit } };
      return { data: [] };
    });
    renderSearch({ ...doctor, specialty: 'cardiology' });
    submit('98480');
    await screen.findByRole('button', { name: /98480/ });
    expect(get).toHaveBeenCalledWith('/patients/98480', expect.anything());
    expect(screen.getAllByText('SYNTHETIC-SEARCH DEMO')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Повторить поиск/ })).toBeNull();
  });

  it('rejects a contradictory patient ID before the text DTO mapper strips the extra field', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ data: [{ ...patient, patient_id: 98555 }] });
    renderSearch();
    submit();
    await screen.findByRole('button', { name: /Повторить поиск/ });
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/SYNTHETIC-SEARCH/)).toBeNull();
  });

  it.each([{ ...patient, id: 98555 }, { ...patient, patient_id: 98555 }])(
    'rejects a mismatched exact patient response %o',
    async row => {
      vi.spyOn(api, 'get').mockImplementation(async path => {
        if (path === '/patients/98462') return { data: row };
        if (path === '/visits/visits/98462') throw { response: { status: 404 } };
        return { data: [] };
      });
      renderSearch();
      submit('98462');
      await screen.findByRole('button', { name: /Повторить поиск/ });
      expect(screen.queryByText(/SYNTHETIC-SEARCH|Ничего не найдено/)).toBeNull();
    },
  );

  it('aborts a pending exact patient lookup and ignores a delayed response after editing', async () => {
    let finish!: (result: { data: typeof patient }) => void;
    const get = vi.spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/patients/98462') return new Promise(resolve => { finish = resolve; });
      if (path === '/visits/visits/98462') throw { response: { status: 404 } };
      return { data: [] };
    });
    renderSearch();
    const input = submit('98462');
    await waitFor(() => expect(finish).toBeDefined());
    fireEvent.change(input, { target: { value: 'SYNTHETIC-NEXT' } });
    const exact = get.mock.calls.find(([path]) => path === '/patients/98462');
    expect(exact?.[1]?.signal?.aborted).toBe(true);
    await act(async () => finish({ data: patient }));
    expect(screen.queryByText(/SYNTHETIC-SEARCH/)).toBeNull();
  });

  it('keeps patient results but never uses the user id or sends an unscoped doctor request', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ data: [patient] });
    renderSearch({ role: 'Doctor', id: doctor.id });
    submit();
    await screen.findByText('SYNTHETIC-SEARCH DEMO');
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Не удалось загрузить все визиты/)).toBeInTheDocument();
    expect(screen.queryByText('Визиты (0)')).toBeNull();
  });

  it('distinguishes failed visits from empty results and retries without stale cards', async () => {
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] })
      .mockRejectedValueOnce({ response: { status: 403 } }).mockResolvedValueOnce({ data: [] });
    renderSearch();
    submit();
    await screen.findByText(/Не удалось загрузить все визиты/);
    expect(screen.getByText('SYNTHETIC-SEARCH DEMO')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Повторить поиск/ }));
    await screen.findByText('Ничего не найдено');
    expect(screen.queryByText('SYNTHETIC-SEARCH DEMO')).toBeNull();
  });

  it('never mixes responses when an edited query resolves in reverse order', async () => {
    let finish!: (data: { data: unknown[] }) => void;
    const get = vi.spyOn(api, 'get').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ data: [patient] }).mockResolvedValue({ data: [] });
    renderSearch();
    const input = submit('OLD');
    submit('NEW');
    expect(get.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await screen.findByText('SYNTHETIC-SEARCH DEMO');
    await act(async () => finish({ data: [{ ...patient, last_name: 'SYNTHETIC-OLD' }] }));
    expect(screen.queryByText(/SYNTHETIC-OLD/)).toBeNull();
    expect(get).toHaveBeenCalledTimes(3);
    fireEvent.change(input, { target: { value: 'CHANGED' } });
    expect(screen.queryByText('SYNTHETIC-SEARCH DEMO')).toBeNull();
  });

  it('ignores mismatched patient filters and unsafe ids', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient, { ...patient, id: -1 }] })
      .mockResolvedValue({ data: [{ ...visit, patient_id: 98000 }] });
    renderSearch({ ...doctor, specialty: 'cardiology' });
    submit();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    await screen.findByText(/Не удалось загрузить все визиты/);
    expect(screen.queryByText(/98480|#-1/)).toBeNull();
    expect(screen.getByText('SYNTHETIC-SEARCH DEMO')).toBeInTheDocument();
  });

  it('aborts outstanding visit requests on edit, including when the transport resolves after abort', async () => {
    let finish!: (data: { data: unknown[] }) => void;
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    renderSearch();
    const input = submit();
    await screen.findByText('SYNTHETIC-SEARCH DEMO');
    fireEvent.change(input, { target: { value: '' } });
    expect(get.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await act(async () => finish({ data: [visit] }));
    expect(screen.queryByText(/98480|SYNTHETIC-SEARCH/)).toBeNull();
  });

  it('rejects conflicting patient identities for one visit across numeric and list lookups', async () => {
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] })
      .mockResolvedValueOnce({ data: [visit] })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: { visit: { ...visit, patient_id: 98111 } } })
      .mockRejectedValueOnce({ response: { status: 404 } });
    renderSearch({ ...doctor, specialty: 'cardiology' });
    submit('98480');
    await screen.findByText(/Не удалось загрузить все визиты/);
    expect(screen.queryByText(/98480/)).toBeNull();
  });

  it('does not accept a direct visit response belonging to another visit', async () => {
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [] }).mockResolvedValueOnce({ data: { visit } })
      .mockRejectedValueOnce({ response: { status: 404 } });
    renderSearch({ ...doctor, specialty: 'dentist' });
    submit('98112');
    await screen.findByText(/Не удалось загрузить все визиты/);
    expect(screen.queryByText(/98480|Ничего не найдено/)).toBeNull();
  });

  it('handles a missing direct visit independently of a successful patient-id lookup', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] })
      .mockResolvedValueOnce({ data: [visit] }).mockRejectedValueOnce({ response: { status: 404 } });
    renderSearch({ ...doctor, specialty: 'dentist' });
    submit('98462');
    await screen.findByRole('button', { name: /98480/ });
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[1][1]?.params).toEqual({ patient_id: patient.id, doctor_id: visit.doctor_id, limit: 20 });
    expect(get.mock.calls[2][0]).toBe('/visits/visits/98462');
    expect(screen.queryByText(/Не удалось загрузить все визиты/)).toBeNull();
  });

  it.each(['00', '001', '1e3', '9007199254740992'])('never treats %s as a clinical id', async query => {
    const get = vi.spyOn(api, 'get').mockResolvedValue({ data: [] });
    renderSearch();
    submit(query);
    await screen.findByText('Ничего не найдено');
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('reports a malformed patient response without retaining earlier patient or visit results', async () => {
    vi.spyOn(api, 'get').mockResolvedValueOnce({ data: [patient] })
      .mockResolvedValueOnce({ data: [visit] }).mockResolvedValueOnce({ data: {} });
    renderSearch();
    submit();
    await screen.findByText(/98480/);
    submit('NEXT');
    await screen.findByRole('button', { name: /Повторить поиск/ });
    expect(screen.queryByText(/SYNTHETIC-SEARCH|98480|Ничего не найдено/)).toBeNull();
  });
});
