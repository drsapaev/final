
import { useEffect, useMemo, useState } from 'react';
import ModernQueueManager, { type ModernQueueManagerDoctor } from './queue/ModernQueueManager';
import React from 'react';
import auth from '../stores/auth';
import type { QueueActionResponse } from '../types/domain/queue';

/**
 * Легкий адаптер, который подключает макос-панели к новому ModernQueueManager.
 * Вся бизнес-логика очереди вынесена на backend и в кастомные хуки.
 */
interface QueueIntegrationProps {
  specialistId?: string;
  specialty?: string;
  onStartVisit?: (patient: NonNullable<QueueActionResponse['patient']>) => boolean | void | Promise<boolean | void>;
}

const QueueIntegration = ({
  specialistId = '',
  specialty = '',
  onStartVisit,
}: QueueIntegrationProps): React.JSX.Element | null => {
  const [authProfile, setAuthProfile] = useState(auth.getState().profile);

  useEffect(() => {
    const unsubscribe = auth.subscribe((state) => {
      setAuthProfile(state.profile || null);
    });

    return unsubscribe;
  }, []);

  const resolvedSpecialist = useMemo(() => {
    // The QR catalog contains only bookable doctors. It must not choose the
    // owner of an authenticated doctor's queue, even by matching specialty.
    const doctorId = authProfile?.doctor_id || specialistId;
    if ((typeof doctorId !== 'number' && typeof doctorId !== 'string') || !String(doctorId).trim()) {
      return null;
    }

    const doctorName = authProfile?.full_name || authProfile?.name;
    const doctorSpecialty = specialty || authProfile?.specialty;
    return {
      id: doctorId,
      specialty: doctorSpecialty,
      department: doctorSpecialty,
      full_name: doctorName,
      name: doctorName,
    } satisfies ModernQueueManagerDoctor;
  }, [authProfile?.doctor_id, authProfile?.full_name, authProfile?.name, authProfile?.specialty, specialistId, specialty]);

  const queueDoctors = useMemo<ModernQueueManagerDoctor[]>(
    () => (resolvedSpecialist ? [resolvedSpecialist] : []),
    [resolvedSpecialist],
  );

  return (
    <ModernQueueManager
      mode="doctor"
      doctorQueueSpecialty={specialty}
      selectedDoctor={resolvedSpecialist?.id ? String(resolvedSpecialist.id) : ''}
      doctors={queueDoctors}
      onStartVisit={onStartVisit}
    />
  );
};


export default QueueIntegration;
