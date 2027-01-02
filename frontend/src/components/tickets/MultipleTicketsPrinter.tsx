
import { useState, useEffect, useLayoutEffect, useRef, useCallback } from 'react';
import { Printer, CheckCircle, Clock, X } from 'lucide-react';
import './MultipleTicketsPrinter.css';
import {
  printPanelTicketInBrowserAsync,
  openPanelTicketBatchWindow,
  printPanelTicketsBatchInExistingWindow
} from '../../services/panelPrint';
import logger from '../../utils/logger';
import { useTranslation } from '../../i18n/useTranslation';

type TFunc = (key: string, options?: Record<string, unknown>) => string;

// QUEUEPRINT-FE-002 (audit group97): printed-state identity is PER-TICKET —
// the shared DailyQueue id (queue_id) collides for same-queue tickets
// ({queue_id:17,queue_number:4} vs {queue_id:17,queue_number:5}): a Set over
// queue_id produced mutually inconsistent allPrinted/hasUnprinted and could
// silently treat a new same-queue ticket as printed. Legacy payloads without
// a queue number retain their queue-level fallback.
const ticketIdentity = (ticket: Ticket): string => {
  const num = ticket.queue_number;
  const queueNumber = num === undefined || num === null || num === '' ? null : String(num);
  return JSON.stringify([String(ticket.queue_id), queueNumber]);
};

// visit_date is a clinic calendar label. A UTC-midnight Date would move
// the card to the previous day on devices west of Greenwich.
const formatTicketCalendarDate = (value?: string): string | null => {
  const match = typeof value === 'string' ? value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  return match ? `${match[3]}.${match[2]}.${match[1]}` : null;
};

interface Ticket {
  queue_id: string | number;
  queue_name?: string;
  queue_number?: string | number;
  patient_name?: string;
  doctor_name?: string;
  visit_date?: string;
  visit_time?: string;
  [key: string]: unknown;
}

// The UI's printed-state identity remains unchanged. For an in-flight
// operation, preserve explicit source identities when the DTO has them.
const operationTicketIdentity = (ticket: Ticket): string => JSON.stringify([
  ticketIdentity(ticket), ticket.queue_entry_id ?? null, ticket.visit_id ?? null,
]);

interface TicketPrintOperation {
  controller: AbortController;
  tickets: Ticket[];
  identities: Set<string>;
}

const MultipleTicketsPrinter = ({ tickets, onClose, onAllPrinted }: {
  tickets: Ticket[];
  onClose: () => void;
  onAllPrinted?: () => void;
}) => {
  const { t: rawT } = useTranslation(); const t = rawT as TFunc;
  const [printedTickets, setPrintedTickets] = useState<Set<string>>(new Set());
  const [currentPrinting, setCurrentPrinting] = useState<string | null>(null);
  const [batchPrinting, setBatchPrinting] = useState(false);
  const [countdown, setCountdown] = useState(0);
  // CSH-FE-045 (follow-up audit 2026-11-02): окно пакетной печати открывается
  // синхронно в прямом жесте клика «Печать всех» (ДО сетевых запросов и
  // отсчёта) — иначе 5с+800мс после клика выводят window.open за пределы
  // окна доверенной активации и блокируются браузером. Окно наполняется
  // единым документом (по .ticket-page на талон) — попап на каждый талон
  // больше не открывается вовсе.
  const batchWindowRef = useRef<Window | null>(null);
  const printInProgress = useRef(false);
  const activePrint = useRef<TicketPrintOperation | null>(null);
  const latestTickets = useRef(tickets);
  const cancelActivePrint = useCallback((resetControls: boolean) => {
    const operation = activePrint.current;
    activePrint.current = null;
    operation?.controller.abort();
    const placeholder = batchWindowRef.current;
    batchWindowRef.current = null;
    try { if (placeholder && !placeholder.closed) placeholder.close(); } catch { /* best effort */ }
    printInProgress.current = false;
    if (resetControls) {
      setCountdown(0);
      setCurrentPrinting(null);
      setBatchPrinting(false);
    }
  }, []);

  useLayoutEffect(() => () => cancelActivePrint(false), [cancelActivePrint]);
  useLayoutEffect(() => {
    latestTickets.current = tickets;
    const operation = activePrint.current;
    if (!operation) return;
    const currentIdentities = new Set(tickets.map(operationTicketIdentity));
    // Adding tickets is allowed; removing/replacing an active source is
    // not authority to finish or mark the previous operation.
    if ([...operation.identities].some((id) => !currentIdentities.has(id))) {
      cancelActivePrint(true);
    }
  }, [tickets, cancelActivePrint]);

  const beginOperation = (rows: Ticket[]): TicketPrintOperation => {
    const operation = {
      controller: new AbortController(),
      tickets: [...rows],
      identities: new Set(rows.map(operationTicketIdentity)),
    };
    activePrint.current = operation;
    printInProgress.current = true;
    return operation;
  };
  const [batchError, setBatchError] = useState<string | null>(null);
  const pendingTickets = tickets.filter((ticket) => !printedTickets.has(ticketIdentity(ticket)));

  // Функция печати одного талона (кнопка на карточке — прямой жест).
  // Mark only after the native print call returns without throwing.
  // The browser cannot confirm physical paper delivery; a closed popup
  // before invocation leaves a ticket eligible for explicit retry.
  const printSingleTicket = async (ticket: Ticket) => {
    if (printInProgress.current) return false;
    const operation = beginOperation([ticket]);
    const identity = ticketIdentity(ticket);
    setCurrentPrinting(identity);

    try {
      // panelPrint normalizes the original row once, retaining its source timestamps.
      const result = await printPanelTicketInBrowserAsync(ticket, {}, { waitForInvocation: true, signal: operation.controller.signal });
      if (activePrint.current !== operation) return false;
      if (!result?.opened) {
        logger.warn('Browser popup blocked for ticket print', ticket);
      } else if (!result?.success) {
        logger.warn('Browser ticket preview failed', ticket);
      }
      const delivered = Boolean(result?.opened && result?.success);
      if (delivered) {
        setPrintedTickets((prev) => new Set(prev).add(identity));
      }
      return delivered;
    } catch (error) {
      logger.error('Browser ticket print failed', error);
      return false;
    } finally {
      if (activePrint.current === operation) {
        activePrint.current = null;
        printInProgress.current = false;
        setCurrentPrinting(null);
      }
    }
  };

  // Печать всех талонов одним документом в УЖЕ открытом окне (см.
  // startCountdown: окно открыто в жесте клика). Порядок печати задаётся
  // порядком .ticket-page; искусственная пауза 800мс на талон удалена.
  const printAllTickets = async () => {
    const batchWindow = batchWindowRef.current;
    const operation = activePrint.current;
    if (!batchWindow || !operation) return;
    batchWindowRef.current = null;

    try {
      let preparedTickets = printedTickets;
      if (operation.tickets.length === 0) {
        batchWindow.close();
      } else {
        const result = await printPanelTicketsBatchInExistingWindow(
          batchWindow,
          operation.tickets,
          {},
          { waitForInvocation: true, signal: operation.controller.signal },
        );

        if (activePrint.current !== operation) return;
        if (!result.opened || !result.success) {
          throw new Error('Browser batch ticket print failed', { cause: result.error });
        }
        preparedTickets = new Set([...printedTickets, ...operation.tickets.map(ticketIdentity)]);
        setPrintedTickets(preparedTickets);
      }

      if (activePrint.current === operation && latestTickets.current.every((ticket) => preparedTickets.has(ticketIdentity(ticket)))) {
        onAllPrinted?.();
      }
    } catch (error) {
      if (activePrint.current !== operation) return;
      logger.warn('Batch ticket print failed', error);
      setBatchError('Не удалось подготовить печать: повторите «Печать всех» или напечатайте талоны по одному.');
    } finally {
      if (activePrint.current === operation) {
        activePrint.current = null;
        printInProgress.current = false;
        setBatchPrinting(false);
      }
    }
  };

  // Обратный отсчет для кнопки "Печать всех". Окно уже открыто в жесте —
  // отсчёт только задерживает заполнение/печать, не открытие попапа.
  useEffect(() => {
    if (countdown > 0) {
      const timer = setTimeout(() => setCountdown(countdown - 1), 1000);
      return () => clearTimeout(timer);
    }
    // Отсчёт дошёл до нуля — окно уже открыто: наполняем и печатаем.
    if (countdown === 0 && batchWindowRef.current) {
      void printAllTickets();
    }
  }, [countdown]);

  const startCountdown = () => {
    if (printInProgress.current) return;
    // ШАГ 1 (синхронно, в жесте): открыть окно-плейсхолдер. Если браузер
    // заблокировал — честное сообщение, отсчёт не начинается.
    setBatchError(null);
    const batchWindow = openPanelTicketBatchWindow();
    if (!batchWindow) {
      logger.warn('Browser popup blocked for batch ticket print (user gesture)');
      setBatchError('Браузер заблокировал окно печати. Разрешите всплывающие окна для приложения и повторите.');
      return;
    }
    beginOperation(pendingTickets);
    batchWindowRef.current = batchWindow;
    setBatchPrinting(true);
    // ШАГ 2: отсчёт до заполнения/печати (окно уже открыто).
    setCountdown(5);
  };

  const allPrinted = tickets.length > 0 && pendingTickets.length === 0;
  return (
    <div className="multiple-tickets-printer">
      <div className="printer-header">
        <h3>Печать талонов ({tickets.length})</h3>
        <button className="close-btn" onClick={() => { cancelActivePrint(true); onClose(); }} aria-label="Close tickets printer">
          <X size={20} />
        </button>
      </div>

      <div className="tickets-grid">
        {tickets.map((ticket, index) => {
          const identity = ticketIdentity(ticket);
          const isPrinted = printedTickets.has(identity);
          const isPrinting = currentPrinting === identity;

          return (
            <div
              key={`${ticket.queue_id}-${index}`}
              className={`ticket-card ${isPrinted ? 'printed' : ''} ${isPrinting ? 'printing' : ''}`}>
              
              <div className="ticket-header">
                <span className="queue-name">{ticket.queue_name}</span>
                <span className="queue-number">№{ticket.queue_number}</span>
              </div>
              
              <div className="ticket-details">
                <div className="patient-name">{ticket.patient_name || t('misc.mtp_patsient')}</div>
                {ticket.doctor_name !== t('misc.mtp_bez_vracha') &&
                <div className="doctor-name">{ticket.doctor_name}</div>
                }
                <div className="visit-info">
                  {[formatTicketCalendarDate(ticket.visit_date), ticket.visit_time].filter(Boolean).join(' • ')}
                </div>
              </div>

              <div className="ticket-actions">
                {isPrinted ?
                <div className="printed-status">
                    <CheckCircle size={16} />
                    <span>{t('misc.mtp_napechatan')}</span>
                  </div> :
                isPrinting ?
                <div className="printing-status">
                    <Clock size={16} className="spinning" />
                    <span>{t('misc.mtp_pechat')}</span>
                  </div> :

                <button
                  className="print-single-btn"
                  disabled={batchPrinting || currentPrinting !== null}
                  onClick={() => printSingleTicket(ticket)}>
                  
                    <Printer size={16} />
                    <span>{t('misc.mtp_pechat_2')}</span>
                  </button>
                }
              </div>
            </div>);

        })}
      </div>

      <div className="printer-footer">
        {allPrinted ?
        <div className="all-printed">
            <CheckCircle size={20} />
            <span>{t('misc.mtp_vse_talony_napechatany')}</span>
          </div> :

        <div className="print-all-section">
            {/* CSH-FE-045: честное сообщение о блокировке/провале пакетной
                печати — кнопка «Печать всех» остаётся как путь восстановления. */}
            {batchError && (
              <div className="batch-print-error" data-testid="mtp-batch-error" role="alert">
                {batchError}
              </div>
            )}
            {countdown > 0 ?
          <button className="print-all-btn countdown" disabled>
                <Clock size={16} />
                Печать через {countdown}с
              </button> :
          pendingTickets.length > 0 ?
          <button
            className="print-all-btn"
            disabled={batchPrinting || currentPrinting !== null}
            onClick={startCountdown}>
            
                <Printer size={16} />
                Печать всех ({pendingTickets.length})
              </button> :
          null}
          </div>
        }
      </div>
    </div>);

};


// audit/strict: removed self-referencing propTypes spread

export default MultipleTicketsPrinter;
