import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const wizardPath = path.resolve(__dirname, '../AppointmentWizardV2.tsx');
const wizardUtilsPath = path.resolve(__dirname, '../wizardUtils.ts');
const patientStepPath = path.resolve(__dirname, '../PatientStepV2.tsx');
const cartStepPath = path.resolve(__dirname, '../CartStepV2.tsx');
const serviceResolverPath = path.resolve(__dirname, '../../../utils/serviceCodeResolver.ts');

// UX Audit Stage 3 (Wizard issue 5.2):
// Helper-функции вынесены в wizardUtils.js, а step-компоненты — в
// PatientStepV2.jsx и CartStepV2.jsx. Поэтому читаем все 4 файла.
const readWizardSource = () => fs.readFileSync(wizardPath, 'utf8');
const readWizardUtilsSource = () => fs.readFileSync(wizardUtilsPath, 'utf8');
const readPatientStepSource = () => fs.readFileSync(patientStepPath, 'utf8');
const readCartStepSource = () => fs.readFileSync(cartStepPath, 'utf8');
// Combined source: основной файл + утилиты + step-компоненты — для contract-проверок.
const readCombinedWizardSource = () =>
  readWizardSource() +
  '\n\n// === wizardUtils.js ===\n\n' + readWizardUtilsSource() +
  '\n\n// === PatientStepV2.jsx ===\n\n' + readPatientStepSource() +
  '\n\n// === CartStepV2.jsx ===\n\n' + readCartStepSource();
const readServiceResolverSource = () => fs.readFileSync(serviceResolverPath, 'utf8');

const extractSourceBlock = (source: string, startMarker: string, endMarker: string) => {
  const start = source.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(endMarker, start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
};

describe('AppointmentWizardV2 registrar metadata contract', () => {
  it('loads registrar services and doctors through the unified api client', () => {
    const source = readCombinedWizardSource();
    const servicesLoadBlock = extractSourceBlock(
      source,
      // REG-FE-070: сигнатура теперь возвращает результат загрузки (Promise<boolean>).
      'const loadServices = useCallback(async (): Promise<boolean> => {',
      'const getServiceName = useCallback((item: CartItem): string => {',
    );
    const doctorsLoadBlock = extractSourceBlock(
      source,
      'const loadDoctors = useCallback(async () => {',
      'useEffect(() => {',
    );

    // PR #3438 round-2 P2: каталог запрашивается для дня записи
    // (catalogTargetDate), а не для серверного дефолта «сегодня».
    expect(servicesLoadBlock).toContain('await fetchRegistrarServices(catalogTargetDate)');
    expect(doctorsLoadBlock).toContain('await fetchRegistrarDoctors()');
    expect(doctorsLoadBlock).toContain('setDoctorsData(doctors.map(');
    // RQ-05.b (codex P2 PR 3309): каталог идёт через типизированный wrapper
    // api/registrar (RegistrarCatalogService), а не через raw api.get.
    expect(servicesLoadBlock).not.toContain('fetch(`${API_BASE}/registrar/services`');
    expect(doctorsLoadBlock).not.toContain('fetch(`${API_BASE}/registrar/doctors`');
    expect(doctorsLoadBlock).not.toContain('api.get(\'/registrar/doctors\')');
    expect(servicesLoadBlock).not.toContain('\'Authorization\': `Bearer ${tokenManager.getAccessToken()}`');
    expect(doctorsLoadBlock).not.toContain('\'Authorization\': `Bearer ${tokenManager.getAccessToken()}`');
  });

  it('preserves existing queue identity when grouping edit-mode cart items', () => {
    const source = readCombinedWizardSource();
    // Grouping moved to wizardUtils.ts (PR-45 LOC ceiling) — combined source still covers it
    const groupingBlock = extractSourceBlock(
      source,
      'export const groupCartItemsByVisit = (',
      'return Object.values(visits);',
    );
    const newServiceBlock = extractSourceBlock(
      source,
      'const newServicesWithDoctorId: Array<{ doctor_id: string | number; service_id: string | number | undefined; service_name: string; quantity: number }> = [];',
      'const newServices: Array<{ specialist_id: string | number | undefined; service_id: string | number | undefined; quantity: number }> = [];',
    );

    expect(groupingBlock).toContain('original_queue_id: item.original_queue_id || null');
    expect(newServiceBlock).toContain('const hasExistingQueueIdentity = Boolean(serviceItem.original_queue_id);');
    expect(newServiceBlock).toContain('const isNewService = !hasExistingQueueIdentity');
    expect(source).toContain('const resolveExplicitQueueEntryId = (');
    expect(source).toContain('  { allowLegacyId = true }: { allowLegacyId?: boolean } = {}');
    expect(source).toContain('if (!allowLegacyId || hasQueueIdentityValue(record.queue_id))');
    expect(source).toContain('return resolveExplicitQueueEntryId(record) ?? getFirstQueueNumberId(record);');
  });

  it('maps service-array initial data back to queue_numbers before edit saves', () => {
    const source = readServiceResolverSource();

    // Phase 1 TS migration: signature now has type annotations on serviceData
    // and return type. Allow optional `: type` after both the param and the closing paren.
    expect(source).toMatch(/const resolveOriginalQueueId = \([^)]+\)[^=]*=>\s*\{/);
    expect(source).toContain('initialData.queue_numbers.find');
    expect(source).toContain('}, resolveOriginalQueueId(item)))');
    expect(source).toContain('}, resolveOriginalQueueId({ name: serviceName, code: serviceCode })))');
    expect(source).toContain('}, resolveOriginalQueueId({ code: normalizedCode || serviceCode, service_id: foundService?.id || null })))');
  });

  it('normalizes edit-mode gender and persists selected existing-patient gender before submit', () => {
    const source = readCombinedWizardSource();
    const initBlock = extractSourceBlock(
      source,
      'useEffect(() => {',
      '  // Safeguard: Ensure wizardData structure is valid',
    );
    const patientIdBlock = extractSourceBlock(
      source,
      'let patientId = wizardData.patient.id;',
      '// === ШАГ 1: ОПРЕДЕЛЯЕМ ИЛИ НАХОДИМ patient_id ===',
    );

    // UX Audit Stage 3: helper now in wizardUtils.js as `export const`.
    expect(source).toContain('normalizeGenderForForm = (value: unknown): string => {');
    expect(source).toContain('[\'m\', \'male\', \'man\', \'men\', \'1\',');
    expect(source).toContain('[\'f\', \'female\', \'woman\', \'women\', \'2\',');
    // UX Audit Stage 3 (Wizard issue 5.2): helper functions moved to wizardUtils.js.
    // Tests now check for `export const ...` and tolerate line breaks.
    expect(source).toContain('resolvePatientGenderValue');
    expect(source).toContain('firstNonEmpty(');
    expect(source).toContain('record?.patient_sex');
    expect(source).toContain('genderToPatientSexForApi');
    expect(source).toContain('resolveInitialPatientId');
    expect(initBlock).toContain('id: (resolveInitialPatientId(initialData) as string | number | null) ?? null,');
    expect(initBlock).toContain('const genderValue = resolvePatientGenderValue(initialData);');
    expect(initBlock).toContain('return normalizeGenderForForm(genderValue);');
    expect(initBlock).toContain('const hydrateMissingEditGender = async () => {');
    expect(initBlock).toContain('fetch(`${API_BASE}/api/v1/patients/${patientId}`');
    expect(initBlock).toContain('if (prev.patient.gender) return prev;');
    expect(source).toContain('const selectedGender = normalizeGenderForForm(safeData.gender);');
    // UX Audit R-3.3 (Phase 4): inline style replaced with conditional className.
    // Old: background: selectedGender === gender
    // New: className with --selected/--unselected variant
    expect(source).toContain('selectedGender === gender');
    expect(source).toContain('patient-step-v2__gender-radio--selected');
    expect(source).toContain('const selectedPatientSex = genderToPatientSexForApi(wizardData.patient.gender);');
    expect(source).toContain('sex: selectedPatientSex');
    expect(source).not.toContain('gender: wizardData.patient.gender');
    expect(patientIdBlock).toContain('const initialPatientId = resolveInitialPatientId(initialData);');
    expect(patientIdBlock).toContain('patientId = initialPatientId as string | number;');
    // UX Audit Stage 3: raw fetch replaced with updatePatient() from api/patients.
    // Old: body: JSON.stringify({ sex: selectedPatientSex })
    // New: updatePatient(patientId, { sex: selectedPatientSex })
    expect(source).toContain('updatePatient(patientId, { sex: selectedPatientSex })');
  });

  it('loads the complete catalog regardless of the parent queue tab', () => {
    const source = readCombinedWizardSource();
    const servicesLoadBlock = extractSourceBlock(
      source,
      'const loadServices = useCallback(async (): Promise<boolean> => {',
      'const getServiceName = useCallback((item: CartItem): string => {',
    );

    expect(servicesLoadBlock).toContain('groupServices.map(wizardServiceFromCatalogEntry)');
    expect(servicesLoadBlock).toContain('setServicesData(allServices);');
    expect(servicesLoadBlock).not.toContain('getWizardServiceTabFilter(activeTab');
    expect(servicesLoadBlock).not.toContain('api.get(\'/queues/profiles');
  });

  it('loads all services in edit mode while keeping category tabs active', () => {
    const source = readCombinedWizardSource();
    const initBlock = extractSourceBlock(
      source,
      'useEffect(() => {',
      '  // Safeguard: Ensure wizardData structure is valid',
    );
    const servicesLoadBlock = extractSourceBlock(
      source,
      'const loadServices = useCallback(async (): Promise<boolean> => {',
      'const getServiceName = useCallback((item: CartItem): string => {',
    );
    const displayedServicesBlock = extractSourceBlock(
      source,
      'const getDisplayedServices = () => {',
      'const displayedServices = getDisplayedServices();',
    );

    expect(source).toContain('export const serviceCodeToWizardCategory = (value: unknown): \'laboratory\' | \'procedures\' | \'specialists\' | null => {');
    expect(source).toContain('export const activeTabToWizardCategory = (value: unknown): WizardCatalogTab =>');
    expect(source).toContain("queueTagToWizardCategory(value) ?? 'specialists'");
    expect(source).toContain('bookingCategories(servicesData, activeServiceCategory)');
    expect(source).toContain('export const resolveInitialServiceCategory = (');
    expect(source).toContain('items: ServiceItemLike[] = [],');
    expect(source).toContain('activeTabValue: unknown = \'\'');
    expect(initBlock).toContain('const initialCartItems = (() => {');
    expect(initBlock).toContain('setActiveServiceCategory(resolveInitialServiceCategory(initialCartItems, activeTab));');
    expect(initBlock).toContain('setActiveServiceCategory(activeTabToWizardCategory(activeTab));');
    expect(initBlock).toContain('setServiceSearchQuery(\'\');');
    expect(source).toContain('editMode={editMode}');
    expect(servicesLoadBlock).toContain('setServicesData(allServices);');
    expect(servicesLoadBlock).not.toContain('getWizardServiceTabFilter(activeTab');
    expect(displayedServicesBlock).not.toContain('if (editMode) {');
    expect(displayedServicesBlock).toContain('switch (activeCategory)');
    expect(displayedServicesBlock).toContain('case \'specialists\':');
    expect(displayedServicesBlock).toContain('case \'laboratory\':');
    expect(displayedServicesBlock).toContain('case \'procedures\':');
    expect(displayedServicesBlock).toContain('case \'other\':');
  });

  it('treats service_details as existing services in edit mode to avoid duplicate queues', () => {
    const source = readCombinedWizardSource();
    // Codex R1 PR 3095: identity-множества вынесены в
    // buildEditOriginalServiceIdentity (wizardUtils), поэтому блок ищется там
    const existingServicesBlock = extractSourceBlock(
      source,
      'export const buildEditOriginalServiceIdentity = (',
      'logger.log(\'📋 Исходные услуги определены:\'',
    );

    expect(existingServicesBlock).toContain('Array.isArray(initialData.service_details)');
    expect(existingServicesBlock).toContain('const serviceId = serviceDetail.service_id || serviceDetail.id || null;');
    expect(existingServicesBlock).toContain('if (serviceId) originalServiceIds.add(serviceId);');
    expect(existingServicesBlock).toContain('const queueId = resolveExplicitQueueEntryId(serviceDetail, { allowLegacyId: false });');
    expect(existingServicesBlock).not.toContain('serviceDetail.queue_id ||');
    expect(existingServicesBlock).toContain('const queueId = resolveExplicitQueueEntryId(q);');
    expect(existingServicesBlock).not.toContain('if (q.id) originalQueueIds.add(q.id)');
    expect(existingServicesBlock).toContain('if (queueId) originalQueueIds.add(queueId);');
  });

  it('does not call registrar cart for edit mode when no new services were added', () => {
    const source = readCombinedWizardSource();
    const editSaveBlock = extractSourceBlock(
      source,
      'const hasNewServices = newServices.length > 0 || newServicesWithoutDoctor.length > 0;',
      'const cartData = {',
    );

    // W2-PR1: edit-delta отправляет ЦЕЛЕВОЕ СОСТОЯНИЕ (новые услуги +
    // изменившиеся количества существующих позиций) через общий билдер,
    // которым же строится edit-квота (зеркало 1-в-1).
    expect(editSaveBlock).toContain('const editDeltaBuild = buildEditDeltaTargetItems(');
    expect(editSaveBlock).toContain('if (editMode && editDeltaBuild.items.length > 0) {');
    expect(editSaveBlock).toContain('applyRegistrarEditDelta({');
    expect(editSaveBlock).toContain('services: editDeltaBuild.items,');
    expect(editSaveBlock).toContain('existingQueueEntryIds: Array.from(originalQueueIds)');
    expect(editSaveBlock).toContain('if (editMode && !hasNewServices) {');
    expect(editSaveBlock).toContain('bypassing registrar/cart to avoid duplicate visits');
    expect(editSaveBlock).toContain('visits = [];');
    expect(editSaveBlock).toContain('if (visits.length === 0 && editMode) {');
  });

  it('uses stable doctor and service identities for doctor cards', () => {
    const source = readCombinedWizardSource();

    expect(source).toContain('key={String(doctor.id)}');
    expect(source).toContain('key={`${String(doctor.id)}:${String(service.id)}`}');
  });
});

// RQ-27.b (ACCEPTANCE S-28): "перед записью повторно проверена допустимость,
// нет молчаливой записи в закрытое" — the wizard's pre-save revalidation
// contract, pinned at source level (repo convention: source-block pins).
// The open wizard must also stay ISOLATED from the RQ-27.a/.b catalog
// revalidation (it owns its own services snapshot; input is never wiped by
// a background refresh).
describe('AppointmentWizardV2 pre-save revalidation contract (RQ-27.b, S-28)', () => {
  it('requires a server quote token on every submit command (no write without admissibility)', () => {
    const source = readWizardSource();
    // The quote token rides the QR-update, edit-delta and create commands.
    const quoteTokenSites = source.split('quoteToken: cartQuote?.quote_token').length - 1;
    expect(quoteTokenSites).toBeGreaterThanOrEqual(2);
  });

  it('invalidates a rejected stale quote on 409 instead of resubmitting it', () => {
    const source = readWizardSource();
    // Codex R6 PR 3095 pattern, pinned so the create/update/edit-delta
    // submit paths keep the invalidate + refetch semantics.
    const invalidations = source.split('if (updErr.status === 409 || updErr.response?.status === 409) {').length - 1
      + source.split('if (deltaErr.status === 409 || deltaErr.response?.status === 409) {').length - 1;
    expect(invalidations).toBeGreaterThanOrEqual(2);
    expect(source).toContain('setCartQuote(null)');
    expect(source).toContain('setQuoteRefreshNonce((n) => n + 1)');
  });

  it('keeps the explicit unprocessable guards: re-add / reload prompts instead of a silent partial write', () => {
    const source = readWizardSource();
    // Cart items without service_id → explicit re-add prompt; visits without
    // a valid service → explicit reload prompt. Both are early-return guards
    // BEFORE any write command — the registrar keeps their input.
    expect(source).toContain('t(\'misc.aw_services_unprocessable_readd\')');
    expect(source).toContain('t(\'misc.aw_services_unprocessable_reload\')');
  });

  it('stays isolated from catalog revalidation: no subscription to refresh events (input is never wiped mid-edit)', () => {
    const source = readWizardSource();
    // The wizard owns its services snapshot and reloads ONLY on open/tab
    // change/manual reload button. The RQ-27.a/.b revalidation events must
    // never reach the wizard — otherwise a background refresh could clobber
    // the unsaved draft.
    expect(source).not.toContain('\'registrar:session-refresh\'');
    expect(source).not.toContain('\'queue-profiles:updated\'');
    expect(source).not.toContain('\'departments:updated\'');
    expect(source).not.toContain('addEventListener(\'visibilitychange\'');
  });
});

describe('registrar patient handoff from global search', () => {
  it('opens the service step with the selected existing patient and offers an identity check', () => {
    const source = readWizardSource();
    expect(source).toContain('const selectedPatientId = !editMode');
    expect(source).toContain('setCurrentStep(STEP_CART)');
    expect(source).toContain('role="group"');
    expect(source).toContain('t(\'misc.aw_selected_patient\')');
    expect(source).toContain('t(\'misc.aw_change_patient\')');
    expect(source).toContain('setCurrentStep(STEP_PATIENT)');
  });

  it('creates a visit using the clinic calendar day rather than the browser UTC date', () => {
    const source = readWizardSource();
    expect(source).toContain('const visitDate = catalogTargetDate;');
    expect(source).toContain('visit_date: item.visit_date || catalogTargetDate');
    expect(source).not.toContain('new Date().toISOString().split(\'T\')[0]');
  });
});
