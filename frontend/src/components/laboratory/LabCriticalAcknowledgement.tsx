import { useEffect, useRef, useState, type ReactNode } from 'react';
import { labOperationsApi, type LabCriticalTask } from '../../api/labOperations';
import { Button } from '../ui/macos';
import type { getLabOperationsLabels } from './labOperationsLabels';

interface LabCriticalAcknowledgementProps {
  viewOnly?: boolean;
  visitId: number;
  refresh: number;
  reportsReady: boolean;
  reportIds: number[];
  labels: ReturnType<typeof getLabOperationsLabels>;
}

type BatchProps = Pick<LabCriticalAcknowledgementProps, 'labels' | 'refresh' | 'viewOnly'> & {
  visitIds: number[];
  children: (receipts: (reportIds: number[]) => ReactNode) => ReactNode;
};

// The enclosing chart/inbox is keyed by patient, visit and session. Within that
// scope, appended pages share requests even when visits are interleaved.
export function LabCriticalBatch({ visitIds, refresh, labels, viewOnly, children }: BatchProps) {
  const [inbox, setInbox] = useState<{ refresh: number; tasks: LabCriticalTask[]; error: boolean }>();
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [failedId, setFailedId] = useState<number | null>(null);
  const request = useRef<AbortController | null>(null);
  const requested = useRef(new Set<number>());
  const acknowledgements = useRef(new Map<number, LabCriticalTask>());
  const ids = [...new Set(visitIds)].join(',');

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    requested.current.clear();
    acknowledgements.current.clear();
    return () => {
      controller.abort();
      request.current = null;
    };
  }, [refresh]);

  useEffect(() => {
    const signal = request.current?.signal;
    if (!signal || !ids) return;
    const missing = ids.split(',').map(Number).filter(id => !requested.current.has(id));
    missing.forEach(id => requested.current.add(id));

    async function load(visits: number[], signal: AbortSignal) {
      const scope = visits.length === 1 ? visits[0] : visits;
      let before: number | undefined;
      try {
        while (!signal.aborted) {
          const page: LabCriticalTask[] = before === undefined
            ? await labOperationsApi.listCritical(scope, signal)
            : await labOperationsApi.listCritical(scope, signal, before);
          if (signal.aborted) return;
          if (!Array.isArray(page) || page.some(row => !Number.isSafeInteger(row.id)
            || row.id <= 0 || (before != null && row.id >= before))) throw new Error('invalid task page');
          // An acknowledgement may have completed after the GET snapshot.
          const tasks = page.map(row => acknowledgements.current.get(row.id) ?? row);
          setInbox(current => ({
            refresh,
            tasks: [...(current?.refresh === refresh ? current.tasks : []), ...tasks],
            error: current?.refresh === refresh && current.error,
          }));
          if (page.length < 50) return;
          before = page[page.length - 1].id;
        }
      } catch {
        if (!signal.aborted) setInbox(current => ({
          refresh, tasks: current?.refresh === refresh ? current.tasks : [], error: true,
        }));
      }
    }

    for (let i = 0; i < missing.length; i += 50) void load(missing.slice(i, i + 50), signal);
  }, [ids, refresh]);

  async function acknowledge(task: LabCriticalTask) {
    const id = task.id;
    setPendingId(id);
    setFailedId(null);
    try {
      const updated = await labOperationsApi.updateCritical(id, 'acknowledge');
      if (updated.id !== id || updated.report_instance_id !== task.report_instance_id ||
          updated.state !== 'acknowledged') throw new Error('invalid receipt');
      acknowledgements.current.set(id, updated);
      setInbox((current) => current && {
        ...current, tasks: current.tasks.map(row => row.id === id ? updated : row),
      });
    } catch {
      setFailedId(id);
    } finally {
      setPendingId(null);
    }
  }

  const currentInbox = inbox?.refresh === refresh ? inbox : undefined;
  function receipts(reportIds: number[]) {
    if (!currentInbox) return null;
    const visible = currentInbox.tasks.filter(({ report_instance_id }) => reportIds.includes(report_instance_id));
    if (!visible.length) return null;
    return (
      <section aria-label={labels.critical}>
        <strong>{labels.critical}</strong>
        {visible.some(task => task.id === failedId) && <p role="alert">{labels.requestError}</p>}
        <ul>
          {visible.map((task) => (
            <li key={task.id}>
              {labels.report} #{task.report_instance_id} · <span role="status">{labels[task.state]}</span>
              {!viewOnly && task.available_actions.includes('acknowledge') && (
                <Button size="small" variant="outline" disabled={pendingId !== null}
                  onClick={() => void acknowledge(task)}>{labels.acknowledge}</Button>
              )}
            </li>
          ))}
        </ul>
      </section>
    );
  }
  return <>
    {currentInbox?.error && <p role="alert">{labels.critical} · {labels.requestError}</p>}
    {children(receipts)}
  </>;
}

export default function LabCriticalAcknowledgement({
  visitId, refresh, reportsReady, reportIds, labels, viewOnly = false,
}: LabCriticalAcknowledgementProps) {
  return <LabCriticalBatch key={visitId} visitIds={[visitId]} refresh={refresh} labels={labels} viewOnly={viewOnly}>
    {receipts => reportsReady ? receipts(reportIds) : null}
  </LabCriticalBatch>;
}
