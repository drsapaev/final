import { useState, useEffect, useCallback, useRef } from 'react';
import logger from '../utils/logger';
import {
  fetchAvailableSpecialists,
  fetchQueuesToday,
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
  QueueActionResponse,
} from '../types/domain/queue';

// Hook-specific return type — React surface, stays local.
export interface UseQueueManagerReturn {
  loading: boolean;
  specialists: QueueSpecialist[];
  specialistsLoading: boolean;
  specialistsError: string | null;
  queueData: QueueData | null;
  statistics: QueueStats | null;
  qrData: QrData | null;
  loadSpecialists: () => Promise<QueueSpecialist[]>;
  loadQueueSnapshot: (args: LoadQueueSnapshotArgs) => Promise<QueueData | null>;
  generateDoctorQRCode: (args: GenerateDoctorQRCodeArgs) => Promise<QrData>;
  generateClinicQRCode: (args: GenerateClinicQRCodeArgs) => Promise<QrData>;
  openReceptionForDoctor: (args: ReceptionSlotArgs) => Promise<QueueActionResponse>;
  closeReceptionForDoctor: (args: ReceptionSlotArgs) => Promise<QueueActionResponse>;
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
  if (!Number.isFinite(doctorId) || doctorId <= 0) return null;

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

  const getDoctorQueueForSelection = (queue: QueueData): QueueData | null => {
    // A queue with a resource owner is handled by the routing fallback below;
    // it must never be mistaken for a physician-owned queue.
    if (queue.queue_resource_id !== undefined && queue.queue_resource_id !== null) {
      return null;
    }

    const entries = Array.isArray(queue.entries) ? queue.entries : [];
    const hasEntryOwnerMetadata = entries.some((entry) =>
      (entry.queue_owner_kind !== undefined && entry.queue_owner_kind !== null)
      || (entry.queue_owner_id !== undefined && entry.queue_owner_id !== null)
    );

    if (hasEntryOwnerMetadata) {
      // A specialty-level bucket may contain entries from several doctors.
      // Entry ownership is authoritative over the bucket's legacy
      // specialist_id, which may describe only the first doctor in the group.
      const ownedEntries = entries.filter((entry) =>
        String(entry.queue_owner_kind ?? '').trim().toLowerCase() === 'doctor'
        && Number(entry.queue_owner_id) === doctorId
      );
      if (ownedEntries.length === 0) return null;

      const dailyQueueIds = Array.from(new Set(
        ownedEntries
          .map((entry) => entry.daily_queue_id)
          .filter((id): id is string | number => id !== undefined && id !== null && id !== '')
          .map((id) => String(id))
      ));
      const dailyQueueId = dailyQueueIds.length === 1
        ? ownedEntries.find((entry) => String(entry.daily_queue_id) === dailyQueueIds[0])?.daily_queue_id ?? null
        : null;

      const scopedStats = buildStatsForDoctorEntries(ownedEntries);
      logger.debug('[useQueueManager] Найдена очередь с точными владельцами записей:', {
        doctorId,
        specialty: queue.specialty,
        entryCount: ownedEntries.length,
        dailyQueueId,
      });

      return {
        ...queue,
        specialist_id: doctorId,
        daily_queue_id: dailyQueueId,
        entries: ownedEntries,
        stats: scopedStats,
          statistics: scopedStats,
      };
    }

    // Older responses without per-entry ownership retain their exact
    // specialist match. A response with owner metadata never falls back to
    // this bucket-level field, so another same-specialty doctor's records
    // cannot leak into the selected doctor's view.
    if (queue.specialist_id !== undefined && queue.specialist_id !== null) {
      const queueSpecialistId = Number(queue.specialist_id);
      if (queueSpecialistId === doctorId) {
        logger.debug('[useQueueManager] Найдена очередь по specialist_id:', {
          queueSpecialistId,
          doctorId,
          specialty: queue.specialty
        });
        return queue;
      }
    }

    return null;
  };

  // Prefer the doctor's own queue if the response also exposes a resource
  // queue routed to that doctor's legacy specialty.
  const doctorQueue = payload.queues
    .map(getDoctorQueueForSelection)
    .find((queue): queue is QueueData => queue !== null) ?? null;
  const resourceQueue = doctorQueue ? null : payload.queues.find((queue) => {
    const routing = queue.routing_specialists;
    const hasOwnerMetadata = Array.isArray(queue.entries) && queue.entries.some((entry) =>
      (entry.queue_owner_kind !== undefined && entry.queue_owner_kind !== null)
      || (entry.queue_owner_id !== undefined && entry.queue_owner_id !== null)
    );
    const matchesRouting = Array.isArray(routing) && routing.some((id) => Number(id) === doctorId);
    const isResourceQueue = queue.queue_resource_id !== undefined && queue.queue_resource_id !== null;
    const hasNoPhysicianOwner = queue.specialist_id === undefined || queue.specialist_id === null;
    return matchesRouting && (isResourceQueue || (!hasOwnerMetadata && hasNoPhysicianOwner));
  }) ?? null;
  const foundQueue = doctorQueue ?? resourceQueue;

  if (resourceQueue) {
    logger.debug('[useQueueManager] Найдена ресурсная очередь:', {
      doctorId,
      queueResourceId: resourceQueue.queue_resource_id,
      specialty: resourceQueue.specialty
    });
  }

  if (!foundQueue) {
    logger.warn('[useQueueManager] ❌ Очередь не найдена для врача:', {
      specialistId,
      doctorId,
      doctorIdFromDoctor: doctor?.id,
      availableQueues: payload.queues.map(q => ({
        specialist_id: q.specialist_id,
        specialty: q.specialty
      }))
    });
  }

  return foundQueue || null;
};

const buildStatsFromEntries = (entries: QueueEntry[] = []): QueueStats => ({
  total_entries: entries.length,
  waiting: entries.filter((entry) => entry.status === 'waiting').length,
  completed: entries.filter((entry) => entry.status === 'completed').length,
});

const buildStatsForDoctorEntries = (entries: QueueEntry[] = []): QueueStats => {
  const count = (status: QueueEntry['status']) => entries.filter((entry) => entry.status === status).length;
  const completed = count('completed') + count('served');
  return {
    total_entries: entries.length,
    waiting: entries.filter(entry => ['waiting', 'queued'].includes(String(entry.status))).length,
    called: count('called'),
    in_service: count('in_service'),
    in_cabinet: count('in_cabinet'),
    completed,
    served: count('served'),
    skipped: count('skipped'),
    cancelled: count('cancelled'),
  };
};

export const useQueueManager = (): UseQueueManagerReturn => {
  const [loading, setLoading] = useState<boolean>(false);
  const [specialistsLoading, setSpecialistsLoading] = useState<boolean>(true);
  const [specialistsError, setSpecialistsError] = useState<string | null>(null);
  // REG-FE-035: монотонная эпоха снапшот-запросов (см. loadQueueSnapshot).
  const snapshotEpochRef = useRef(0);
  const [specialists, setSpecialists] = useState<QueueSpecialist[]>([]);
  const [queueData, setQueueData] = useState<QueueData | null>(null);
  const [statistics, setStatistics] = useState<QueueStats | null>(null);
  const [qrData, setQrData] = useState<QrData | null>(null);

  const loadSpecialists = useCallback(async () => {
    setLoading(true);
    setSpecialistsLoading(true);
    setSpecialistsError(null);
    try {
      const data = (await fetchAvailableSpecialists()) as QueueSpecialist[];
      setSpecialists(data);
      return data;
    } catch (err: unknown) {
      const failure = toError(err, 'Не удалось загрузить список доступных специалистов');
      setSpecialists([]);
      setSpecialistsError(failure.message);
      throw failure;
    } finally {
      setLoading(false);
      setSpecialistsLoading(false);
    }
  }, []);

  const loadQueueSnapshot = useCallback(
    async ({ specialistId, targetDate, doctor, dailyQueueId }: LoadQueueSnapshotArgs): Promise<QueueData | null> => {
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
        if (payload.date && payload.date !== targetDate) throw new Error('Queue date mismatch');
        let queue: QueueData | null = null;
        if (dailyQueueId === undefined) {
          queue = pickQueueForDoctor(payload, specialistId, doctor);
        } else if (dailyQueueId != null && dailyQueueId > 0) {
          // The reception endpoint confirms even an empty physical queue.
          // Never borrow specialty, cabinet or statistics from a sibling queue.
          const entries = (payload.queues ?? []).flatMap(bucket => bucket.entries ?? [])
            .filter(entry => Number(entry.daily_queue_id) === dailyQueueId);
          if (entries.some(entry => entry.queue_owner_kind === 'doctor'
              && Number(entry.queue_owner_id) !== Number(specialistId))) {
            throw new Error('Queue owner mismatch');
          }
          const stats = buildStatsForDoctorEntries(entries);
          queue = { daily_queue_id: dailyQueueId, queue_id: dailyQueueId, entries, stats, statistics: stats };
        }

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

  const openReceptionForDoctor = useCallback(
    async ({ specialistId, targetDate, dailyQueueId }: ReceptionSlotArgs): Promise<QueueActionResponse> => {
      if (!specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        const result = (await openReceptionSlot({
          day: targetDate,
          specialistId, dailyQueueId,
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
    async ({ specialistId, targetDate, dailyQueueId, expectedOpenedAt }: ReceptionSlotArgs): Promise<QueueActionResponse> => {
      if (!specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        const result = (await closeReceptionSlot({
          day: targetDate,
          specialistId, dailyQueueId, expectedOpenedAt,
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
    specialistsLoading,
    specialistsError,
    queueData,
    statistics,
    qrData,
    loadSpecialists,
    loadQueueSnapshot,
    generateDoctorQRCode,
    generateClinicQRCode,
    openReceptionForDoctor,
    closeReceptionForDoctor,
    callNextPatientInQueue,
    setQrData,
  };
};
