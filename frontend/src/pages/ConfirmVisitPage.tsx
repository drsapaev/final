import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { CalendarCheck, CheckCircle2, RefreshCw, Ticket, XCircle } from 'lucide-react';

import { useTranslation } from '../i18n/useTranslation';
import {
    confirmVisitByPwa,
    getVisitInfoByToken,
    readConfirmationResult,
    type ReceiptSelector,
    type VisitInfoByTokenDto,
    type VisitQueueNumberDto,
} from '../api/visitConfirmation';
import { Button } from '../components/ui/macos';
import './ConfirmVisitPage.css';

/**
 * Публичная страница подтверждения визита по SMS-приглашению (PWA).
 *
 * Ссылка из напоминания (backend notifications_pkg/_formatting.py) ведёт на
 * /confirm-visit#token=…; страница читает карточку визита
 * (POST /visits/info с токеном в теле) и подтверждает визит
 * (POST /patient/visits/confirm).
 *
 * PR 3390 review round (P1): маршрут отсутствовал — wildcard уводил ссылку
 * пациента на /not-found, при этом напоминание отмечалось доставленным.
 */

type DisplayTicket = Pick<VisitQueueNumberDto, 'number'> & Partial<VisitQueueNumberDto>;

type Phase = 'checking' | 'ready' | 'load-error' | 'invalid' | 'uncertain' | 'done';

const isAxiosLikeError = (
    err: unknown,
): err is { response?: { status?: number; data?: { detail?: string } } } =>
    typeof err === 'object' && err !== null && 'response' in err;

const errorDetail = (err: unknown): string => {
    const detail = isAxiosLikeError(err) ? err.response?.data?.detail : undefined;
    return typeof detail === 'string' ? detail : '';
};

/** Локальный формат даты ISO (YYYY-MM-DD) → DD.MM.YYYY без сдвига таймзоны. */
const formatVisitDate = (iso: string): string => {
    const parts = iso.split('-');
    return parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : iso;
};

// Only a random, non-authorizing locator survives in this one history entry.
// Never persist a token, visit identifier, name, result or ticket in the browser.
const saveLocator = (locator: string) => {
    try {
        window.history.replaceState({ ...window.history.state, cvReceipt: locator }, '');
    } catch {
        // A browser blocking history writes can still confirm and reopen the link.
    }
};

const newLocator = () => Array.from(
    crypto.getRandomValues(new Uint8Array(16)),
    (value) => value.toString(16).padStart(2, '0'),
).join('');

const ConfirmVisitPage = () => {
    const { t } = useTranslation();
    const location = useLocation();
    const token = (
        new URLSearchParams(location.hash.slice(1)).get('token') ??
        new URLSearchParams(location.search).get('token') ?? ''
    ).trim();

    const cleanLocator = !token && !new URLSearchParams(location.hash.slice(1)).has('token')
        && !new URLSearchParams(location.search).has('token')
        && /^[0-9a-f]{32}$/.test(window.history.state?.cvReceipt)
        ? String(window.history.state.cvReceipt) : '';
    const pageKey = token ? `invitation:${location.key}:${token}` : `receipt:${cleanLocator}`;

    useLayoutEffect(() => {
        // Remove both new fragment and legacy query tokens before the first
        // API call. A fragment is also absent from the initial HTTP request.
        const url = new URL(window.location.href);
        const fragment = new URLSearchParams(url.hash.slice(1));
        if (!url.searchParams.has('token') && !fragment.has('token')) return;
        url.searchParams.delete('token');
        fragment.delete('token');
        url.hash = fragment.toString();
        window.history.replaceState(
            { ...window.history.state, cvReceipt: undefined },
            '',
            `${url.pathname}${url.search}${url.hash}`,
        );
    }, [location]);

    const [phase, setPhase] = useState<Phase>('checking');
    const [info, setInfo] = useState<VisitInfoByTokenDto | null>(null);
    const [confirming, setConfirming] = useState(false);
    const [actionError, setActionError] = useState('');
    const [canCheckResult, setCanCheckResult] = useState(false);
    const [loadError, setLoadError] = useState('');
    const [queueNumbers, setQueueNumbers] = useState<DisplayTicket[]>([]);
    const [doneMessage, setDoneMessage] = useState('');
    const [stateKey, setStateKey] = useState(pageKey);
    const locatorRef = useRef('');
    const loadSequenceRef = useRef(0);
    const uncertainAttemptTokenRef = useRef<string | null>(null);

    useLayoutEffect(() => {
        locatorRef.current = cleanLocator;
        const sequence = loadSequenceRef;
        return () => { ++sequence.current; };
    }, [pageKey, cleanLocator]);

    const recover = useCallback(async (
        selector: ReceiptSelector, sequence: number, unavailable: 'invalid' | 'uncertain',
    ) => {
        try {
            const result = await readConfirmationResult(selector);
            if (sequence !== loadSequenceRef.current) return;
            locatorRef.current = result.receipt_id;
            saveLocator(result.receipt_id);
            setQueueNumbers(result.queue_numbers.map((number) => ({ number })));
            setDoneMessage('');
            setPhase('done');
        } catch {
            if (sequence === loadSequenceRef.current) setPhase(unavailable);
        }
    }, []);

    /** Загрузка карточки; только 400/404 делают ссылку недействительной. */
    const loadInfo = useCallback(async (requestedToken: string) => {
        const sequence = ++loadSequenceRef.current;
        uncertainAttemptTokenRef.current = null;
        setStateKey(pageKey);
        setPhase('checking');
        setInfo(null);
        setActionError('');
        setCanCheckResult(false);
        setLoadError('');
        setDoneMessage('');
        setQueueNumbers([]);
        setConfirming(false);
        try {
            const data = await getVisitInfoByToken(requestedToken);
            if (loadSequenceRef.current !== sequence) return;
            setInfo(data);
            setPhase('ready');
        } catch (err) {
            if (loadSequenceRef.current !== sequence) return;
            const status = isAxiosLikeError(err) ? err.response?.status : undefined;
            if (status === 400 || status === 404) {
                await recover({ token: requestedToken }, sequence, 'invalid');
            } else {
                setLoadError(errorDetail(err));
                setPhase('load-error');
            }
        }
    }, [pageKey, recover]);

    useEffect(() => {
        uncertainAttemptTokenRef.current = null;
        if (token) {
            void loadInfo(token);
            return;
        }
        const sequence = ++loadSequenceRef.current;
        setStateKey(pageKey);
        setInfo(null);
        setActionError('');
        setCanCheckResult(false);
        setLoadError('');
        setConfirming(false);
        setPhase(cleanLocator ? 'checking' : 'invalid');
        if (cleanLocator) void recover({ receipt_id: cleanLocator }, sequence, 'uncertain');
    }, [token, cleanLocator, pageKey, loadInfo, recover]);

    const checkResult = () => {
        if (!locatorRef.current || confirming) return;
        setPhase('checking');
        setInfo(null);
        void recover({ receipt_id: locatorRef.current }, ++loadSequenceRef.current, 'uncertain');
    };

    const confirm = useCallback(async () => {
        if (!token || confirming) return;
        setConfirming(true);
        setActionError('');
        const sequence = ++loadSequenceRef.current;
        try {
            const locator = locatorRef.current || newLocator();
            locatorRef.current = locator;
            saveLocator(locator);
            const data = await confirmVisitByPwa(token, locator);
            if (sequence !== loadSequenceRef.current) return;
            uncertainAttemptTokenRef.current = null;
            setDoneMessage(data.message || t('final.cv_confirmed'));
            // ConfirmationResponse.queue_numbers is {[key: string]: unknown}[]
            // in the generated contract; the backend pins {queue_tag, number,
            // queue_id} (visit_confirmation_service) — bridge-cast at the boundary.
            setQueueNumbers(
                (data.queue_numbers ?? []) as unknown as VisitQueueNumberDto[],
            );
            setPhase('done');
        } catch (err) {
            if (sequence !== loadSequenceRef.current) return;
            const status = isAxiosLikeError(err) ? err.response?.status : undefined;
            if (status === 404 || status === 400) {
                // Only a matching server receipt can turn a rejected retry
                // into success. Do not display a raw clinical status.
                setInfo(null);
                await recover({ token }, sequence,
                    uncertainAttemptTokenRef.current === token ? 'uncertain' : 'invalid');
                return;
            }
            if (!status || status === 408 || status >= 500) {
                uncertainAttemptTokenRef.current = token;
                setCanCheckResult(true);
            }
            setActionError(
                uncertainAttemptTokenRef.current === token
                    ? t('final.cv_result_unknown')
                    : errorDetail(err) || t('final.cv_error'),
            );
        } finally {
            if (sequence === loadSequenceRef.current) setConfirming(false);
        }
    }, [token, confirming, t, recover]);

    const visiblePhase = stateKey === pageKey ? phase : 'checking';

    const totalLabel = info
        ? `${new Intl.NumberFormat('ru-RU').format(info.total_amount)} ${info.currency}`
        : '';

    return (
        <div className="cv-page">
            <section className="cv-card" aria-labelledby="cv-title">
                <header>
                    <h1 id="cv-title" className="cv-title">
                        {t('final.cv_title')}
                    </h1>
                    <p className="cv-subtitle">{t('final.cv_subtitle')}</p>
                </header>

                {visiblePhase === 'checking' && (
                    <div className="cv-status" role="status" aria-live="polite">
                        <RefreshCw
                            className="cv-status-icon cv-status-icon-muted"
                            aria-hidden="true"
                        />
                        <p className="cv-status-text">{t('final.cv_loading')}</p>
                    </div>
                )}

                {visiblePhase === 'load-error' && (
                    <div className="cv-status" role="alert">
                        <XCircle
                            className="cv-status-icon cv-status-icon-error"
                            aria-hidden="true"
                        />
                        <p className="cv-status-text">{loadError || t('final.cv_error')}</p>
                        <Button onClick={() => void loadInfo(token)}>
                            {t('final.cv_btn_retry')}
                        </Button>
                    </div>
                )}

                {visiblePhase === 'invalid' && (
                    <div className="cv-status" role="alert">
                        <XCircle
                            className="cv-status-icon cv-status-icon-error"
                            aria-hidden="true"
                        />
                        <p className="cv-status-text">
                            {token ? t('final.cv_unavailable') : t('final.cv_invalid_link')}
                        </p>
                        <p className="cv-status-hint">{t('final.cv_invalid_hint')}</p>
                    </div>
                )}

                {visiblePhase === 'uncertain' && (
                    <div className="cv-status" role="alert">
                        <p className="cv-status-text">{t('final.cv_result_unknown')}</p>
                        <p className="cv-status-hint">{t('final.cv_result_unknown_hint')}</p>
                        <Button onClick={checkResult} disabled={confirming}>{t('final.cv_check_result')}</Button>
                    </div>
                )}

                {visiblePhase === 'ready' && info && (
                    <>
                        <div className="cv-fields">
                            <div className="cv-field">
                                <span className="cv-label">{t('final.cv_patient')}</span>
                                <span className="cv-value">{info.patient_name}</span>
                            </div>
                            <div className="cv-field">
                                <span className="cv-label">{t('final.cv_doctor')}</span>
                                <span className="cv-value">{info.doctor_name}</span>
                            </div>
                            <div className="cv-field">
                                <span className="cv-label">{t('final.cv_datetime')}</span>
                                <span className="cv-value">
                                    <CalendarCheck
                                        className="cv-inline-icon"
                                        aria-hidden="true"
                                    />
                                    {formatVisitDate(info.visit_date)}
                                    {info.visit_time ? `, ${info.visit_time}` : ''}
                                </span>
                            </div>
                            {info.services.length > 0 && (
                                <div className="cv-field">
                                    <span className="cv-label">{t('final.cv_services')}</span>
                                    <ul className="cv-services">
                                        {info.services.map((service) => (
                                            <li
                                                key={`${service.code ?? service.name}-${service.name}`}
                                                className="cv-service-row"
                                            >
                                                <span>{service.name}</span>
                                                <span className="cv-service-qty">
                                                    ×{service.quantity}
                                                </span>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                            <div className="cv-total-row">
                                <span className="cv-label">{t('final.cv_total')}</span>
                                <span className="cv-total-value">{totalLabel}</span>
                            </div>
                        </div>

                        {actionError && (
                            <div className="cv-error" role="alert">
                                {actionError}
                            </div>
                        )}

                        <div className="cv-actions">
                            {actionError && canCheckResult && (
                                <Button onClick={checkResult} disabled={confirming}>
                                    {t('final.cv_check_result')}
                                </Button>
                            )}
                            <Button onClick={confirm} disabled={confirming}>
                                {confirming ? t('final.cv_confirming') : t('final.cv_confirm')}
                            </Button>
                        </div>
                    </>
                )}

                {visiblePhase === 'done' && (
                    <div className="cv-status" role="status">
                        <CheckCircle2
                            className="cv-status-icon cv-status-icon-ok"
                            aria-hidden="true"
                        />
                        <p className="cv-status-text">{doneMessage || t('final.cv_confirmed')}</p>
                        {queueNumbers.length > 0 && (
                            <>
                                <p className="cv-status-hint">{t('final.cv_queue_numbers')}</p>
                                <div className="cv-queue-list">
                                    {queueNumbers.map((entry, index) => (
                                        <div
                                            key={`${entry.queue_id ?? index}-${entry.number}`}
                                            className="cv-queue-item"
                                        >
                                            <span className="cv-queue-tag">
                                                <Ticket aria-hidden="true" />
                                                {entry.queue_tag ?? ''}
                                            </span>
                                            <span className="cv-queue-number">
                                                №{entry.number}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </>
                        )}
                    </div>
                )}
            </section>
        </div>
    );
};

export default ConfirmVisitPage;
