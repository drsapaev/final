/**
 * NURSE-V2 N2-5 — the Nurse tablet workspace (canonical route /nurse).
 *
 * NOT a DoctorPanel, no Nurse→Doctor alias, no registrar/admin surfaces:
 * a minimal serving screen answering exactly three questions — where am
 * I working, who is with me now, who is next (§5). Everything renders
 * from the N2-3 server contract; a reload rebuilds the whole state from
 * the server (§8). PHI hygiene (§11): no patient names/phones/reasons in
 * the console, no client-side audit — the server UserAuditLog is SSOT.
 *
 * Owner review round: the board renders ONLY while it still describes
 * the SELECTED station (a board for A never lingers under B's header);
 * the current patient is my claim OR the server-proven D1 handover; a
 * revocation (or a station switch) closes any open PHI dialog; a failed
 * workplaces read is a visible error, never a "no assignments" claim.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useTranslation } from '../../i18n/useTranslation';
import { NurseReasonForm } from './NurseReasonForm';
import {
  NurseDrainingCard,
  NurseWorkplacePicker,
} from './NurseWorkplacePicker';
import { canFinishStartedEntry, NurseStationBoard } from './NurseStationBoard';
import { useNurseServingBoard } from './useNurseServingBoard';
import './nurseTablet.css';

export default function NurseTabletPage() {
  const { t } = useTranslation();
  const board = useNurseServingBoard();

  const [dialog, setDialog] = useState<{
    mode: 'execution' | 'entry';
    executionId?: number;
    entryId?: number;
    started?: true;
  } | null>(null);

  const isPending = (key: string) => board.pending.has(key);

  const selectedWorkplace = useMemo(
    () =>
      board.workplaces.find(
        (workplace) =>
          workplace.queue_resource_id === board.selectedWorkplaceId,
      ) ?? null,
    [board.workplaces, board.selectedWorkplaceId],
  );

  /**
   * Owner review round (P1): the station board renders ONLY when it
   * still describes the SELECTED station — the belt-and-suspenders to
   * the state machine's switch-clearing (a stale A board must never
   * paint its patient, services or actions under B's header).
   */
  const stationBoard = useMemo(() => {
    if (board.board == null || board.selectedWorkplaceId == null) {
      return null;
    }
    return board.board.queue_resource_id === board.selectedWorkplaceId
      ? board.board
      : null;
  }, [board.board, board.selectedWorkplaceId]);

  const current = useMemo(() => {
    if (stationBoard == null) {
      return null;
    }
    // Owner review (P1): the current patient is EXCLUSIVELY my_entry —
    // the server's "the caller's own claim" answer. Another nurse's
    // active entry must NEVER stand in for it: taking one used to show
    // her patient as ours and hide [Вызвать следующего], collapsing the
    // two-nurses-one-station concurrency contract (§6) into one line.
    const my = stationBoard.my_entry;
    if (my != null && (my.status === 'called' || my.status === 'in_progress')) {
      return my;
    }
    // Owner review round (P1, the D1 handover): the ONE sanctioned
    // exception — an active entry the SERVER marks actionable for this
    // user (the claim owner's assignment is gone, or an admin-called
    // entry with no owner). A foreign entry whose owner still works
    // here stays read-only (the others block) — the predicate is
    // server-derived, never guessed client-side.
    const handover = (stationBoard.active ?? []).find(
      (entry) => entry.actionable_by_current_user === true,
    );
    return handover ?? null;
  }, [stationBoard]);

  // The station's OTHER active entries — a read-only overview block
  // ("being served by another staff member"), never a current patient
  // and never an action surface — EXCEPT a server-proven handover row,
  // which carries the explicit takeover action (owner review round).
  const otherActive = useMemo(() => {
    if (stationBoard == null) {
      return [];
    }
    const myId = current?.id ?? null;
    return (stationBoard.active ?? []).filter((entry) => entry.id !== myId);
  }, [stationBoard, current]);

  const nextWaiting = stationBoard?.waiting?.[0] ?? null;
  const waitingCount = stationBoard?.counts?.waiting ?? 0;
  const lateWork = (stationBoard?.late_pending ?? [])
    .map((entry) => ({ entry, pending: (entry.services ?? []).filter((service) => service.pending === true) }))
    .filter(({ pending }) => pending.length > 0);

  const stationLabel =
    selectedWorkplace?.resource_display_name ||
    selectedWorkplace?.resource_code ||
    t('nurse.title');
  const cabinet = selectedWorkplace?.effective_cabinet ?? null;
  // The entries endpoint also returns 404 for missing resources. Only the
  // precise _station_queue_or_error response for this station is a day
  // without an active queue. Unknown responses remain an unavailable board.
  const inactiveQueue =
    board.boardError?.status === 404 &&
    !!selectedWorkplace?.resource_queue_tag &&
    /^Очередь рабочего места не активна на дату \d{4}-\d{2}-\d{2} \(queue_tag='([^']+)'\)$/.exec(
      board.boardError.message,
    )?.[1] === selectedWorkplace.resource_queue_tag;

  const dialogBusy =
    dialog != null &&
    ((dialog.executionId != null &&
      (isPending(`complete:${dialog.executionId}`) ||
        isPending(`incomplete:${dialog.executionId}`))) ||
      (dialog.entryId != null && isPending(`entry-incomplete:${dialog.entryId}`)));

  /**
   * Owner review round (P1) + re-review (P1): a dialog closes ONLY when
   * its SUBJECT stops rendering — an entry dialog when its entry left
   * the station board; an execution dialog when the execution renders
   * in NEITHER the station services NOR the draining card. The earlier
   * blanket `stationBoard == null` close made the §8 drain-recovery
   * incomplete flow unreachable: on a stationless surface (the picker,
   * the zero-workplace screen — exactly the mid-flight-deactivation
   * scenario the draining card exists for) the dialog was killed the
   * instant it opened.
   */
  useEffect(() => {
    if (dialog == null) {
      return;
    }
    if (dialog.mode === 'entry') {
      const entryLive =
        stationBoard != null &&
        (stationBoard.active ?? []).some((entry) =>
          entry.id === dialog.entryId && (!dialog.started || canFinishStartedEntry(entry)),
        );
      if (!entryLive) {
        setDialog(null);
      }
      return;
    }
    const executionId = dialog.executionId;
    const executionLive =
      executionId != null &&
      (board.draining.some(
        (item) => item.execution.id === executionId,
      ) ||
        (stationBoard != null &&
          (stationBoard.active ?? []).some((entry) =>
            (entry.services ?? []).some(
              (service) => service.in_progress_execution_id === executionId,
            ),
          )));
    if (!executionLive) {
      setDialog(null);
    }
  }, [dialog, stationBoard, board.draining]);

  // The latest dialog subject, readable from stable callbacks (the
  // render-time mirror of the state — the workplacesRef pattern).
  const dialogRef = useRef(dialog);
  dialogRef.current = dialog;

  // Stable dialog callbacks: the Modal kit re-runs its focus effect when
  // `onClose` changes identity — an inline arrow would restart it on every
  // keystroke and steal the focus mid-typing.
  const handleDialogCancel = useCallback(() => setDialog(null), []);
  // Owner review re-review (P2): the mutation dispatch lives OUTSIDE the
  // state updater — updaters must stay pure. React StrictMode (the app
  // root wraps in it) double-invokes updaters in development: the
  // terminal incomplete mutation used to fire TWICE per submit.
  const handleDialogSubmit = useCallback(
    (reason: string) => {
      const subject = dialogRef.current;
      if (subject == null) {
        return;
      }
      if (subject.mode === 'execution' && subject.executionId != null) {
        void board.incompleteExecution(subject.executionId, reason);
      } else if (subject.mode === 'entry' && subject.entryId != null) {
        const canFinishCurrent = current?.id === subject.entryId && canFinishStartedEntry(current)
          && !(current.services ?? []).some((service) => board.pending.has(`execution:${service.visit_service_id}`));
        if (!subject.started || canFinishCurrent) {
          void board.entryIncomplete(subject.entryId, reason);
        }
      }
      setDialog(null);
    },
    [board, current],
  );

  return (
    <div className="nurse-tablet">
      <header className="nurse-tablet__header">
        <div className="nurse-tablet__station">
          <h1 className="nurse-tablet__title">{stationLabel}</h1>
          {board.selectedWorkplaceId != null &&
            board.workplaces.length > 1 && (
              <button
                type="button"
                className="nurse-btn nurse-btn--small"
                onClick={() => void board.changeWorkplace()}
              >
                {t('nurse.workplace_change')}
              </button>
            )}
        </div>
        <button
          type="button"
          className="nurse-btn nurse-btn--small"
          onClick={() => void board.refresh()}
          disabled={board.boardLoading}
        >
          {t('nurse.refresh')}
        </button>
      </header>

      {board.notice != null && (
        <div className="nurse-notice" role="status" aria-live="polite">
          <span>{t(board.notice)}</span>
          {board.notice === 'nurse.notice_retry' && (
            <button
              type="button"
              className="nurse-btn nurse-btn--small"
              onClick={() => void board.refresh()}
            >
              {t('nurse.notice_retry_action')}
            </button>
          )}
          <button
            type="button"
            className="nurse-notice__close"
            aria-label={t('nurse.notice_dismiss')}
            onClick={board.dismissNotice}
          >
            ×
          </button>
        </div>
      )}

      {board.workplacesError != null && (
        // Owner review round (P2): a failed workplaces read is VISIBLE —
        // never silently treated as "no assignments assigned".
        <div className="nurse-notice nurse-notice--error" role="alert">
          <span>{t('nurse.workplaces_unavailable')}</span>
          <button
            type="button"
            className="nurse-btn nurse-btn--small"
            onClick={() => void board.refresh()}
          >
            {t('nurse.notice_retry_action')}
          </button>
        </div>
      )}

      {/* An empty list UNDER a read error is unproven — the error notice
          above is the honest display; the "no workplace assigned" card
          renders only when the server actually said so. */}
      {(board.workplaces.length > 0 || board.workplacesError == null) && (
        <NurseWorkplacePicker
          workplaces={board.workplaces}
          loading={board.workplacesLoading}
          selectedWorkplaceId={board.selectedWorkplaceId}
          onSelect={(id) => void board.selectWorkplace(id)}
        />
      )}

      <NurseDrainingCard
        items={board.draining}
        error={board.drainingError}
        isPending={isPending}
        onComplete={(executionId) => void board.completeExecution(executionId)}
        onIncomplete={(executionId) =>
          setDialog({ mode: 'execution', executionId })
        }
      />

      {board.selectedWorkplaceId != null && (
        <>
          {board.boardError != null && stationBoard == null && (
            <div
              className={inactiveQueue ? 'nurse-card' : 'nurse-card nurse-card--error'}
              role={inactiveQueue ? 'status' : 'alert'}
            >
              <p className={inactiveQueue ? undefined : 'nurse-error__text'}>
                {inactiveQueue ? t('nurse.queue_inactive_today') : t('errors.nurse.board_unavailable')}
              </p>
              {!inactiveQueue && (
                <button
                  type="button"
                  className="nurse-btn nurse-btn--primary"
                  onClick={() => void board.refresh()}
                >
                  {t('nurse.notice_retry_action')}
                </button>
              )}
            </div>
          )}
          {board.boardError != null && stationBoard != null && (
            // Owner review: the read error is visible EVEN while the last
            // rendered board stays on screen (§9 stale-state contract) —
            // a transient failure must not be silent, and the data it
            // shows is honestly labeled as possibly outdated.
            <div className="nurse-notice nurse-notice--error" role="alert">
              <span>{board.boardError.message}</span>
              <button
                type="button"
                className="nurse-btn nurse-btn--small"
                onClick={() => void board.refresh()}
              >
                {t('nurse.notice_retry_action')}
              </button>
            </div>
          )}
          {stationBoard != null && (
            <NurseStationBoard
              stationLabel={stationLabel}
              cabinet={cabinet}
              current={current}
              others={otherActive}
              nextWaiting={nextWaiting}
              waitingCount={waitingCount}
              pendingKeys={board.pending}
              isPending={isPending}
              onCallNext={() => void board.callNext()}
              onStart={(entryId) => void board.start(entryId)}
              onNoShow={(entryId) => void board.noShow(entryId)}
              onEntryIncomplete={(entryId, started) =>
                setDialog({ mode: 'entry', entryId, started })
              }
              onStartExecution={(visitServiceId, queueEntryId) =>
                void board.startExecution(visitServiceId, queueEntryId)
              }
              onCompleteExecution={(executionId) =>
                void board.completeExecution(executionId)
              }
              onIncompleteExecution={(executionId) =>
                setDialog({ mode: 'execution', executionId })
              }
            />
          )}
          {lateWork.length > 0 && (
            <section className="nurse-card nurse-card--others" aria-labelledby="nurse-late-work-title">
              <h2 className="nurse-card__caption" id="nurse-late-work-title">
                {t('nurse.late_work_title')}
              </h2>
              <p className="nurse-hint">{t('nurse.late_work_hint')}</p>
              <ul className="nurse-others__list">
                {lateWork.map(({ entry, pending }) => (
                  <li key={entry.id}>
                    <div className="nurse-others__row">
                      <span className="nurse-next__number">
                        {t('nurse.queue_number', { number: String(entry.number) })}
                      </span>
                      <span className="nurse-next__name">
                        {entry.patient_name || t('nurse.patient_unnamed')}
                      </span>
                    </div>
                    <ul>
                      {pending.map((service) => (
                        <li key={service.visit_service_id}>{service.name}</li>
                      ))}
                    </ul>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {board.boardLoading && stationBoard == null && (
            <p className="nurse-hint" aria-live="polite">
              {t('nurse.loading')}
            </p>
          )}
        </>
      )}

      <NurseReasonForm
        open={dialog != null}
        mode={dialog?.mode ?? 'execution'}
        busy={dialogBusy ?? false}
        onClose={dialogBusy ? undefined : handleDialogCancel}
        onCancel={handleDialogCancel}
        onSubmit={handleDialogSubmit}
      />
    </div>
  );
}
