
/**
 * Кнопка чата для хедера (macOS стиль)
 */

import { Component, lazy, Suspense, useState, useEffect, useRef, type ReactNode } from 'react';
import { MessageCircle } from 'lucide-react';
import { useChat } from '../../hooks/useChat';
import { useTranslation } from '../../i18n/useTranslation';
import Alert from '../ui/macos/Alert';
import Button from '../ui/macos/Button';

const ChatWindow = lazy(() => import('./ChatWindow'));
// The chat is an optional overlay. A rejected lazy import must never
// propagate to AppProviders and unmount a dirty clinical screen behind it.
class ChatWindowBoundary extends Component<
    { children: ReactNode; fallback: ReactNode },
    { failed: boolean }
> {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    render() {
        return this.state.failed ? this.props.fallback : this.props.children;
    }
}

/**
 * Кнопка открытия чата с бейджем непрочитанных сообщений
 */
const ChatButton = () => {
  const { t: rawT } = useTranslation(); const t = rawT;
    const [isOpen, setIsOpen] = useState(false);
    const [hasOpened, setHasOpened] = useState(false);
    const { unreadCount, isConnected, loadMessages } = useChat();
    // PR-68 / P0-1: listen for 'openChat' CustomEvent from desktop notifications
    const pendingUserIdRef = useRef<number | null>(null);

    useEffect(() => {
        const handleOpenChat = (event: Event) => {
            const customEvent = event as CustomEvent<{ userId?: number }>;
            setHasOpened(true);
            setIsOpen(true);
            if (customEvent?.detail?.userId) {
                pendingUserIdRef.current = customEvent.detail.userId;
            }
        };
        window.addEventListener('openChat', handleOpenChat);
        return () => window.removeEventListener('openChat', handleOpenChat);
    }, [loadMessages]);

    // When chat opens with a pending userId, load that conversation
    useEffect(() => {
        if (isOpen && pendingUserIdRef.current && loadMessages) {
            loadMessages(pendingUserIdRef.current);
            pendingUserIdRef.current = null;
        }
    }, [isOpen, loadMessages]);

    return (
        <>
            <button
                onClick={() => {
                    setHasOpened(true);
                    setIsOpen(true);
                }}
                title={isConnected ? t('legacy.chatMessages') : t('legacy.chatMessagesOffline')}
                aria-label={isConnected ? t('legacy.chatOpen') : t('legacy.chatOpenOffline')}
                style={{
                    position: 'relative',
                    width: '36px',
                    height: '36px',
                    borderRadius: 'var(--mac-radius-sm)',
                    border: '1px solid var(--mac-border)',
                    background: 'transparent',
                    color: 'var(--mac-text-primary)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    cursor: 'pointer',
                    transition: 'all var(--mac-duration-fast)',
                    padding: 0
                }}
                onMouseEnter={(e: React.MouseEvent<HTMLElement>) => {
                    e.currentTarget.style.backgroundColor = 'var(--mac-bg-secondary)';
                }}
                onMouseLeave={(e: React.MouseEvent<HTMLElement>) => {
                    e.currentTarget.style.backgroundColor = 'transparent';
                }}
            >
                <MessageCircle size={18} />
                {unreadCount > 0 && (
                    <span style={{
                        position: 'absolute',
                        top: '-4px',
                        right: '-4px',
                        backgroundColor: 'var(--mac-error)',
                        color: 'white',
                        fontSize: 'var(--mac-font-size-xs)',
                        fontWeight: 'var(--mac-font-weight-bold)',
                        height: '18px',
                        minWidth: '18px',
                        padding: '0 4px',
                        borderRadius: '9px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        border: '2px solid var(--mac-bg-primary)',
                        boxShadow: '0 2px 4px rgba(0,0,0,0.2)'
                    }}>
                        {unreadCount > 99 ? '99+' : unreadCount}
                    </span>
                )}
            </button>

            {hasOpened && (
                <ChatWindowBoundary fallback={isOpen ? (
                    <Alert
                        type="warning"
                        title={t('legacy.chatWindowLoadError')}
                        description={t('legacy.chatWindowLoadRecovery')}
                        action={<Button type="button" variant="outline" onClick={() => setIsOpen(false)}>{t('legacy.chatWindowLoadDismiss')}</Button>}
                        style={{
                            position: 'fixed',
                            top: 'var(--mac-spacing-4, 16px)',
                            right: 'var(--mac-spacing-4, 16px)',
                            width: '360px',
                            maxWidth: 'calc(100vw - 32px)',
                            boxSizing: 'border-box',
                            background: 'var(--mac-bg-primary)',
                            border: '1px solid var(--mac-border)',
                            zIndex: 'var(--z-popover, 600)',
                        }}
                    />
                ) : null}>
                    <Suspense fallback={<span role="status" aria-live="polite">{t('common.loading')}</span>}>
                        <ChatWindow isOpen={isOpen} onClose={() => setIsOpen(false)} />
                    </Suspense>
                </ChatWindowBoundary>
            )}
        </>
    );
};

export default ChatButton;
