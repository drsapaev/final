import { useState, useEffect, useCallback, useRef } from 'react';

import { api } from '../api/client';
import logger from '../utils/logger';
import type { Doctor } from '../types/domain/clinic';
import { getErrorMessage } from '../utils/type-guards';
import type { AsyncState } from '../types/async-state';
import { idleState, loadingState, successState, errorState, getError } from '../types/async-state';

const normalizeDoctorPayload = (doctorData: Record<string, unknown>) => ({
  user_id: doctorData.userId ? Number(doctorData.userId) : null,
  specialty: String(doctorData.specialty ?? '').trim() || 'general',
  ...(doctorData.experienceYears !== undefined && {
    experience_years:
      doctorData.experienceYears === '' || doctorData.experienceYears === null
        ? null
        : Number(doctorData.experienceYears),
  }),
  ...(doctorData.professional_category !== undefined && {
    professional_category: doctorData.professional_category || null,
  }),
  cabinet: String(doctorData.cabinet ?? '').trim() || null,
  price_default:
    doctorData.priceDefault === '' || doctorData.priceDefault === null || doctorData.priceDefault === undefined
      ? null
      : Number(doctorData.priceDefault),
  start_number_online:
    doctorData.startNumberOnline === '' || doctorData.startNumberOnline === null || doctorData.startNumberOnline === undefined
      ? 1
      : Number(doctorData.startNumberOnline),
  max_online_per_day:
    doctorData.maxOnlinePerDay === '' || doctorData.maxOnlinePerDay === null || doctorData.maxOnlinePerDay === undefined
      ? 15
      : Number(doctorData.maxOnlinePerDay),
  active: doctorData.active !== false && doctorData.status !== 'inactive',
});

const useDoctors = () => {
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const doctorListRequest = useRef(0);
  const currentDoctorListRequest = useRef(0);
  const acceptedDoctorListRequest = useRef(0);
  const [availableUsers, setAvailableUsers] = useState<unknown[]>([]);
  const [availableUsersLoading, setAvailableUsersLoading] = useState(false);
  const availableUsersSelection = useRef(0);
  const availableUsersRequest = useRef(0);
  const [requestState, setRequestState] = useState<AsyncState<unknown>>(idleState<unknown>());
  const requestStateOwner = useRef(0);
  const [searchTerm, setSearchTerm] = useState('');
  const [filterSpecialization, setFilterSpecialization] = useState('');
  const [filterDepartment, setFilterDepartment] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  const loading = requestState.status === 'loading';
  const error = getError(requestState);

  const loadDoctors = useCallback(async (mutationOwner?: number) => {
    // A follow-up read retains the operation that started it, even when the
    // mutation response arrives after a newer save or explicit refresh.
    const owner = mutationOwner ?? ++requestStateOwner.current;
    // A current-operation read supersedes earlier reads even if it fails.
    // An obsolete mutation may commit later and read a fresher list, but
    // merely starting that background read cannot discard the current
    // operation's successful response.
    const request = ++doctorListRequest.current;
    if (owner === requestStateOwner.current) {
      currentDoctorListRequest.current = request;
      setRequestState(loadingState<unknown>());
    }

    try {
      const response = await api.get('/admin/doctors');
      if (request >= currentDoctorListRequest.current &&
          request > acceptedDoctorListRequest.current) {
        acceptedDoctorListRequest.current = request;
        setDoctors(Array.isArray(response.data) ? response.data as Doctor[] : []);
      }
      if (owner === requestStateOwner.current) setRequestState(successState<unknown>(null));
    } catch (err) {
      logger.error('Ошибка загрузки врачей:', err);
      if (owner === requestStateOwner.current) setRequestState(errorState<unknown>(String(err)));
    }
  }, []);

  const refreshDoctors = useCallback(() => loadDoctors(), [loadDoctors]);

  const loadAvailableUsers = useCallback(async (
    doctorId: unknown = null,
    mutationSelection?: number,
  ) => {
    // An explicit refresh owns the selected editor. A mutation's follow-up
    // may finish (or even start) after a different editor was selected.
    // Keep its original request/result contract without replacing newer options.
    const selection = mutationSelection ?? ++availableUsersSelection.current;
    const request = selection === availableUsersSelection.current
      ? ++availableUsersRequest.current
      : null;
    const ownsOptions = () => request !== null &&
      selection === availableUsersSelection.current &&
      request === availableUsersRequest.current;

    if (ownsOptions()) {
      // Options from another opening are not authoritative for this editor.
      if (mutationSelection === undefined) setAvailableUsers([]);
      setAvailableUsersLoading(true);
    }

    try {
      const response = await api.get('/admin/doctors/available-users', {
        params: doctorId ? { doctor_id: doctorId } : undefined,
      });
      const items = Array.isArray(response.data) ? response.data : [];
      if (ownsOptions()) setAvailableUsers(items);
      return items;
    } catch (err) {
      logger.error('Ошибка загрузки доступных пользователей для врачей:', err);
      if (ownsOptions()) setAvailableUsers([]);
      throw err;
    } finally {
      if (ownsOptions()) setAvailableUsersLoading(false);
    }
  }, []);

  const createDoctor = useCallback(
    async (doctorData: Partial<Doctor>) => {
      const selection = availableUsersSelection.current;
      const owner = ++requestStateOwner.current;
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.post('/admin/doctors', normalizeDoctorPayload(doctorData));
        await Promise.all([loadDoctors(owner), loadAvailableUsers(null, selection)]);
        return response.data;
      } catch (err) {
        logger.error('Ошибка создания врача:', err);
        const errorMessage =
          getErrorMessage(err) || 'Ошибка создания врача';
        if (owner === requestStateOwner.current) {
          // A sibling follow-up GET may still be pending after Promise.all
          // rejects. It must not erase the current operation's error.
          requestStateOwner.current += 1;
          setRequestState(errorState<unknown>(String(err)));
        }
        throw new Error(errorMessage);
      }
    },
    [loadDoctors, loadAvailableUsers]
  );

  const updateDoctor = useCallback(
    async (id: string | number, doctorData: Partial<Doctor>) => {
      const selection = availableUsersSelection.current;
      const owner = ++requestStateOwner.current;
      setRequestState(loadingState<unknown>());

      try {
        const response = await api.put(`/admin/doctors/${id}`, normalizeDoctorPayload(doctorData));
        await Promise.all([loadDoctors(owner), loadAvailableUsers(id, selection)]);
        return response.data;
      } catch (err) {
        logger.error('Ошибка обновления врача:', err);
        const errorMessage =
          getErrorMessage(err) || 'Ошибка обновления врача';
        if (owner === requestStateOwner.current) {
          // A sibling follow-up GET may still be pending after Promise.all
          // rejects. It must not erase the current operation's error.
          requestStateOwner.current += 1;
          setRequestState(errorState<unknown>(String(err)));
        }
        throw new Error(errorMessage);
      }
    },
    [loadDoctors, loadAvailableUsers]
  );

  const deleteDoctor = useCallback(
    async (id: string | number) => {
      const selection = availableUsersSelection.current;
      const owner = ++requestStateOwner.current;
      setRequestState(loadingState<unknown>());

      try {
        await api.delete(`/admin/doctors/${id}`);
        await Promise.all([loadDoctors(owner), loadAvailableUsers(null, selection)]);
      } catch (err) {
        logger.error('Ошибка удаления врача:', err);
        const errorMessage =
          getErrorMessage(err) || 'Ошибка удаления врача';
        if (owner === requestStateOwner.current) {
          // A sibling follow-up GET may still be pending after Promise.all
          // rejects. It must not erase the current operation's error.
          requestStateOwner.current += 1;
          setRequestState(errorState<unknown>(String(err)));
        }
        throw new Error(errorMessage);
      }
    },
    [loadDoctors, loadAvailableUsers]
  );

  const filteredDoctors = doctors.filter((doctor) => {
    const doctorName = doctor.user?.full_name || (doctor.user as { username?: string } | undefined)?.username || '';
    const doctorEmail = (doctor.user as { email?: string } | undefined)?.email || '';
    const doctorPhone = (doctor.user as { phone?: string } | undefined)?.phone || '';
    const doctorSpecialty = doctor.specialty || '';
    const doctorCabinet = doctor.cabinet != null ? String(doctor.cabinet) : '';

    const matchesSearch =
      !searchTerm ||
      doctorName.toLowerCase().includes(searchTerm.toLowerCase()) ||
      doctorSpecialty.toLowerCase().includes(searchTerm.toLowerCase()) ||
      doctorEmail.toLowerCase().includes(searchTerm.toLowerCase()) ||
      doctorPhone.toLowerCase().includes(searchTerm.toLowerCase()) ||
      doctorCabinet.toLowerCase().includes(searchTerm.toLowerCase());

    const matchesSpecialization =
      !filterSpecialization ||
      doctorSpecialty.toLowerCase().includes(filterSpecialization.toLowerCase());

    const matchesDepartment =
      !filterDepartment || doctorSpecialty.toLowerCase() === filterDepartment.toLowerCase();

    const matchesStatus =
      !filterStatus || (doctor.active ? 'active' : 'inactive') === filterStatus;

    return (
      matchesSearch &&
      matchesSpecialization &&
      matchesDepartment &&
      matchesStatus
    );
  });

  useEffect(() => {
    void refreshDoctors();
    void loadAvailableUsers();
  }, [refreshDoctors, loadAvailableUsers]);

  return {
    doctors: filteredDoctors,
    allDoctors: doctors,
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
    refresh: refreshDoctors,
    refreshAvailableUsers: loadAvailableUsers,
  };
};

export default useDoctors;
