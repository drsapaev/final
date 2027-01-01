import DOMPurify from 'dompurify';

export const sanitizePrintableHtml = (html: string) => DOMPurify.sanitize(String(html ?? ''), {
  WHOLE_DOCUMENT: true,
  ADD_TAGS: ['html', 'head', 'body', 'style'],
  ADD_ATTR: ['style', 'class', 'id', 'role', 'aria-label', 'colspan', 'rowspan']
});

// CSH-FE-044 (follow-up audit 2026-11-02): типизированный исход печати.
// Прежний контракт возвращал `true` ВСЕГДА — даже когда print() бросил
// исключение (jsdom/отключённый предпросмотр) или печать была отложена
// на onload/timeout. Кассирный путь (useCashierActions) пропускал
// серверный PDF-fallback на «открывшемся» диалоге, который не открывался.
// Теперь исход честный:
//   opened       — popup открыт и документ записан;
//   printInvoked — print() завершился без исключения (синхронно);
//   deferred     — печать отложена (onload/300ms): окно открыто, но
//                  печать ещё НЕ подтверждена — вызывающий не должен
//                  заявлять «диалог печати открыт» как свершившийся факт
//                  и обязан оставить пользователю путь восстановления.
export interface PrintableWindowResult {
  opened: boolean;
  printInvoked: boolean;
  deferred: boolean;
}

export const finalizePrintableWindow = (
  printWindow: Window,
  html: string,
  logger: { log: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
): PrintableWindowResult => {
  if (!printWindow) {
    return { opened: false, printInvoked: false, deferred: false };
  }

  printWindow.document.open();
  printWindow.document.write(sanitizePrintableHtml(html));
  printWindow.document.close();

  let finalized = false;
  let printInvoked = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

  const finalizePrint = () => {
    if (finalized) {
      return;
    }

    finalized = true;
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    // Release only our handler before entering the native dialog, whose
    // void return does not distinguish printing from cancellation.
    try {
      if (printWindow.onload === finalizePrint) printWindow.onload = null;
    } catch {
      // A closed popup may no longer allow access to its handler.
    }
    if (printWindow.closed) {
      return;
    }

    try {
      printWindow.focus();
      printWindow.print();
      printInvoked = true;
    } catch (error) {
      // CSH-FE-044: исключение печати больше не глотается молча —
      // вызывающий увидит printInvoked=false и сможет упасть в PDF.
      logger?.warn?.('Не удалось запустить печать в popup-окне', error);
    } finally {
      printWindow.close();
    }
  };

  if (printWindow.document.readyState === 'complete') {
    finalizePrint();
    // Синхронный путь: printInvoked уже известен точно.
    return { opened: true, printInvoked, deferred: false };
  }

  // Отложенный путь: print() сработает позже (onload/300ms) — исход
  // честно помечается как «окно открыто, печать не подтверждена».
  printWindow.onload = finalizePrint;
  fallbackTimer = setTimeout(finalizePrint, 300);
  return { opened: true, printInvoked: false, deferred: true };
};

interface OpenPrintableWindowOptions {
  html: string;
  features?: string;
  logger?: { log: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  onOpenFailure?: () => void;
}

export const openPrintableWindow = ({
  html,
  features = 'width=900,height=700',
  logger,
  onOpenFailure,
}: OpenPrintableWindowOptions): PrintableWindowResult => {
  const printWindow = window.open('', '_blank', features);

  if (!printWindow) {
    if (onOpenFailure) {
      onOpenFailure();
    }
    return { opened: false, printInvoked: false, deferred: false };
  }

  return finalizePrintableWindow(printWindow, html, logger || { log: () => {}, warn: () => {} });
};

export type PrintSettlement =
  | { status: 'invoked' }
  | { status: 'cancelled' }
  | { status: 'failed'; error: unknown };

export interface TrackedPrintOptions {
  signal?: AbortSignal;
  onSettled: (outcome: PrintSettlement) => void;
}

// Explicit tracked path only; all existing callers without options retain
// precisely the legacy synchronous return contract.
export function finalizeTrackedPrintableWindow(
  printWindow: Window,
  html: string,
  logger: Parameters<typeof finalizePrintableWindow>[2],
  options?: TrackedPrintOptions,
): PrintableWindowResult {
  if (!options) return finalizePrintableWindow(printWindow, html, logger);
  const { signal, onSettled } = options;
  let done = false;
  let attempted = false;
  let opened = false;
  let printInvoked = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (outcome: PrintSettlement) => {
    if (done) return;
    done = true;
    // A popup may have become cross-origin. Each cleanup operation is
    // independent and best effort; none may prevent terminal delivery.
    try { if (timer !== undefined) clearTimeout(timer); } catch { /* best effort */ }
    try {
      if (printWindow && printWindow.onload === onLoad) printWindow.onload = null;
    } catch { /* popup access may already be denied */ }
    try { signal?.removeEventListener('abort', onAbort); } catch { /* best effort */ }
    try {
      if (printWindow && !printWindow.closed) printWindow.close();
    } catch { /* best effort */ }
    if (outcome.status === 'failed') {
      try { logger.warn('Не удалось запустить печать в popup-окне', outcome.error); }
      catch { /* logging cannot replace the actual outcome */ }
    }
    onSettled(outcome);
  };
  const onAbort = () => {
    if (!attempted) finish({ status: 'cancelled' });
  };
  const run = () => {
    if (done || attempted) return;
    if (signal?.aborted || printWindow.closed) {
      finish({ status: 'cancelled' });
      return;
    }
    let outcome: PrintSettlement;
    try {
      printWindow.focus();
      if (done) return;
      if (signal?.aborted || printWindow.closed) {
        finish({ status: 'cancelled' });
        return;
      }
      attempted = true; // Native print cannot be cancelled from here.
      printWindow.print();
      printInvoked = true;
      outcome = { status: 'invoked' };
    } catch (error) {
      outcome = { status: 'failed', error };
    }
    finish(outcome);
  };
  const onLoad = () => run();
  const result = (): PrintableWindowResult => ({ opened, printInvoked, deferred: !done });

  if (signal?.aborted || !printWindow || printWindow.closed) {
    finish({ status: 'cancelled' });
    return result();
  }
  try {
    printWindow.document.open();
    printWindow.document.write(sanitizePrintableHtml(html));
    printWindow.document.close();
    opened = true;
  } catch (error) {
    finish({ status: 'failed', error });
    return result();
  }

  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted || printWindow.closed) {
    finish({ status: 'cancelled' });
  } else if (printWindow.document.readyState === 'complete') {
    run();
  } else {
    printWindow.onload = onLoad;
    timer = setTimeout(() => run(), 300);
  }
  return result();
}
