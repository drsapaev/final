import { useState, useEffect, useCallback, useRef } from 'react';
import logger from '../utils/logger';
import {
  fetchAvailableSpecialists,
  fetchQueuesToday,
  fetchReceptionState,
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
  CallNextQueueArgs,
  OpenReceptionArgs,
  CloseReceptionArgs,
  ReceptionQueue,
  ReceptionState,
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
  receptionState: (ReceptionState & { key: string; selected?: ReceptionQueue; needsChoice: boolean }) | null;
  specialists: QueueSpecialist[];
  queueData: QueueData | null;
  statistics: QueueStats | null;
  qrData: QrData | null;
  loadSpecialists: () => Promise<QueueSpecialist[]>;
  loadQueueSnapshot: (args: LoadQueueSnapshotArgs) => Promise<QueueData | null>;
  generateDoctorQRCode: (args: GenerateDoctorQRCodeArgs) => Promise<QrData>;
  generateClinicQRCode: (args: GenerateClinicQRCodeArgs) => Promise<QrData>;
  openReceptionForDoctor: (args: OpenReceptionArgs) => Promise<QueueActionResponse>;
  closeReceptionForDoctor: (args: CloseReceptionArgs) => Promise<QueueActionResponse>;
  callNextPatientInQueue: (args: CallNextQueueArgs) => Promise<QueueActionResponse>;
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

  // ✅ ИСПРАВЛЕНО: Проверяем только по specialist_id (точное совпадение)
  // Это гарантирует, что для врача с ID=1,2,3 будет найдена именно его очередь
  const foundQueue = payload.queues.find((queue) => {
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
        return true;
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
        return true;
      }
    }
    return false;
  });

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

// The today list groups entries by specialty. Its ordinal queue_id is not
// the physical ID and a bucket may contain tickets from several queues.
function dailyQueueSnapshot(payload: QueuePayload, selected: ReceptionQueue, specialistId: string | number): QueueData {
  const entries = (payload.queues ?? []).flatMap(bucket => bucket.entries ?? [])
    .filter(entry => entry.daily_queue_id === selected.id);
  if (entries.some(entry => entry.queue_owner_kind === 'doctor' && Number(entry.queue_owner_id) !== Number(specialistId))) {
    throw new Error('Queue owner mismatch');
  }
  // The registrar API uses `served` for a completed ticket. Normalize only
  // the presentation copy so the selected queue's badge and totals agree.
  return {
    entries: entries.map(entry => entry.status === 'served' ? { ...entry, status: 'completed' as const } : entry),
    is_open: selected.opened_at !== null,
    opened_at: selected.opened_at,
  };
}

export const useQueueManager = (): UseQueueManagerReturn => {
  const [loading, setLoading] = useState<boolean>(false);
  // REG-FE-035: монотонная эпоха снапшот-запросов (см. loadQueueSnapshot).
  const snapshotEpochRef = useRef(0);
  // A sole queue is selected implicitly. Keep its physical ID across polls,
  // failed reads and 409s until the user changes the selection.
  const implicitQueue = useRef<{ key: string; id: number } | null>(null);
  const [receptionState, setReceptionState] = useState<UseQueueManagerReturn['receptionState']>(null);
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
    async ({ specialistId, targetDate, doctor, reception }: LoadQueueSnapshotArgs): Promise<QueueData | null> => {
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
      setReceptionState(null);
      if (!specialistId || implicitQueue.current?.key !== reception?.key) implicitQueue.current = null;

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
        const [payload, state] = await Promise.all([
          fetchQueuesToday(targetDate),
          reception ? fetchReceptionState({ specialistId, targetDate }) : null,
        ]);
        if (epoch !== snapshotEpochRef.current) {
          return null;
        }

        // REG-FE-042 (audit ledger 3803): null = «Очередь не найдена» —
        // QueueTable различает не-найденную очередь и реальную пустую.
        // Фабрика «пустой» очереди с id специалиста стирает это различие
        // и маскирует неверный выбор/владение — больше не подменяем.
        let queue: QueueData | null;
        if (reception && state) {
          if (payload.date !== targetDate) throw new Error('Queue date mismatch');
          const id = reception.dailyQueueId ?? implicitQueue.current?.id;
          const selected = id !== undefined
            ? state.queues.find(row => row.id === id)
            : state.queues.length === 1 ? state.queues[0] : undefined;
          queue = selected ? dailyQueueSnapshot(payload, selected, specialistId) : null;
          if (selected && reception.dailyQueueId === null) {
            implicitQueue.current = { key: reception.key, id: selected.id };
          }
          const needsChoice = !selected && (state.queues.length > 0 || id !== undefined);
          setReceptionState({ ...state, key: reception.key, selected, needsChoice });
        } else {
          queue = pickQueueForDoctor(payload, specialistId, doctor);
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
      setLoading(true);
      try {
        const payload = (await generateClinicQrToken({
          targetDate,
          expiresHours,
        })) as QrData;
        const day = payload.day;
        if (typeof day !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(day)
          || !Number.isFinite(Date.parse(day + 'T00:00:00Z'))
          || new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) !== day
          || (targetDate && day !== targetDate)) {
          throw new RangeError('Invalid clinic QR day');
        }
        setQrData({
          ...payload,
          specialist_name: 'Все специалисты',
          day,
          target_date: day,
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
    async (args: OpenReceptionArgs): Promise<QueueActionResponse> => {
      if (!args.specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        return await openReceptionSlot(args);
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
    async (args: CloseReceptionArgs): Promise<QueueActionResponse> => {
      if (!args.specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        return await closeReceptionSlot(args);
      } catch (err: unknown) {
        throw toError(err, 'Ошибка закрытия приема');
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const callNextPatientInQueue = useCallback(
    async (args: CallNextQueueArgs): Promise<QueueActionResponse> => {
      if (!args.specialistId) {
        throw new Error('Выберите врача');
      }

      setLoading(true);
      try {
        const result = (await callNextQueuePatient(args)) as QueueActionResponse;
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
    receptionState,
    specialists,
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
