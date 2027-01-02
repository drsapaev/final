
import { useTranslation } from '../../i18n/useTranslation';
import { ChevronDown, ChevronRight, Edit, Link2, MoreHorizontal, RefreshCw, Search, Stethoscope, Trash2 } from 'lucide-react';
import { useState, useEffect, useCallback, useRef } from 'react';

import AdminSpecialtyCatalog from './AdminSpecialtyCatalog';
import DoctorModal from './DoctorModal';
import useDoctors from '../../hooks/useDoctors';
import useModal from '../../hooks/useModal';
import notify from '../../services/notify';
import { api } from '../../api/client';
// P-013 fix: shared ConfirmDialog hook replacing window.confirm() call.
import { useConfirm } from '../common/ConfirmDialog';
import {
  Badge,
  Button,
  Card,
  AppEmpty,
  Input,
  Skeleton,
  Select,
} from '../ui/macos';
import IconButton from './IconButton';
import logger from '../../utils/logger';
import React from 'react';
import type { Doctor } from '../../types/domain/clinic';

interface DepartmentOption {
  key: string;
  name_ru: string;
}

type TFunc = (key: string, options?: Record<string, unknown>) => string;

// PR-19: departmentOptions now loaded dynamically from /admin/departments
// (was hardcoded — new departments didn't appear in filter dropdown)
const STATUS_OPTION_KEYS = [
  { value: '', labelKey: 'admin2.ad_status_all' },
  { value: 'active', labelKey: 'admin2.ad_status_active' },
  { value: 'inactive', labelKey: 'admin2.ad_status_inactive' },
];

const getStatusOptions = (t: TFunc) =>
  STATUS_OPTION_KEYS.map(({ value, labelKey }) => ({
    value,
    label: t(labelKey),
  }));

const getDoctorName = (doctor: Doctor, t: TFunc) =>
  doctor.user?.full_name || doctor.name || (doctor.user as { username?: string } | undefined)?.username || t('admin2.ad_doctor_unknown');

const getDoctorInitials = (doctor: Doctor, t: TFunc) =>
  getDoctorName(doctor, t)
    .split(' ')
    .filter(Boolean)
    .map((part: string) => part[0])
    .join('')
    .toUpperCase()
    .slice(0, 2) || t('admin2.ad_doctor_initial');

// PR-19: dynamic department label lookup (was hardcoded)
const getDepartmentLabel = (department: string | undefined, deptList: DepartmentOption[] = [], t: TFunc) => {
  if (!department) return t('admin2.ad_not_specified');
  const found = deptList.find((d: DepartmentOption) => d.key === department);
  return found ? found.name_ru : department;
};

const AdminDoctors = () => {
  const { t: rawT } = useTranslation(); const t = rawT;
  // P-013 fix: shared ConfirmDialog hook (replaces 1 window.confirm() call).
  const [confirm, confirmDialog] = useConfirm();
  const {
    doctors,
    availableUsers,
    availableUsersLoading,
    loading,
    error,
    searchTerm,
    setSearchTerm,
    filterSpecialization,
    setFilterSpecialization,
    filterDepartment,
    setFilterDepartment,
    filterStatus,
    setFilterStatus,
    createDoctor,
    updateDoctor,
    deleteDoctor,
    refresh,
    refreshAvailableUsers,
  } = useDoctors();
  const doctorModal = useModal();
  const doctorOpeningRef = useRef(0);
  const [doctorOpening, setDoctorOpening] = useState(0);

  // Save and dismissal belong to an opening, not the doctor's ID.
  // Reopening even the same doctor creates a new form and callback owner.
  const openDoctorModal = (doctor: Doctor | null) => {
    const opening = ++doctorOpeningRef.current;
    setDoctorOpening(opening);
    doctorModal.openModal(doctor as unknown as null);
  };

  const closeDoctorModal = () => {
    if (doctorOpeningRef.current !== doctorOpening) return;
    doctorOpeningRef.current += 1;
    doctorModal.closeModal();
  };

  // Recovery/migration action ("Link existing user") lives under
  // ⋯ / Дополнительно — normal doctor creation moved to the Users module
  // (canonical User+Doctor onboarding, owner decision 2026-09-01).
  const [advancedMenuOpen, setAdvancedMenuOpen] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);

  // PR-19: load departments dynamically (was hardcoded)
  const [departments, setDepartments] = useState<DepartmentOption[]>([]);

  const loadDepartments = useCallback(async () => {
    try {
      const response = await api.get('/admin/departments');
      setDepartments((response.data?.data || []) as DepartmentOption[]);
    } catch (err) {
      logger.error('Ошибка загрузки отделений:', err);
    }
  }, []);

  useEffect(() => {
    loadDepartments();
  }, [loadDepartments]);

  // PR-19: build departmentOptions dynamically
  const departmentOptions = [
    { value: '', label: t('admin2.ad_department_all') },
    ...departments.map((d: DepartmentOption) => ({ value: d.key, label: d.name_ru || d.key })),
  ];

  const statusOptions = getStatusOptions(t);

  const filtersActive = Boolean(searchTerm || filterSpecialization || filterDepartment || filterStatus);

  const handleCreateDoctor = () => {
    // The hook logs failed reads and clears the current options. Keep the
    // selected binding intact and avoid an unhandled background rejection.
    void Promise.resolve(refreshAvailableUsers()).catch(() => undefined);
    openDoctorModal(null);
  };

  const handleEditDoctor = (doctor: Doctor) => {
    void Promise.resolve(refreshAvailableUsers(doctor?.id)).catch(() => undefined);
    openDoctorModal(doctor);
  };

  const handleDeleteDoctor = async (doctor: Doctor) => {
    const doctorName = getDoctorName(doctor, t);
    // P-013 fix: replaced window.confirm() with shared useConfirm hook.
    const confirmed = await (confirm as unknown as (opts: Record<string, unknown>) => Promise<boolean>)({
      title: t('admin.deactivate_doctor_title'),
      message: t('admin2.ad_deactivate_message', { name: doctorName }),
      description: t('admin2.ad_deactivate_description'),
      confirmLabel: t('admin.deactivate_confirm'),
      cancelLabel: t('admin.cancel'),
      intent: 'warning',
    });

    if (!confirmed) {
      return;
    }

    try {
      await deleteDoctor(doctor.id);
      notify.success(t('admin2.ad_deactivate_success', { name: doctorName }));
    } catch (deleteError) {
      logger.error('Ошибка деактивации врача:', deleteError);
      notify.error(t('admin2.ad_deactivate_error', { error: (deleteError as { message?: string }).message || t('admin2.ad_error_unknown') }));
    }
  };

  const handleSaveDoctor = async (doctorData: Partial<Doctor>) => {
    const opening = doctorOpening;
    doctorModal.setModalLoading(true);
    try {
      const selectedItem = doctorModal.selectedItem as Doctor | null;
      if (selectedItem) {
        await updateDoctor(selectedItem.id, doctorData);
      } else {
        await createDoctor(doctorData);
      }
      // DoctorModal closes through the opening-bound onClose after success.
    } catch (saveError) {
      logger.error('Ошибка сохранения врача:', saveError);
      throw saveError;
    } finally {
      if (doctorOpeningRef.current === opening) {
        doctorModal.setModalLoading(false);
      }
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Card variant="default" shadow="none" className="admin-patients-header-card">
        <div
          className="admin-patients-header-row"
        >
          <div>
            <h2
              className="admin-title-20"
            >
              {t('admin2.ad_title')}
            </h2>
            <p
              className="admin-patients-subtitle"
            >
              {t('admin2.ad_subtitle')}
            </p>
          </div>
          <div className="admin-doctors-advanced-anchor">
            <Button
              variant="secondary"
              startIcon={<MoreHorizontal size={16} />}
              aria-haspopup="menu"
              aria-expanded={advancedMenuOpen}
              onClick={() => setAdvancedMenuOpen((open) => !open)}
            >
              {t('admin2.ad_advanced_menu')}
            </Button>
            {advancedMenuOpen && (
              <>
                <div
                  aria-hidden="true"
                  onClick={() => setAdvancedMenuOpen(false)}
                  className="admin-doctors-advanced-backdrop"
                />
                <div
                  role="menu"
                  aria-label={t('admin2.ad_advanced_menu')}
                  className="admin-doctors-advanced-menu"
                >
                  <Button
                    type="button"
                    role="menuitem"
                    variant="ghost"
                    size="small"
                    startIcon={<Link2 size={16} />}
                    onClick={() => {
                      setAdvancedMenuOpen(false);
                      handleCreateDoctor();
                    }}
                  >
                    {t('admin2.ad_link_existing_user')}
                  </Button>
                  <p className="admin-doctors-advanced-hint">
                    {t('admin2.ad_link_existing_hint')}
                  </p>
                </div>
              </>
            )}
          </div>
        </div>

        <div
          className="admin-doctors-filters-grid"
        >
          <Input
            type="text"
            placeholder={t('admin2.ad_search_placeholder')}
            value={searchTerm}
            onChange={(event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setSearchTerm(event.target.value)}
            icon={Search}
            iconPosition="left"
            aria-label={t('admin2.ad_search_aria')}
          />
          {/* UX Audit Admin #4.7: фильтр специализации — Select вместо текстового инпута. */}
          <Select
            value={filterSpecialization}
            onValueChange={(v) => setFilterSpecialization(String(v))}
            options={[
              { value: '', label: t('admin2.ad_specialization_all') },
              ...[...new Set(doctors.map((d: Doctor) => d.specialty).filter((s): s is string => Boolean(s)))].map((s: string) => ({ value: s, label: s })),
            ]}
            size="large"
            aria-label={t('admin2.ad_filter_specialization_aria')}
          />
          <Select
            value={filterDepartment}
            onValueChange={(v) => setFilterDepartment(String(v))}
            options={departmentOptions}
            size="large"
            aria-label={t('admin2.ad_filter_department_aria')}
          />
          <Select
            value={filterStatus}
            onValueChange={(v) => setFilterStatus(String(v))}
            options={statusOptions}
            size="large"
            aria-label={t('admin2.ad_filter_status_aria')}
          />
        </div>

        {/* UX Audit Admin #1.1: кнопка «Сбросить» для быстрой очистки фильтров. */}
        {filtersActive && (
          <div style={{ marginBottom: '12px' }}>
            <Button variant="ghost" size="small" onClick={() => {
              setSearchTerm(''); setFilterSpecialization(''); setFilterDepartment(''); setFilterStatus('');
            }} aria-label={t('admin2.ad_reset_filters_aria')}>
              {t('admin2.ad_reset_filters')}
            </Button>
          </div>
        )}

        <div className="admin-overflow-x-auto">
          {loading ? (
            <Skeleton type="table" count={5} />
          ) : error ? (
            <AppEmpty
              icon={RefreshCw}
              title={t('admin2.ad_error_load_title')}
              description={t('admin2.ad_error_load_description')}
              action={
                <Button onClick={refresh} startIcon={<RefreshCw size={16} />}>
                  {t('admin2.ad_refresh')}
                </Button>
              }
            />
          ) : doctors.length === 0 ? (
            <AppEmpty
              icon={Stethoscope}
              title={t('admin2.ad_empty_title')}
              description={
                filtersActive
                  ? t('admin2.ad_empty_filters')
                  : t('admin2.ad_empty_create_hint')
              }
              action={
                <Button
                  variant="secondary"
                  onClick={handleCreateDoctor}
                  startIcon={<Link2 size={16} />}
                >
                  {t('admin2.ad_link_existing_user')}
                </Button>
              }
            />
          ) : (
            <div className="admin-table-wrapper">
            <table className="admin-w-100pct-bc-collapse" aria-label={t('admin2.ad_table_aria')}>
              <thead>
                <tr
                  className="admin-patients-thead-row"
                >
                  <th scope="col" className="admin-patients-th">{t('admin2.ad_th_doctor')}</th>
                  <th scope="col" className="admin-patients-th">{t('admin2.ad_th_specialization')}</th>
                  <th scope="col" className="admin-patients-th">{t('admin2.ad_th_department')}</th>
                  <th scope="col" className="admin-patients-th">{t('admin2.ad_th_experience')}</th>
                  <th scope="col" className="admin-patients-th">{t('admin2.ad_th_status')}</th>
                  <th scope="col" className="admin-patients-th">{t('admin2.ad_th_patients')}</th>
                  <th scope="col" className="admin-patients-th">{t('admin2.ad_th_actions')}</th>
                </tr>
              </thead>
              <tbody>
                {doctors.map((doctor: Doctor) => (
                  <tr
                    key={doctor.id}
                    className="admin-patients-tbody-row"
                    >
                    <td
                      aria-label={t('admin2.ad_doctor_aria', { name: getDoctorName(doctor, t) })}
                      className="admin-p-12-16"
                    >
                      <div className="admin-flex-center-12">
                        <div
                          aria-hidden="true"
                          className="admin-patients-avatar"
                        >
                          {getDoctorInitials(doctor, t)}
                        </div>
                        <div>
                          <p
                            className="admin-patients-name"
                          >
                            {getDoctorName(doctor, t)}
                          </p>
                          <p
                            className="admin-patients-email"
                          >
                            {(doctor.user?.email || doctor.email || t('admin2.ad_no_email')) as string}
                          </p>
                          {doctor.user?.phone ? (
                            <p
                              className="admin-patients-address"
                            >
                              {doctor.user.phone as string}
                            </p>
                          ) : null}
                          <div className="admin-doctors-badges-row">
                            <Badge variant={doctor.user?.is_active === false ? 'warning' : 'success'}>
                              {doctor.user?.is_active === false ? t('admin2.ad_account_inactive') : t('admin2.ad_account_active')}
                            </Badge>
                            <Badge variant={doctor.cabinet ? 'info' : 'warning'}>
                              {doctor.cabinet ? t('admin2.ad_cabinet_label', { number: doctor.cabinet }) : t('admin2.ad_cabinet_not_set')}
                            </Badge>
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="admin-p-12-16">
                      <Badge variant="info">
                        {(doctor.specialty || doctor.specialization || t('admin2.ad_not_specified')) as string}
                      </Badge>
                    </td>
                    <td className="admin-p-12-16">
                      <Badge variant="success">
                        {getDepartmentLabel(doctor.specialty || doctor.department, departments, t)}
                      </Badge>
                    </td>
                    <td className="admin-patients-td">
                      {doctor.experience_years != null ? t('admin2.ad_experience_years', { count: doctor.experience_years }) : t('admin2.ad_not_specified')}
                    </td>
                    <td className="admin-p-12-16">
                      <Badge variant={doctor.active ? 'success' : 'warning'}>
                        {doctor.active ? t('admin2.ad_status_active') : t('admin2.ad_status_inactive')}
                      </Badge>
                    </td>
                    <td className="admin-patients-td">{t('admin2.ad_patients_count', { count: doctor.patientsCount || 0 })}</td>
                    <td
                      aria-label={t('admin2.ad_actions_aria', { name: getDoctorName(doctor, t) })}
                      className="admin-p-12-16"
                    >
                      <div className="flex items-center justify-center gap-2">
                        <IconButton label={t('admin2.ad_edit_doctor')} onClick={() => handleEditDoctor(doctor)}>
                          <Edit size={16} />
                        </IconButton>
                        <IconButton
                          label={t('admin2.ad_deactivate_doctor_aria')}
                          tone="danger"
                          onClick={() => handleDeleteDoctor(doctor)}
                        >
                          <Trash2 size={16} />
                        </IconButton>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </div>
      </Card>

      <DoctorModal
        key={doctorOpening}
        isOpen={doctorModal.isOpen}
        onClose={closeDoctorModal}
        doctor={doctorModal.selectedItem as unknown as null}
        onSave={handleSaveDoctor}
        availableUsers={availableUsers as never[]}
        availableUsersLoading={availableUsersLoading}
        loading={doctorModal.loading}
        departments={departmentOptions.filter((d) => d.value) as never[]}
      />
      {/* Medical Specialty Catalog — runtime SSOT for onboarding */}
      <Card variant="default" shadow="none" className="admin-patients-header-card">
        <button
          type="button"
          aria-expanded={catalogOpen}
          onClick={() => setCatalogOpen((open) => !open)}
          className="admin-w-100pct admin-flex admin-items-center admin-gap-8 admin-p-12 admin-bg-transparent admin-border-0 admin-cursor-pointer admin-text-left"
        >
          {catalogOpen ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
          <Stethoscope size={18} />
          <span className="admin-title-20">{t('admin2.spec_catalog_title')}</span>
        </button>
        {catalogOpen && (
          <div className="admin-p-16">
            <AdminSpecialtyCatalog />
          </div>
        )}
      </Card>

      {/* P-013 fix: portal-mounted ConfirmDialog rendered once per panel */}
      {confirmDialog}
    </div>
  );
};

export default AdminDoctors;
