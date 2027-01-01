/**
 * DERMAHOTKEY-FE-002 regression: the panel used to pass a no-op
 * `handleTabChange` into useDermaHotkeys, so Ctrl/Cmd+1..4 called
 * preventDefault and logged a switch while `activeTab` never changed.
 *
 * The hook is mocked only to capture the callback the panel wires; the
 * assertion is that invoking that captured callback actually switches the
 * rendered tab (the queue panel disappears).
 */
import { act, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hotkeyCapture = vi.hoisted(() => ({
  options: null as null | { handleTabChange?: (tab: string) => void },
}));

vi.mock('../../api/client', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}));
vi.mock('../../api/runtime', () => ({
  getApiBaseUrl: () => 'http://synthetic.test/api/v1',
  getApiOrigin: () => 'http://synthetic.test',
}));
vi.mock('../../utils/tokenManager', () => ({
  default: { getAccessToken: vi.fn() },
}));
vi.mock('../../utils/canonicalVisit', () => ({
  resolveCanonicalVisitId: async (row: { visit_id?: unknown }) =>
    (row?.visit_id ?? null) as string | number | null,
}));
vi.mock('../../utils/logger', () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));
vi.mock('../../services/notify', () => ({
  default: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('../../services/queue', () => ({
  queueService: { completeVisit: vi.fn(), callNextWaiting: vi.fn(), startVisit: vi.fn() },
}));
vi.mock('../../services/print', () => ({
  printService: { printPrescription: vi.fn() },
}));
vi.mock('../../services/panelPrint', () => ({
  printPanelTicket: vi.fn(),
}));
vi.mock('../../stores/auth', () => ({
  getState: () => ({ token: null, profile: null }),
  subscribe: () => () => undefined,
}));
vi.mock('../../components/emr-v2/EMRContainerV2', () => ({
  EMRContainerV2: () => <div data-testid="emr-editor" />,
}));
vi.mock('../../components/dermatology/DermaVisitGallery', () => ({
  default: () => <div data-testid="derma-gallery" />,
}));
vi.mock('../../components/QueueIntegration', () => ({
  default: () => <div data-testid="queue-integration" />,
}));
vi.mock('../../components/tables/EnhancedAppointmentsTable', () => ({
  default: () => <div data-testid="appointments-table" />,
}));
vi.mock('../../components/dermatology/DermaPatientsTab', () => ({
  default: () => <div data-testid="patients-tab" />,
}));
vi.mock('../../components/ai/AIAssistant', () => ({ default: () => <div /> }));
vi.mock('../../components/VisitTimeline', () => ({ default: () => <div /> }));
vi.mock('../../components/doctor/AppointmentSummaryBar', () => ({ default: () => <div /> }));
vi.mock('../../components/common/EditPatientModal', () => ({ default: () => <div /> }));
vi.mock('../../components/common/ScheduleNextModal', () => ({
  default: () => <div data-testid="schedule-next-modal" />,
}));
vi.mock('../../components/common/SessionWarningModal', () => ({ default: () => <div /> }));
vi.mock('../../components/common/ConfirmDialog', () => ({
  useConfirm: () => [() => Promise.resolve(true), null],
}));
vi.mock('../../hooks/useSessionTimeoutWarning', () => ({
  useSessionTimeoutWarning: () => undefined,
}));
vi.mock('../../hooks/useDermaHotkeys', () => ({
  useDermaHotkeys: (options: { handleTabChange?: (tab: string) => void }) => {
    hotkeyCapture.options = options;
  },
}));
vi.mock('../../hooks/useVisitLifecycle', () => ({ useVisitLifecycle: vi.fn() }));
vi.mock('../../useDermatologyPatientHistory', () => ({
  useDermatologyPatientHistory: () => ({
    appointments: [],
    skinExaminations: [],
    cosmeticProcedures: [],
    skinExaminationsTotal: 0,
    cosmeticProceduresTotal: 0,
    hasMoreExaminations: false,
    hasMoreProcedures: false,
    loadingMoreExaminations: false,
    loadingMoreProcedures: false,
    loadMoreExaminations: () => undefined,
    loadMoreProcedures: () => undefined,
    loading: false,
    ready: true,
    error: null,
    reload: () => undefined,
  }),
}));

import { api } from '../../api/client';
import tokenManager from '../../utils/tokenManager';
import { renderWithProviders } from '../../test/renderWithProviders';
import DermatologistPanelUnified from '../DermatologistPanelUnified';

const mockedGet = vi.mocked(api.get);
const mockedToken = vi.mocked(tokenManager.getAccessToken);

beforeEach(() => {
  vi.clearAllMocks();
  hotkeyCapture.options = null;
  mockedToken.mockReturnValue('derma-hotkey-token');
  mockedGet.mockImplementation(async (url: unknown) => {
    const path = String(url);
    if (path === '/registrar/queues/today') {
      return { data: { queues: [] }, status: 200 } as never;
    }
    if (path === '/registrar/services') {
      return { data: { services_by_group: {} }, status: 200 } as never;
    }
    if (path.startsWith('/doctor/dermatology/queue/today')) {
      return { data: { entries: [] }, status: 200 } as never;
    }
    throw new Error(`unexpected GET ${path}`);
  });
});

describe('DermatologistPanelUnified hotkey wiring', () => {
  it('switches the real tab when the hotkey callback fires (pre-fix: no-op callback)', async () => {
    renderWithProviders(<DermatologistPanelUnified />, {
      routerProps: { initialEntries: ['/doctor/dermatology'] },
    });

    await screen.findByTestId('queue-integration');
    expect(hotkeyCapture.options?.handleTabChange).toBeTypeOf('function');

    await act(async () => {
      hotkeyCapture.options?.handleTabChange?.('visit');
    });

    await waitFor(() => {
      expect(screen.queryByTestId('queue-integration')).toBeNull();
    });
  });
});
