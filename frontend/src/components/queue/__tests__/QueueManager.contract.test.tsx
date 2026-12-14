import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { normalizeSource } from '../../../test/contracts/source-contract-helper';

const ROOT = path.resolve(process.cwd(), 'src');
const read = (filePath: string) => normalizeSource(fs.readFileSync(path.join(ROOT, filePath), 'utf8'));

describe('Queue manager command contract', () => {
  it('hides physician call-next in registrar mode and keeps it out of queue rows', () => {
    const tableSource = read('components/queue/QueueTable.tsx');
    const managerSource = read('components/queue/ModernQueueManager.tsx');

    expect(managerSource).toContain('callNextPatientInQueue');
    expect(managerSource).toContain('onClick={callPatient}');
    expect(managerSource).toContain('title="Backend call-next command"');
    expect(managerSource).toContain('{!isRegistrarMode && <Button');
    expect(managerSource).toContain('if (isRegistrarMode) return;');
    expect(managerSource).toContain('{isRegistrarMode && canManage && receptionIsOpen && (');
    expect(managerSource).not.toContain('queueData?.is_open');
    expect(managerSource).not.toContain('onCallPatient={callPatient}');

    expect(tableSource).not.toContain('Button');
    expect(tableSource).not.toContain('{false && (');
    expect(tableSource).not.toContain('onCallPatient(entry)');
    expect(tableSource).not.toContain('entry.status === \'waiting\' && (');
  });

  it('uses backend-provided available specialists for queue doctor options', () => {
    const managerSource = read('components/queue/ModernQueueManager.tsx');

    expect(managerSource).toContain('specialists,');
    expect(managerSource).toContain('if (!Array.isArray(specialists) || specialists.length === 0) return []');
    expect(managerSource).toContain('d.specialty_display || d.specialty');
    expect(managerSource).not.toContain('fetch(\'/api/v1/queues/profiles/public\')');
    expect(managerSource).not.toContain('allowedSpecialties');
    expect(managerSource).not.toContain('normalizeSpecialty');
  });

  it('keeps registrar online queue doctor selection explicit before doctor-specific commands load', () => {
    const registrarSource = read('pages/RegistrarPanel.tsx');
    // PR-UI-13-5: the calendar slice (with the explicit doctor-selection note)
    // moved to pages/registrar/useRegistrarCalendar.ts.
    const calendarSource = read('pages/registrar/useRegistrarCalendar.ts');
    const queueViewSource = read('pages/registrar/views/QueueView.tsx');
    const managerSource = read('components/queue/ModernQueueManager.tsx');
    const tableSource = read('components/queue/QueueTable.tsx');

    expect(calendarSource).toContain('Выбор врача остаётся явным: URL-параметр или ручной выбор в очереди');
    // Decomp 6a: selectedDoctor prop moved to QueueView.jsx
    expect(queueViewSource).toContain('selectedDoctor={searchParams.get(\'doctor\') || \'\'}');

    expect(managerSource).toContain('const [internalDoctor, setInternalDoctor] = useState(\'\')');
    // #3856 review follow-up: controlled vs uncontrolled must be separated —
    // a passed selectedDoctor (INCLUDING the empty string) is authoritative;
    // only an absent prop (undefined) falls back to the internal choice.
    expect(managerSource).toContain('const effectiveDoctor = selectedDoctor !== undefined ? String(selectedDoctor) : internalDoctor');
    expect(managerSource).not.toContain('selectedDoctor !== undefined && selectedDoctor !== \'\'');
    expect(managerSource).toContain('if (!effectiveDoctor) {');
    expect(managerSource).not.toContain('setInternalDoctor(doctorOptions[0]');
    expect(managerSource).not.toContain('setInternalDoctor(specialists[0]');

    expect(tableSource).toContain('if (!effectiveDoctor) {');
    expect(tableSource).toContain('t?.selectDoctor || \'Выберите специалиста\'');
  });

  it('separates doctor queue controls from registrar QR and reception controls', () => {
    const integrationSource = read('components/QueueIntegration.tsx');
    const registrarQueueSource = read('pages/registrar/views/QueueView.tsx');
    const managerSource = read('components/queue/ModernQueueManager.tsx');

    expect(integrationSource).toContain('mode="doctor"');
    expect(registrarQueueSource).toContain('mode="registrar"');
    expect(managerSource).toContain('mode: \'doctor\' | \'registrar\'');
    expect(managerSource).toContain('const isRegistrarMode = mode === \'registrar\'');
    expect(managerSource).toContain('id="modern-queue-date"');
    expect(managerSource).toContain('onClick={loadQueue}');
    expect(managerSource).toContain('onClick={callPatient}');
    expect(managerSource).toContain('{isRegistrarMode && <div className="mqm-actions">');
    expect(managerSource).toContain('Boolean(selectedQueue?.opened_at)');
    expect(managerSource).toContain('expectedOpenedAt: selectedQueue?.opened_at');
    expect(managerSource).toContain('onGenerateQR={isRegistrarMode ? generateQR : undefined}');
  });

  it('binds doctor queues to the authenticated doctor instead of the QR-bookable catalog', () => {
    const integrationSource = read('components/QueueIntegration.tsx');
    const dentistSource = read('pages/DentistPanelUnified.tsx');

    expect(integrationSource).toContain('const doctorId = authProfile?.doctor_id || specialistId');
    expect(integrationSource).toContain('resolvedSpecialist ? [resolvedSpecialist] : []');
    expect(integrationSource).not.toContain('fetchAvailableSpecialists');
    expect(integrationSource).not.toContain('matchesQueueSpecialty');
    expect(integrationSource).not.toContain('availableSpecialists[0]');
    expect(dentistSource).toContain('specialistId={String(user?.doctor_id || \'\')}');
    expect(dentistSource).not.toContain('user?.specialist_id');
  });

  it('starts a called dentist visit from a manager action without adding queue-row commands', () => {
    const integrationSource = read('components/QueueIntegration.tsx');
    const managerSource = read('components/queue/ModernQueueManager.tsx');
    const tableSource = read('components/queue/QueueTable.tsx');
    const dentistSource = read('pages/DentistPanelUnified.tsx');
    const actionsSource = read('pages/dentist/useDentistActions.ts');

    expect(integrationSource).toContain('onStartVisit={onStartVisit}');
    expect(integrationSource).not.toContain('nullPatient');
    expect(integrationSource).toContain('doctorQueueSpecialty={specialty}');
    expect(managerSource).toContain('queueService.getTodayQueue(actionSpecialty)');
    expect(managerSource).toContain('onStartVisit(patient)');
    expect(managerSource).toContain('dental.dental_panel_start_visit_for');
    expect(dentistSource).toContain('onStartVisit={handleStartQueueVisit}');
    expect(actionsSource).toContain('queueService.startVisit(queueEntryId)');
    expect(actionsSource).toContain('doctor_queue_entry_id');
    expect(actionsSource).toContain('queue_entry_id');
    // Queue order remains controlled by call-next; no new per-row call or start action.
    expect(tableSource).not.toContain('Button');
    expect(tableSource).not.toContain('onStartVisit');
  });

  // RQ-11 (F-10): скачанный QR воспринимался как плакат, но токен имеет
  // ограниченный срок. Диалог обязан различать valid/expired/unspecified,
  // а скачиваемый PNG — нести подпись срока и пометку временного кода.
  it('keeps QR expiry honest in the dialog and on the downloaded PNG', () => {
    const managerSource = read('components/queue/ModernQueueManager.tsx');
    const helperSource = read('components/queue/qrExpiry.ts');

    // Диалог: срок классифицируется по серверному expires_at через pure-хелпер.
    expect(managerSource).toContain('resolveQrExpiryView');
    expect(managerSource).toContain('mqm_qr_expired');
    expect(managerSource).toContain('mqm_qr_limited');
    expect(managerSource).toContain('mqm-qr-expiry-expired');

    // Скачивание: PNG получает подписи срока/истечения и пометку временного кода.
    expect(managerSource).toContain('buildQrDownloadCaptions');
    expect(managerSource).toContain('mqm_qr_download_note');
    expect(managerSource).toContain('mqm_qr_download_expired');

    // Жесткая ru-RU локаль в expiry-строке заменена каноническими
    // dateUtils-форматтерами (клиник-таймзона Asia/Tashkent).
    expect(managerSource).not.toContain('toLocaleString(\'ru-RU\'');

    // Хелпер — presentation-only: не меняет TTL/защиты/контракт сервера.
    expect(helperSource).toContain('\'valid\' | \'expired\' | \'unspecified\'');
    expect(helperSource).not.toContain('expires_hours');
    expect(helperSource).not.toContain('single_use');
  });
});
