/**
 * REG-FE-056 — registrar queue ticket identity belongs to the backend.
 * These are synthetic UI fixtures; never use production patient records.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Appointment } from '../../../types/domain/clinic';
import type { AppointmentRow } from '../appointmentsTableContracts';
import { buildAppointmentsTableColumns, useAppointmentsTableRenderers } from '../appointmentsTableColumns';
import { getLocalDateString } from '../../../utils/dateUtils';
import { generateCSV } from '../../../pages/registrar/registrarCsv';
import { adaptQueueEntry } from '../../../pages/registrar/registrarQueueAdapter';
import { computeRegistrarWorklistRows } from '../../../pages/registrar/registrarWorklistRows';

vi.mock('../../ui/macos', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../ui/macos')>();
  return {
    ...actual,
    Tooltip: ({ children }: { children: ReactNode }) => children,
  };
});

afterEach(() => cleanup());

const t = (key: string) => key;

const renderTicket = (row: Record<string, unknown>, otherRows: Record<string, unknown>[] = [], strict = true) => {
  const { result } = renderHook(() => useAppointmentsTableRenderers({
    t,
    services: {},
    data: [...otherRows, row] as unknown as AppointmentRow[],
    preferCanonicalQueueNumber: strict,
  }));
  render(<div>{result.current.renderQueueNumbers(row as unknown as Appointment)}</div>);
};

const renderStatusBadge = (status: string) => {
  const { result } = renderHook(() => useAppointmentsTableRenderers({
    t,
    services: {},
    data: [] as unknown as AppointmentRow[],
    preferCanonicalQueueNumber: true,
  }));
  render(<div>{result.current.renderStatus(status)}</div>);
};

const getBadge = () => document.querySelector('.status-badge') as HTMLElement;

describe('REG-FE-056: registrar ticket column', () => {
  it('keeps the actual backend ticket number on a historical date instead of the row index', () => {
    const oldDate = '2020-01-20';
    renderTicket(
      {
        id: 501,
        date: oldDate,
        appointment_date: oldDate,
        queue_number: 17,
        queue_numbers: [{ number: 17, queue_tag: 'cardiology', status: 'served' }],
        cabinet: '205',
      },
      [{ id: 500, date: oldDate, appointment_date: oldDate, queue_number: 3 }],
    );
    expect(screen.getByText('17')).toBeTruthy();
    expect(screen.queryByText('#2')).toBeNull();
    expect(screen.queryByText('205')).toBeNull();
  });

  it('keeps an assigned future-date ticket instead of inventing a display index', () => {
    const futureDate = '2099-01-20';
    renderTicket({
      id: 502,
      date: futureDate,
      appointment_date: futureDate,
      queue_number: 8,
      queue_numbers: [{ number: 8, queue_tag: 'lab', status: 'waiting' }],
      cabinet: '205',
    });
    expect(screen.getByText('8')).toBeTruthy();
    expect(screen.queryByText('#1')).toBeNull();
  });

  it('does not fabricate a queue number from row order when no ticket is supplied', () => {
    const date = getLocalDateString();
    renderTicket({
      id: 503,
      date,
      appointment_date: date,
      queue_number: null,
      queue_numbers: [],
      cabinet: '205',
    });
    expect(screen.getByText('registrarPanel.rp_queue_no_ticket')).toBeTruthy();
    expect(screen.queryByText('1')).toBeNull();
    expect(screen.queryByText('205')).toBeNull();
  });

  it('retains the previous default for other screens that did not opt into the registrar ticket contract', () => {
    const today = getLocalDateString();
    renderTicket({
      id: 504,
      date: today,
      appointment_date: today,
      queue_number: null,
      queue_numbers: [],
    }, [], false);
    expect(screen.getByText('1')).toBeTruthy();
    expect(screen.queryByText('—')).toBeNull();
  });

  it.each([0, '0'])('does not display an unassigned backend fallback number %s as a real ticket', (sentinel) => {
    const today = getLocalDateString();
    renderTicket({
      id: 505,
      date: today,
      appointment_date: today,
      queue_number: sentinel,
      queue_numbers: [{ number: sentinel, queue_tag: 'cardiology', status: 'waiting' }],
      daily_queue_id: null,
    });
    expect(screen.getByText('registrarPanel.rp_queue_no_ticket')).toBeTruthy();
    expect(screen.queryByText(String(sentinel))).toBeNull();
  });

  it('keeps the supplied queue_numbers fallback when the selected row has no top-level ticket', () => {
    const today = getLocalDateString();
    renderTicket({
      id: 506,
      date: today,
      appointment_date: today,
      queue_number: null,
      queue_numbers: [{ number: 12, queue_tag: 'lab', status: 'waiting' }],
    });
    expect(screen.getByText('12')).toBeTruthy();
    expect(screen.queryByText('—')).toBeNull();
  });


  it('REG-FE-057: queue badge status belongs to the selected queue tag, not a same-number ticket from another queue', () => {
    renderTicket({
      id: 507,
      date: getLocalDateString(),
      queue_number: 7,
      queue_tag: 'ecg',
      queue_numbers: [
        { number: 7, queue_tag: 'cardiology', status: 'served' },
        { number: 7, queue_tag: 'ecg', status: 'waiting' },
      ],
    });
    expect(screen.getByTitle('№7')).toHaveAttribute('data-queue-status', 'waiting');
  });

  it('REG-FE-057: ambiguous equal-number tickets do not borrow an unrelated queue status', () => {
    renderTicket({
      id: 508,
      date: getLocalDateString(),
      queue_number: 7,
      queue_numbers: [
        { number: 7, queue_tag: 'cardiology', status: 'served' },
        { number: 7, queue_tag: 'ecg', status: 'waiting' },
      ],
    });
    expect(screen.getByTitle('№7')).toHaveAttribute('data-queue-status', 'unknown');
  });

  it('REG-FE-057: an explicit backend-selected queue_number_status takes precedence', () => {
    renderTicket({
      id: 509,
      date: getLocalDateString(),
      queue_number: 7,
      queue_number_status: 'called',
      queue_tag: 'ecg',
      queue_numbers: [{ number: 7, queue_tag: 'ecg', status: 'served' }],
    });
    expect(screen.getByTitle('№7')).toHaveAttribute('data-queue-status', 'called');
  });

});

// REG-FE-052 / REG-FE-057 (registrar audit ledger 3803) — truthful status
// vocabulary and queue-identity badge resolution.
describe('REG-FE-052: canonical queue statuses are never mislabeled as scheduled', () => {
  it.each(['in_service', 'diagnostics', 'incomplete', 'rescheduled'])(
    'renders the canonical status %s with its own palette, not the scheduled badge',
    (status) => {
      renderStatusBadge(status);
      // The scheduled badge carries the localized 'planned' text; a truthful
      // badge must not reuse it for a different lifecycle stage.
      const badge = getBadge();
      expect(badge.textContent).not.toContain('eat_status_scheduled');
      expect(badge.textContent).not.toContain('eat_status_plan');
    },
  );

  it('an unknown future status shows its raw value instead of inventing scheduled', () => {
    renderStatusBadge('some_future_status');
    expect(getBadge().textContent).toContain('some_future_status');
  });
});

describe('REG-FE-057: badge status resolves by queue identity, not by number alone', () => {
  it('two queues with the same ticket number resolve the status of the daily queue that owns the row', () => {
    renderTicket(
      {
        id: 601,
        date: getLocalDateString(),
        appointment_date: getLocalDateString(),
        queue_number: 1,
        daily_queue_id: 77,
        queue_numbers: [
          { number: 1, queue_tag: 'cardiology', status: 'served', daily_queue_id: 12 },
          { number: 1, queue_tag: 'lab', status: 'waiting', daily_queue_id: 77 },
        ],
      },
      [],
    );
    // The row belongs to daily queue 77 (lab): the badge must take lab's
    // status, never borrow cardiology's same-number status.
    const badge = document.querySelector('[data-queue-status]') as HTMLElement;
    expect(badge.getAttribute('data-queue-status')).toBe('waiting');
  });

  it('falls back to queue_tag matching when the daily queue id is absent', () => {
    renderTicket(
      {
        id: 602,
        date: getLocalDateString(),
        appointment_date: getLocalDateString(),
        queue_number: 1,
        queue_tag: 'lab',
        queue_numbers: [
          { number: 1, queue_tag: 'cardiology', status: 'served' },
          { number: 1, queue_tag: 'lab', status: 'waiting' },
        ],
      },
      [],
    );
    const badge = document.querySelector('[data-queue-status]') as HTMLElement;
    expect(badge.getAttribute('data-queue-status')).toBe('waiting');
  });
});

it('labels CSV row order separately from the backend ticket and excludes unassigned values', () => {
  const [headers, issued, unallocated] = generateCSV([
    { queue_number: 17, cabinet: '6' },
    { queue_number: 0, cabinet: '6' },
  ], { includeQueueNumber: true }).split('\n');
  expect(headers).toMatch(/^№ строки,№ талона,/);
  expect(issued).toMatch(/^"1","17",/);
  expect(unallocated).toMatch(/^"2","",/);
});

it('selects issued tickets in an aggregate after an unnumbered visit', () => {
  renderTicket({ id: 721, queue_number: 0, queue_numbers: [
    { number: 0, queue_tag: 'procedures' },
    { number: 7, queue_tag: 'ecg' },
    { number: 9, queue_tag: 'lab' },
  ] });
  expect(screen.getByText('7')).toBeTruthy();
  expect(screen.getByText('+1')).toBeTruthy();
  expect(screen.queryByText('0')).toBeNull();
});

it('exports issued numbers from all departments, even when different queues both have ticket 1', () => {
  const [header, row] = generateCSV([{ queue_numbers: [
    { number: 0, queue_tag: 'procedures' },
    { number: 1, queue_name: 'ЭКГ' },
    { number: 1, queue_name: 'Лаборатория' },
  ] }], { includeQueueNumber: true }).split('\n');
  expect(header).toContain('№ талона');
  expect(row).toMatch(/^"1","ЭКГ: 1; Лаборатория: 1",/);
});


describe('registrar online intake direction', () => {
  it.each([null, 'cardiology'])('uses the display hint in tab %s without assigning it', (activeTab) => {
    const row = adaptQueueEntry({
      id: 501,
      patient_name: 'SYNTHETIC-QR',
      queue_entry_id: 501,
      number: 1,
      queue_position: 1,
      queue_cabinet: '6',
      online_direction_code: 'K01',
      source: 'online',
      services: [],
      service_codes: [],
      service_details: [],
    }, { queue_tag: 'cardiology' }, {}, getLocalDateString(), 'unknown');
    expect(row?.services).toEqual([]);
    expect(row?.service_codes).toEqual([]);
    expect(row?.service_details).toEqual([]);
    const [visible] = computeRegistrarWorklistRows({
      appointments: [row as unknown as Appointment],
      activeTab,
      statusFilter: null,
      searchQuery: '',
      queueProfiles: [],
      services: {},
      fallbackPatientLabel: 'unknown',
    }) as unknown as AppointmentRow[];
    const { result } = renderHook(() => useAppointmentsTableRenderers({
      t, services: {}, data: [visible], preferCanonicalQueueNumber: true,
    }));
    const column = buildAppointmentsTableColumns({
      t, isDoctorView: false, showCheckboxes: false, selectedRows: new Set(),
      paginatedData: [visible], handleRowSelect: () => {}, handleSelectAll: () => {},
      ...result.current, formatPhoneNumber: value => value, getDisplayAmount: () => 0,
    }).find(item => item.key === 'services');
    const cell = column?.render;
    expect(cell).toBeDefined();
    render(<div>{cell?.(null, visible, 0)}</div>);
    expect(screen.getByText('K01')).toBeTruthy();
  });
});

describe('registrar daily worklist layout', () => {
  const getColumns = (isDoctorView = false, onActionClick = () => {}, compact = true) => {
    const { result } = renderHook(() => useAppointmentsTableRenderers({
      t,
      services: {},
      data: [] as AppointmentRow[],
      preferCanonicalQueueNumber: true,
    }));
    return buildAppointmentsTableColumns({
      t,
      isDoctorView,
      compactRegistrarWorklist: compact,
      registrarWorklist: !isDoctorView,
      showCheckboxes: false,
      selectedRows: new Set(),
      paginatedData: [],
      handleRowSelect: () => {},
      handleSelectAll: () => {},
      onActionClick,
      ...result.current,
      formatPhoneNumber: (phone) => phone,
      getDisplayAmount: (record) => Number(record.cost ?? 0),
    });
  };

  it.each([false, true])('keeps a visible payment opener for focus return (compact %s)', (compact) => {
    const row: AppointmentRow = {
      id: 401,
      remaining_amount: 10000,
      available_actions: ['mark_paid'],
      grouped_records: [
        { visit_id: 401, available_actions: ['mark_paid'] },
        { visit_id: 402, available_actions: [] },
      ],
    };
    const onActionClick = vi.fn(() => document.activeElement);
    const column = getColumns(false, onActionClick, compact).find(({ key }) => key === 'actions');
    const { container } = render(<div>{column?.render?.(null, row, 0)}</div>);
    const pay = screen.getByText('misc.eat_payment');
    const menu = container.querySelector('details');
    if (compact) {
      expect(menu).toBeTruthy();
      menu!.open = true;
      pay.focus();
    }
    fireEvent.mouseDown(pay);
    fireEvent.click(pay);
    expect(onActionClick).toHaveBeenCalledOnce();
    expect(onActionClick.mock.results[0].value).toBe(compact ? menu?.querySelector('summary') : pay);
    if (compact) expect(menu?.open).toBe(false);
  });

  it.each([false, true])('keeps the server currency on verified totals (compact %s)', (compact) => {
    const row: AppointmentRow = { id: 401, cost: 42000, currency: 'KZT', remaining_amount: 27000 };
    const column = getColumns(false, vi.fn(), compact).find(({ key }) => key === (compact ? 'payment_type' : 'cost'));
    const { container } = render(<div>{column?.render?.(null, row, 0)}</div>);
    expect(container).toHaveTextContent('KZT');
    expect(container).not.toHaveTextContent('misc.eat_amount_with_currency');
    if (compact) expect(container.querySelector('.eat-worklist-payment-balance')).toHaveTextContent('KZT');
  });

  it('uses six daily-action columns in the recommended order', () => {
    const columns = getColumns();
    expect(columns.map(({ key }) => key)).toEqual([
      'queue_number', 'patient_fio', 'queue_doctor_name', 'status', 'payment_type', 'actions',
    ]);
  });

  it('keeps a single visit service and date available in the patient disclosure', () => {
    const row: AppointmentRow = {
      id: 410,
      patient_fio: 'SYNTHETIC-TABLE',
      queue_number: 12,
      queue_name: 'Кардиология',
      service_name: 'SYNTHETIC ECG',
      appointment_date: '2026-04-15',
      appointment_time: '10:30',
    };
    const patientColumn = getColumns().find(({ key }) => key === 'patient_fio');
    const content = patientColumn?.render?.(row.patient_fio, row, 0);
    const { container } = render(<div>{content}</div>);

    fireEvent.click(screen.getByText('misc.eat_more'));
    const disclosure = container.querySelector('.eat-worklist-disclosure-body');
    expect(disclosure?.textContent).toContain('SYNTHETIC ECG');
    expect(disclosure?.textContent).toContain('2026-04-15');
    expect(disclosure?.textContent).toContain('10:30');
  });

  it('keeps doctor tables in their existing separate-record layout', () => {
    const keys = getColumns(true).map(({ key }) => key);
    expect(keys).not.toContain('patient_phone');
    expect(keys).not.toContain('patient_address');
    expect(keys).toContain('patient_birth_year');
    expect(keys).toContain('visit_type');
    expect(keys).not.toContain('queue_doctor_name');
  });

  it('expands each all-departments ticket with its own doctor, room, service and status', () => {
    const row: AppointmentRow = {
      id: 401,
      patient_fio: 'SYNTHETIC-TABLE',
      patient_phone: '+998000000000',
      patient_birth_year: 1990,
      address: 'Тестовый адрес',
      grouped_records: [
        {
          visit_id: 401,
          queue_number: 4,
          queue_name: 'Кардиология',
          queue_tag: 'cardiology',
          doctor_name: 'Кардиолог Б',
          queue_cabinet: '202',
          services: [{ name: 'ЭКГ' }],
          record_date: '2026-04-15',
          appointment_time: '10:00',
          status: 'waiting',
          payment_status: 'pending',
          cost: 12000,
        },
        {
          visit_id: 402,
          queue_number: 5,
          queue_name: 'Лаборатория',
          queue_tag: 'lab',
          doctor_name: 'Лаборант',
          queue_cabinet: '310',
          services: [{ name: 'Общий анализ крови' }],
          record_date: '2026-04-15',
          appointment_time: '10:15',
          status: 'confirmed',
          payment_status: 'paid',
          cost: 18000,
        },
      ],
    };
    const patientColumn = getColumns().find(({ key }) => key === 'patient_fio');
    const content = patientColumn?.render?.(row.patient_fio, row, 0);
    const { container } = render(<div>{content}</div>);

    fireEvent.click(screen.getByText('misc.eat_more · 2'));

    const disclosure = container.querySelector('.eat-worklist-disclosure-body');
    expect(disclosure?.textContent).toContain('Кардиология: №4');
    expect(disclosure?.textContent).toContain('Кардиолог Б');
    expect(disclosure?.textContent).toContain('202');
    expect(disclosure?.textContent).toContain('ЭКГ');
    expect(disclosure?.textContent).toContain('10:00');
    expect(disclosure?.textContent).toContain('Лаборатория: №5');
    expect(disclosure?.textContent).toContain('Общий анализ крови');
    expect(disclosure?.textContent).toContain('Тестовый адрес');
  });

  it('routes an unlinked single QR row from the compact list to the shared card-choice action', () => {
    const onActionClick = vi.fn();
    const row = {
      id: 4317,
      queue_entry_id: 4317,
      record_kind: 'online_queue',
      source_kind: 'online',
      patient_id: null,
      patient_fio: 'SYNTHETIC-QR',
      grouped_records: [],
    } as unknown as AppointmentRow;
    const actionColumn = getColumns(false, onActionClick).find(({ key }) => key === 'actions');

    render(<div>{actionColumn?.render?.(null, row, 0)}</div>);
    fireEvent.click(screen.getByLabelText('misc.eat_more'));
    fireEvent.click(screen.getByRole('button', { name: 'misc.acm_add_service_today' }));

    expect(onActionClick).toHaveBeenCalledWith('add_service_today', row, expect.anything());
  });

  it('does not implicitly choose a patient from a multi-record aggregate row', () => {
    const onActionClick = vi.fn();
    const row = {
      id: 4317,
      record_kind: 'online_queue',
      source_kind: 'online',
      patient_id: 4317,
      grouped_records: [{ record_id: 4317 }, { record_id: 4318 }],
      grouped_record_refs: [
        { record_kind: 'online_queue', record_id: 4317 },
        { record_kind: 'online_queue', record_id: 4318 },
      ],
    } as unknown as AppointmentRow;
    const actionColumn = getColumns(false, onActionClick).find(({ key }) => key === 'actions');

    render(<div>{actionColumn?.render?.(null, row, 0)}</div>);
    fireEvent.click(screen.getByLabelText('misc.eat_more'));

    expect(screen.queryByRole('button', { name: 'misc.acm_add_service_today' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'registrarPanel.addToday' })).toBeNull();
  });

  it('keeps ordinary patient booking from the compact list for a non-QR record', () => {
    const onActionClick = vi.fn();
    const row = {
      id: 99,
      record_kind: 'visit',
      source_kind: 'desk',
      patient_id: 999,
      grouped_records: [],
    } as unknown as AppointmentRow;
    const actionColumn = getColumns(false, onActionClick).find(({ key }) => key === 'actions');

    render(<div>{actionColumn?.render?.(null, row, 0)}</div>);
    fireEvent.click(screen.getByLabelText('misc.eat_more'));
    fireEvent.click(screen.getByRole('button', { name: 'registrarPanel.addToday' }));

    expect(onActionClick).toHaveBeenCalledWith('add_today', row, expect.anything());
  });

  it.each([true, false])('offers only preview for retained rows (compact=%s)', compactRegistrarWorklist => {
    const { result } = renderHook(() => useAppointmentsTableRenderers({
      t, services: {}, data: [], preferCanonicalQueueNumber: true,
    }));
    const onActionClick = vi.fn();
    const columns = buildAppointmentsTableColumns({
      t, isDoctorView: false, compactRegistrarWorklist, viewOnly: true, showCheckboxes: false,
      selectedRows: new Set(), paginatedData: [], handleRowSelect: vi.fn(), handleSelectAll: vi.fn(),
      onActionClick, ...result.current, formatPhoneNumber: phone => phone, getDisplayAmount: () => 0,
    });
    const row = { id: 7, remaining_amount: 50000, available_actions: ['payment', 'transfer_queue'] } as AppointmentRow;
    render(<div>{columns.find(column => column.key === 'actions')?.render?.(null, row, 0)}</div>);
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'misc.eat_view' }));
    expect(onActionClick).toHaveBeenCalledWith('view', row, expect.anything());
  });

  it('offers transfer only for a backend-approved doctor ticket in the registrar worklist', () => {
    const { result } = renderHook(() => useAppointmentsTableRenderers({
      t,
      services: {},
      data: [] as AppointmentRow[],
      preferCanonicalQueueNumber: true,
    }));
    const onActionClick = vi.fn();
    const columns = buildAppointmentsTableColumns({
      t,
      isDoctorView: false,
      compactRegistrarWorklist: true,
      showCheckboxes: false,
      selectedRows: new Set(),
      paginatedData: [],
      handleRowSelect: () => {},
      handleSelectAll: () => {},
      onActionClick,
      ...result.current,
      formatPhoneNumber: (phone) => phone,
      getDisplayAmount: () => 0,
    });
    const actionColumn = columns.find((column) => column.key === 'actions');
    const row = {
      id: 42,
      queue_numbers: [{ queue_entry_id: 101, available_actions: ['transfer_queue'] }],
    } as unknown as AppointmentRow;
    render(<div>{actionColumn?.render?.(null, row, 0)}</div>);
    fireEvent.click(screen.getByLabelText('misc.eat_more'));
    fireEvent.click(screen.getByRole('button', { name: 'registrarPanel.rp_transfer_action' }));
    expect(onActionClick).toHaveBeenCalledWith('transfer_queue', row, expect.anything());

  });
});
