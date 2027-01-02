import { useRef, useEffect } from 'react';
import { measureElement as measureVirtualRow, useVirtualizer } from '@tanstack/react-virtual';
import QueueCard from './QueueCard';
import { labQueueKey, sameLabQueueRow } from './labQueueIdentity';
import { Button } from '../ui/macos';
import { useTranslation } from '../../i18n/useTranslation';
import { ArrowDown, RotateCw } from 'lucide-react';

interface VirtualizedQueueListAppointment {
  id?: string | number;
  [key: string]: unknown;
}

interface VirtualizedQueueListProps {
  appointments: VirtualizedQueueListAppointment[];
  selectedAppointment?: VirtualizedQueueListAppointment | null;
  onOpenAppointment: (appointment: VirtualizedQueueListAppointment) => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  loadingMore?: boolean;
  queueTotal?: number;
  worklist?: boolean;
}

/** STRAT#27: keep large daily queues responsive through virtualized rows. */
const CARD_ESTIMATE_HEIGHT = 76;
const OVERSCAN = 6;

export default function VirtualizedQueueList({
  appointments,
  selectedAppointment,
  onOpenAppointment,
  onLoadMore,
  hasMore = false,
  loadingMore = false,
  queueTotal = 0,
  worklist = false,
}: VirtualizedQueueListProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const loadMoreInFlightRef = useRef(false);

  const rowVirtualizer = useVirtualizer({
    count: appointments.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => CARD_ESTIMATE_HEIGHT,
    measureElement: (element, entry, instance) => measureVirtualRow(element, entry, instance) || CARD_ESTIMATE_HEIGHT,
    overscan: OVERSCAN,
  });

  useEffect(() => {
    if (!hasMore || loadingMore || !onLoadMore) return;
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;
    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollEl;
      if (scrollHeight - scrollTop - clientHeight < CARD_ESTIMATE_HEIGHT * 3) {
        if (loadMoreInFlightRef.current) return;
        loadMoreInFlightRef.current = true;
        onLoadMore();
      }
    };
    scrollEl.addEventListener('scroll', handleScroll, { passive: true });
    return () => scrollEl.removeEventListener('scroll', handleScroll);
  }, [hasMore, loadingMore, onLoadMore]);

  useEffect(() => {
    if (!loadingMore) loadMoreInFlightRef.current = false;
  }, [loadingMore]);

  const virtualItems = rowVirtualizer.getVirtualItems();
  const measureElement = rowVirtualizer.measureElement;

  return (
    <div
      ref={scrollRef}
      className={`lqw-virtualized-list ${worklist ? 'lqw-virtualized-list-worklist' : ''}`}
      role="region"
      aria-label={worklist ? t('labWorkspace.title') : t('queue.title')}
    >
      {worklist && (
        <div className="lqw-worklist-column-head" role="presentation">
          <span>{t('labWorkspace.columnPatientOrder')}</span>
          <span>{t('labWorkspace.columnStudies')}</span>
          <span>{t('labWorkspace.columnStatus')}</span>
          <span>{t('labWorkspace.columnDeadlineProgress')}</span>
          <span>{t('labWorkspace.columnPriority')}</span>
          <span aria-hidden="true" />
        </div>
      )}
      <div
        role="list"
        style={{
          height: `${rowVirtualizer.getTotalSize()}px`,
          width: '100%',
          position: 'relative',
        }}
      >
        {virtualItems.map((virtualItem) => {
          const appointment = appointments[virtualItem.index];
          if (!appointment) return null;
          return (
            <div
              key={labQueueKey(appointment) ?? virtualItem.key}
              data-index={virtualItem.index}
              ref={measureElement}
              role="listitem"
              className="lqw-virtual-row"
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualItem.start}px)`,
                paddingBottom: worklist
                  ? 'var(--lqw-worklist-row-padding, var(--mac-spacing-2, 8px))'
                  : 'var(--mac-spacing-2)',
              }}
            >
              <QueueCard
                appointment={appointment}
                isSelected={sameLabQueueRow(selectedAppointment, appointment)}
                onOpenAppointment={onOpenAppointment}
              />
            </div>
          );
        })}
      </div>
      {hasMore && onLoadMore && (
        <div className="lqw-load-more">
          <Button variant="outline" onClick={onLoadMore} disabled={loadingMore} aria-label={t('queue.load_more_aria')}>
            {loadingMore ? <RotateCw size={14} aria-hidden="true" /> : <ArrowDown size={14} aria-hidden="true" />}
            {loadingMore
              ? t('queue.loading')
              : `${t('queue.show_more')} (${Math.max(0, queueTotal - appointments.length)} ${t('queue.remaining')})`}
          </Button>
        </div>
      )}
    </div>
  );
}
