/**
 * Admin — Medical Specialty Catalog management.
 *
 * Owns the medical_specialties runtime SSOT: create (canonical code +
 * titles), edit titles/active/sort_order, deactivate. Deletion is offered
 * only when no doctor references the code (backend enforces 409).
 *
 * Consumption contract: codes created here immediately become available in
 * the Users → Add User onboarding specialty select (via
 * /admin/doctors/specialty-vocabulary) — no frontend deploy needed.
 */
import { useTranslation } from '../../i18n/useTranslation';
import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Save, Stethoscope, Trash2 } from 'lucide-react';
import { api } from '../../api/client';
import notify from '../../services/notify';
import logger from '../../utils/logger';
import { Badge, Button, Card, Input, Select, AppEmpty } from '../ui/macos';

type CompletionPolicy = 'optional' | 'saved' | 'signed';

interface CatalogRow {
  completion_policy: CompletionPolicy;
  policy_version: number;
  code: string;
  title_ru: string;
  title_uz: string | null;
  title_en: string | null;
  active: boolean;
  sort_order: number;
}

const AdminSpecialtyCatalog = () => {
  const { t: rawT } = useTranslation();
  const t = rawT;
  const policyOptions = [
    { value: 'saved', label: t('admin2.spec_policy_saved') },
    { value: 'signed', label: t('admin2.spec_policy_signed') },
    { value: 'optional', label: t('admin2.spec_policy_optional') },
  ];
  const [newPolicy, setNewPolicy] = useState<CompletionPolicy>('saved');
  const [rows, setRows] = useState<CatalogRow[]>([]);
  const [createForm, setCreateForm] = useState({ code: '', title_ru: '', title_en: '' });
  const [createFormError, setCreateFormError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingCode, setSavingCode] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Partial<CatalogRow>>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await api.get('/admin/doctors-catalog');
      setRows(response.data);
      setDrafts({});
    } catch (loadError) {
      logger.error('Failed to load specialty catalog:', loadError);
      setError(t('admin2.spec_load_failed'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const setDraft = (code: string, patch: Partial<CatalogRow>) =>
    setDrafts((prev) => ({ ...prev, [code]: { ...prev[code], ...patch } }));

  const createSpecialty = async () => {
    const code = createForm.code.trim();
    const title_ru = createForm.title_ru.trim();
    if (!code || !title_ru) {
      setCreateFormError(t('admin2.spec_create_validation'));
      return;
    }
    setCreating(true);
    setCreateFormError(null);
    try {
      const response = await api.post('/admin/doctors-catalog', {
        code,
        title_ru,
        title_en: createForm.title_en.trim() || null,
        completion_policy: newPolicy,
      });
      setRows((prev) => [...prev, response.data].sort((a, b) => a.sort_order - b.sort_order || a.code.localeCompare(b.code)));
      setNewPolicy('saved');
      setCreateForm({ code: '', title_ru: '', title_en: '' });
      notify.success(t('admin2.spec_created'));
    } catch (createError) {
      logger.error('Failed to create specialty:', createError);
      notify.error(t('admin2.spec_save_failed'));
    } finally {
      setCreating(false);
    }
  };

  const saveRow = async (row: CatalogRow) => {
    const patch = drafts[row.code];
    if (!patch) return;
    setSavingCode(row.code);
    try {
      const response = await api.put(`/admin/doctors-catalog/${row.code}`, patch);
      setRows((prev) => prev.map((r) => (r.code === row.code ? response.data : r)));
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[row.code];
        return next;
      });
      notify.success(t('admin2.spec_saved'));
    } catch (saveError) {
      const conflict = (saveError as { response?: { status?: number } })?.response?.status === 409;
      notify.error(conflict ? t('admin2.spec_policy_conflict') : t('admin2.spec_save_failed'));
    } finally {
      setSavingCode(null);
    }
  };

  const toggleActive = async (row: CatalogRow) => {
    setSavingCode(row.code);
    try {
      const response = await api.put(`/admin/doctors-catalog/${row.code}`, {
        active: !row.active,
      });
      setRows((prev) => prev.map((r) => (r.code === row.code ? response.data : r)));
      notify.success(t('admin2.spec_updated'));
    } catch (toggleError) {
      logger.error('Failed to toggle specialty:', toggleError);
      notify.error(t('admin2.spec_save_failed'));
    } finally {
      setSavingCode(null);
    }
  };

  const removeRow = async (row: CatalogRow) => {
    if (!window.confirm(t('admin2.spec_delete_confirm', { code: row.code }))) return;
    setSavingCode(row.code);
    try {
      await api.delete(`/admin/doctors-catalog/${row.code}`);
      setRows((prev) => prev.filter((r) => r.code !== row.code));
      notify.success(t('admin2.spec_deleted'));
    } catch (removeError) {
      logger.error('Failed to delete specialty:', removeError);
      notify.error(t('admin2.spec_delete_failed'));
    } finally {
      setSavingCode(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <Card variant="default" shadow="none" className="admin-patients-header-card">
        <div className="admin-patients-header-row">
          <div>
            <h2 className="admin-title-20">{t('admin2.spec_catalog_title')}</h2>
            <p className="admin-patients-subtitle">{t('admin2.spec_catalog_subtitle')}</p>
            <p className="admin-patients-subtitle">{t('admin2.spec_policy_hint')}</p>
          </div>
          <Button
            variant="secondary"
            startIcon={<RefreshCw size={16} />}
            onClick={load}
            disabled={loading || !!savingCode || creating}
          >
            {t('admin2.ad_refresh')}
          </Button>
        </div>
      </Card>

      {/* Create form — new specialties appear in onboarding immediately */}
      <Card variant="default" shadow="none" className="admin-patients-header-card">
        <div className="admin-doctors-filters-grid">
          <Input
            placeholder={t('admin2.spec_create_code')}
            value={createForm.code}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
              setCreateForm((prev) => ({ ...prev, code: e.target.value }))
            }
            aria-label={t('admin2.spec_create_code')}
          />
          <Input
            placeholder={t('admin2.spec_create_title_ru')}
            value={createForm.title_ru}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
              setCreateForm((prev) => ({ ...prev, title_ru: e.target.value }))
            }
            aria-label={t('admin2.spec_create_title_ru')}
          />
          <Input
            placeholder={t('admin2.spec_create_title_en')}
            value={createForm.title_en}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
              setCreateForm((prev) => ({ ...prev, title_en: e.target.value }))
            }
            aria-label={t('admin2.spec_create_title_en')}
          />
          <Select
            aria-label={t('admin2.spec_policy')}
            label={t('admin2.spec_policy')}
            value={newPolicy}
            options={policyOptions}
            onValueChange={(value) => setNewPolicy(value as CompletionPolicy)}
            disabled={creating}
            manageFocus
          />
          <Button
            variant="primary"
            startIcon={<Plus size={16} />}
            onClick={createSpecialty}
            disabled={creating || !createForm.code.trim() || !createForm.title_ru.trim()}
          >
            {t('admin2.spec_create_button')}
          </Button>
        </div>
        {createFormError && (
          <div className="admin-field-error" role="alert">{createFormError}</div>
        )}
      </Card>

      {loading ? (
        <div className="admin-p-24" aria-busy="true">{t('admin2.spec_loading')}</div>
      ) : error ? (
        <div className="admin-field-error" role="alert">{error}</div>
      ) : rows.length === 0 ? (
        <AppEmpty icon={Stethoscope} title={t('admin2.spec_empty_title')} description={t('admin2.spec_empty_desc')} />
      ) : (
        <Card variant="default" shadow="none">
          <div className="admin-table-wrapper">
            <table className="admin-w-100pct-bc-collapse" aria-label={t('admin2.spec_table_aria')}>
              <thead>
                <tr className="admin-patients-thead-row">
                  <th className="admin-patients-th">{t('admin2.spec_col_code')}</th>
                  <th className="admin-patients-th">{t('admin2.spec_col_title_ru')}</th>
                  <th className="admin-patients-th">{t('admin2.spec_col_title_en')}</th>
                  <th className="admin-patients-th">{t('admin2.spec_policy')}</th>
                  <th className="admin-patients-th">{t('admin2.spec_col_status')}</th>
                  <th className="admin-patients-th">{t('admin2.ad_th_actions')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const draft = drafts[row.code] ?? {};
                  // Codex P2: dirtiness = any changed draft key present
                  // (clearing a title to '' is also a persisted edit).
                  const dirty = Object.keys(draft).length > 0;
                  return (
                    <tr key={row.code} className="admin-patients-tbody-row">
                      <td className="admin-p-12-16">
                        <Badge variant={row.active ? 'success' : 'warning'}>{row.code}</Badge>
                      </td>
                      <td className="admin-p-12-16">
                        <Input
                          value={draft.title_ru ?? row.title_ru}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                            setDraft(row.code, { title_ru: e.target.value })
                          }
                        />
                      </td>
                      <td className="admin-p-12-16">
                        <Input
                          value={draft.title_en ?? row.title_en ?? ''}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                            setDraft(row.code, { title_en: e.target.value })
                          }
                        />
                      </td>
                      <td className="admin-p-12-16">
                        <Select
                          aria-label={`${t('admin2.spec_policy')} — ${row.title_ru}`}
                          value={draft.completion_policy ?? row.completion_policy}
                          options={policyOptions}
                          disabled={savingCode === row.code}
                          manageFocus
                          onValueChange={(value) => setDraft(row.code, {
                            completion_policy: value as CompletionPolicy,
                            policy_version: draft.policy_version ?? row.policy_version,
                          })}
                        />
                      </td>
                      <td className="admin-p-12-16">
                        <Badge variant={row.active ? 'success' : 'warning'}>
                          {row.active ? t('admin2.ad_status_active') : t('admin2.ad_status_inactive')}
                        </Badge>
                      </td>
                      <td className="admin-p-12-16">
                        <div className="flex items-center justify-center gap-2">
                          <Button
                            size="small"
                            variant={dirty ? 'primary' : 'secondary'}
                            startIcon={<Save size={14} />}
                            onClick={() => saveRow(row)}
                            disabled={!dirty || savingCode === row.code}
                          >
                            {t('admin2.umdl_btn_save_changes')}
                          </Button>
                          <Button
                            size="small"
                            variant={row.active ? 'secondary' : 'primary'}
                            onClick={() => toggleActive(row)}
                            disabled={savingCode === row.code}
                          >
                            {row.active ? t('admin2.spec_deactivate') : t('admin2.spec_activate')}
                          </Button>
                          <Button
                            size="small"
                            variant="danger"
                            startIcon={<Trash2 size={14} />}
                            onClick={() => removeRow(row)}
                            disabled={savingCode === row.code}
                            aria-label={t('admin2.ad_delete_aria', { code: row.code })}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
};

export default AdminSpecialtyCatalog;
