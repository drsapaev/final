import { useState, useEffect, useCallback, useRef } from 'react';
import logger from '../utils/logger';
import {
  fetchAvailableSpecialists,
  fetchQueuesToday,
  fetchReceptionOptions,
  generateDoctorQrToken,
  generateClinicQrToken,
  openReceptionSlot,
  closeReceptionSlot,
  callNextQueuePatient,
} from '../api/queue';
import type {
  QueueSpecialist,
  QueueStats,
  QueueEntry,
  QueueData,
  QueuePayload,
  QrData,
  LoadQueueSnapshotArgs,
  GenerateDoctorQRCodeArgs,
  GenerateClinicQRCodeArgs,
  ReceptionSlotArgs,
  ReceptionOptions,
  OpenReceptionArgs,
  CloseReceptionArgs,
  QueueActionResponse,
} from '../types/domain/queue';

// Re-export domain types for backwards compatibility with any callers
// that still import from '@/hooks/useQueueManager'. New code should
// import directly from '@/types/domain/queue'.
export type {
  QueueSpecialist,
  QueueStats,
  QueueEntry,
  QueueData,
  QueuePayload,
  QrData,
  LoadQueueSnapshotArgs,
  GenerateDoctorQRCodeArgs,
  GenerateClinicQRCodeArgs,
  ReceptionSlotArgs,
  ReceptionOptions,
  OpenReceptionArgs,
  CloseReceptionArgs,
  QueueActionResponse,
} from '../types/domain/queue';

// Hook-specific return type — React surface, stays local.
export interface UseQueueManagerReturn {
  loading: boolean;
  specialists: QueueSpecialist[];
  queueData: QueueData | null;
  statistics: QueueStats | null;
  qrData: QrData | null;
  loadSpecialists: () => Promise<QueueSpecialist[]>;
  loadQueueSnapshot: (args: LoadQueueSnapshotArgs) => Promise<QueueData | null>;
  generateDoctorQRCode: (args: GenerateDoctorQRCodeArgs) => Promise<QrData>;
  generateClinicQRCode: (args: GenerateClinicQRCodeArgs) => Promise<QrData>;
  loadReceptionOptions: (args: ReceptionSlotArgs) => Promise<ReceptionOptions>;
  openReceptionForDoctor: (args: OpenReceptionArgs) => Promise<QueueActionResponse>;
  closeReceptionForDoctor: (args: CloseReceptionArgs) => Promise<QueueActionResponse>;
  callNextPatientInQueue: (args: ReceptionSlotArgs) => Promise<QueueActionResponse>;
  setQrData: (data: QrData | null) => void;
}

const toError = (err: unknown, fallback: string): Error => {
  if (err instanceof Error) {
    return err;
  }
  if (typeof err === 'string') {
    return new Error(err);
  }
  if (err && typeof err === 'object' && 'detail' in err) {
    return new Error(
      typeof (err as Record<string, unknown>).detail === 'string' ? (err as Record<string, unknown>).detail as string : JSON.stringify((err as Record<string, unknown>).detail)
    );
  }
  return new Error(fallback);
};

const pickQueueForDoctor = (
  payload: QueuePayload | null | undefined,
  specialistId: string | number,
  doctor?: QueueSpecialist,
): QueueData | null => {
  if (!payload?.queues) {
    logger.warn('[useQueueManager] pickQueueForDoctor: payload.queues отсутствует');
    return null;
  }

  const doctorId = Number(specialistId);

  // ✅ ОТЛАДКА: Логируем входные данные (только в dev — logger.debug
  // is gated by isDevelopment check in utils/logger.js)
  logger.debug('[useQueueManager] pickQueueForDoctor:', {
    specialistId,
    doctorId,
    doctorIdFromDoctor: doctor?.id,
    availableQueues: payload.queues.map(q => ({
      specialist_id: q.specialist_id,
      specialty: q.specialty,
      queue_id: q.queue_id
    }))
  });

  for (const queue of payload.queues) {
    if (queue.queue_resource_id == null && Array.isArray(queue.entries)) {
      // The specialty bucket can hold rows from several doctors. Use the
      // persisted ownership on each row when selecting within that bucket.
      const doctorRows = queue.entries.filter(
        (entry) => entry.queue_owner_kind === 'doctor' && (entry.queue_owner_id ?? 0) > 0,
      );
      const owners = new Set(doctorRows.map((entry) => entry.queue_owner_id));
      // A single owner can still contradict the legacy bucket representative.
      // Keep the legacy adapter for matching buckets and ownerless entries.
      const ownerConflictsWithBucket = owners.size === 1 &&
        queue.specialist_id != null && !owners.has(Number(queue.specialist_id));
      if (owners.size > 1 || ownerConflictsWithBucket) {
        const ownerId = owners.has(doctorId) ? doctorId : Number(doctor?.id);
        const entries = doctorRows.filter((entry) => entry.queue_owner_id === ownerId);
        if (!entries.length) continue;

        const queueIds = new Set(entries
          .map((entry) => entry.daily_queue_id)
          .filter((id): id is number => id != null && id > 0));
        if (!queueIds.size) continue;

        return {
          specialist_id: ownerId,
          specialty: queue.specialty,
          queue_id: queueIds.size === 1 ? queueIds.values().next().value : undefined,
          entries,
          stats: buildStatsFromEntries(entries),
        };
      }
    }

    // Приоритет 1: Точное совпадение по specialist_id
    if (queue.specialist_id !== undefined && queue.specialist_id !== null) {
      const queueSpecialistId = Number(queue.specialist_id);
      if (queueSpecialistId === doctorId || (doctor?.id && queueSpecialistId === Number(doctor.id))) {
        logger.debug('[useQueueManager] ✅ Найдена очередь по specialist_id:', {
          queueSpecialistId,
          doctorId,
          doctorIdFromDoctor: doctor?.id,
          specialty: queue.specialty
        });
        return queue;
      }
    }
    // QD-2C (Codex round-17 P1): ресурсная ось — чистая очередь реестра
    // (specialist_id null, queue_resource_id задан) маршрутизируется
    // через routing_specialists: легаси-специалисты, чья специальность
    // ведёт в тег реестра. Без этой оси выбор легаси lab/ЭКГ специалиста
    // подменял живую ресурсную очередь пустой и скрывал ожидающих
    // пациентов; владение остаётся на оси ресурса (specialist_id null).
    const routing = queue.routing_specialists;
    if (Array.isArray(routing) && routing.length > 0) {
      const matched = routing.some(
        (rid) => Number(rid) === doctorId || (doctor?.id && Number(rid) === Number(doctor.id))
      );
      if (matched) {
        logger.debug('[useQueueManager] ✅ Найдена очередь по routing_specialists (ресурсная ось):', {
          doctorId,
          doctorIdFromDoctor: doctor?.id,
          queueResourceId: queue.queue_resource_id,
          specialty: queue.specialty
        });
        return queue;
      }
    }
  }

  logger.warn('[useQueueManager] ❌ Очередь не найдена для врача:', {
    specialistId,
    doctorId,
    doctorIdFromDoctor: doctor?.id,
    availableQueues: payload.queues.map(q => ({
      specialist_id: q.specialist_id,
      specialty: q.specialty
    }))
  });
  return null;
};

const buildStatsFromEntries = (entries: QueueEntry[] = []): QueueStats => ({
  total_entries: entries.length,
  waiting: entries.filter((entry) => entry.status === 'waiting').length,
  completed: entries.filter((entry) => entry.status === 'completed' || entry.status === 'served').length,
});

export const useQueueManager = (): UseQueueManagerReturn => {
  const [loading, setLoading] = useState<boolean>(false);
  // REG-FE-035: монотонная эпоха снапшот-запросов (см. loadQueueSnapshot).
  const snapshotEpochRef = useRef(0);
  const [specialists, setSpecialists] = useState<QueueSpecialist[]>([]);
  const [queueData, setQueueData] = useState<QueueData | null>(null);
  const [statistics, setStatistics] = useState<QueueStats | null>(null);
  const [qrData, setQrData] = useState<QrData | null>(null);

  const loadSpecialists = useCallback(async () => {
    setLoading(true);
    try {
      const data = (await fetchAvailableSpecialists()) as QueueSpecialist[];
      setSpecialists(data);
      return data;
    } catch (err: unknown) {
      throw toError(err, 'Не удалось загрузить список доступных специалистов');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadQueueSnapshot = useCallback(
    async ({ specialistId, targetDate, doctor }: LoadQueueSnapshotArgs): Promise<QueueData | null> => {
      // REG-FE-035 (audit ledger 3803): эпоха запроса — последний выбранный
      // врач/дата владеет состоянием. Запоздалый ответ сменённого запроса
      // (успех, отказ или finally) не должен ни перезаписать более новый
      // снапшот, ни снять общий loading пока новый запрос в полёте.
      // REG-FE-068 (audit ledger 3803): эпоха инкрементируется ДО раннего
      // выхода — отмена выбора врача тоже переход жизненного цикла снапшота.
      // Раньше выход без инкремента оставал активной эпоху запроса
      // предыдущего врача: его запоздалый ответ проходил проверку эпохи и
      // воскрешал очередь ОТМЕНЁННОГО врача после очистки выбора.
      const epoch = ++snapshotEpochRef.current;

      if (!specialistId) {
        // Отмена выбора: инкремент выше уже сместил любой запрос в полёте.
        // Очищаем очередь и сбрасываем статистику в null — UI не должен
        // продолжать рендерить очередь врача, выбор которого снят.
        // Loading снимаем здесь: finally сменённого запроса его больше не
        // снимет.
        // PR-3856 review follow-up: statistics = null (а НЕ {0,0,0}) —
        // «врач не выбран» не значит «пустая очередь»; нулевые карточки
        // статистики вводили в заблуждение и меняли визуальные эталоны
        // спец-панелей (dermatology/dentistry), плюс новый объект на каждый
        // вызов при пустом выборе мог зациклить перерендеры у потребителей
        // без memoized doctors. null = то же состояние, что и до первого
        // выбора — рендер идентичен baseline.
        setQueueData(null);
        setStatistics(null);
        setLoading(false);
        return null;
      }

      setLoading(true);
      try {
        const payload = (await fetchQueuesToday(targetDate)) as QueuePayload;
        if (epoch !== snapshotEpochRef.current) {
          return null;
        }

        // REG-FE-042 (audit ledger 3803): null = «Очередь не найдена» —
        // QueueTable различает не-найденную очередь и реальную пустую.
        // Фабрика «пустой» очереди с id специалиста стирает это различие
        // и маскирует неверный выбор/владение — больше не подменяем.
        const queue: QueueData | null = pickQueueForDoctor(payload, specialistId, doctor);

        setQueueData(queue);

        const statsPayload: QueueStats = queue
          ? queue.stats ||
            queue.statistics ||
            buildStatsFromEntries(queue.entries)
          : { total_entries: 0, waiting: 0, completed: 0 };

        setStatistics({
          total_entries:
            statsPayload.total_entries ??
            statsPayload.total ??
            statsPayload.totalEntries ??
            0,
          waiting:
            statsPayload.waiting ??
            statsPayload.waiting_entries ??
            statsPayload.waitingCount ??
            0,
          completed:
            statsPayload.completed ??
            statsPayload.served ??
            statsPayload.served_count ??
            0,
        });

        return queue;
      } catch (err: unknown) {
        if (epoch !== snapshotEpochRef.current) {
          // Отказ сменённого запроса не должен падать в UI более нового
          // вызова — его владелец уже другой.
          return null;
        }
        // QMAN-FE-001 (audit 3886): the CURRENT selection failed to load —
        // fail closed. The previous selection's queue/statistics must not
        // stay on screen as if they were the current selection's data
        // (another doctor's rows and is_open decisions are not this
        // selection's truth). Clear the snapshot and let the caller
        // surface a recoverable error with a retry.
        setQueueData(null);
        setStatistics(null);
        throw toError(err, 'Ошибка загрузки очереди');
      } finally {
        if (epoch === snapshotEpochRef.current) {
          setLoading(false);
        }
      }
    },
    []
  );

  const generateDoctorQRCode = useCallback(
    async ({
      specialistId,
      targetDate,
      department,
      specialistName,
      expiresHours = 24,
    }: GenerateDoctorQRCodeArgs) => {
      if (!specialistId || !targetDate) {
        throw new Error('Выберите врача и дату');
      }

      setLoading(true);
      try {
        const payload = (await generateDoctorQrToken({
          specialistId,
          department,
          targetDate,
          expiresHours,
        })) as QrData;
        setQrData({
          ...payload,
          specialist_name: payload.specialist_name || specialistName || 'Врач',
          day: payload.day || targetDate,
          is_clinic_wide: false,
        });
        return payload;
      } catch (err: unknown) {
        throw toError(err, 'Ошибка генерации QR кода');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const generateClinicQRCode = useCallback(
    async ({ targetDate, expiresHours = 24 }: GenerateClinicQRCodeArgs) => {
      if (!targetDate) {
        throw new Error('Выберите дату');
      }

      setLoading(true);
      try {
        const payload = (await generateClinicQrToken({
          targetDate,
          expiresHours,
        })) as QrData;
        setQrData({
          ...payload,
          specialist_name: 'Все специалисты',
          day: payload.day || targetDate,
          is_clinic_wide: true,
        });
        return payload;
      } catch (err: unknown) {
        throw toError(err, 'Ошибка генерации общего QR кода');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const loadReceptionOptions = useCallback(
    ({ specialistId, targetDate }: ReceptionSlotArgs) => fetchReceptionOptions({ day: targetDate, specialistId }),
    [],
  );

  const openReceptionForDoctor = useCallback(
    async ({ specialistId, targetDate, dailyQueueId }: OpenReceptionArgs): Promise<QueueActionResponse> => {
      if (!specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        const result = (await openReceptionSlot({
          day: targetDate,
          specialistId,
          dailyQueueId,
        })) as QueueActionResponse;
        return result;
      } catch (err: unknown) {
        throw toError(err, 'Ошибка открытия приема');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  // UX Audit Registrar #7: closeReceptionForDoctor — закрытие приёма.
  const closeReceptionForDoctor = useCallback(
    async ({ specialistId, targetDate, dailyQueueId, expectedOpenedAt }: CloseReceptionArgs): Promise<QueueActionResponse> => {
      if (!specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        const result = (await closeReceptionSlot({
          day: targetDate,
          specialistId,
          dailyQueueId,
          expectedOpenedAt,
        })) as QueueActionResponse;
        return result;
      } catch (err: unknown) {
        throw toError(err, 'Ошибка закрытия приема');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const callNextPatientInQueue = useCallback(
    async ({ specialistId, targetDate }: ReceptionSlotArgs): Promise<QueueActionResponse> => {
      if (!specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        const result = (await callNextQueuePatient({
          specialistId,
          targetDate,
        })) as QueueActionResponse;
        return result;
      } catch (err: unknown) {
        throw toError(err, 'Ошибка вызова пациента');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    loadSpecialists().catch(() => undefined);
  }, [loadSpecialists]);

  return {
    loading,
    specialists,
    queueData,
    statistics,
    qrData,
    loadSpecialists,
    loadQueueSnapshot,
    generateDoctorQRCode,
    generateClinicQRCode,
    loadReceptionOptions,
    openReceptionForDoctor,
    closeReceptionForDoctor,
    callNextPatientInQueue,
    setQrData,
  };
};
