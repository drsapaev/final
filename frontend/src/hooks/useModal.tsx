/**
 * Хук-система управления модальными окнами для медицинских интерфейсов.
 *
 * v2.9 follow-up track 2 (Plan-SSOT §4.1.20): мёртвые экспорты этого файла
 * удалены (0 импортёров, machine-verified). Канонический declarative-модал —
 * src/components/ui/macos/Modal.tsx.
 */

import { useState, useCallback, useRef, useEffect } from 'react';

// Хук для управления модальными окнами
export const useModal = (initialOpen = false, closeDeadline: 'latest' | 'first' = 'first') => {
  const [isOpen, setIsOpen] = useState(initialOpen);
  const [isAnimating, setIsAnimating] = useState(false);
  const [selectedItem, setSelectedItem] = useState(null);
  const [loading, setLoading] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);
  useEffect(() => cancelCloseTimer, [cancelCloseTimer]);

  const openModal = useCallback((item = null) => {
    cancelCloseTimer();
    setSelectedItem(item);
    setIsOpen(true);
    setIsAnimating(true);
  }, [cancelCloseTimer]);

  const closeModal = useCallback(() => {
    setIsAnimating(false);
    setLoading(false);
    // Preserve main's first close deadline by default. Reopening cancels
    // the pending timer for this instance; callers may explicitly opt into
    // restarting a close animation instead.
    if (closeDeadline === 'first' && closeTimer.current !== null) return;
    cancelCloseTimer();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = null;
      setIsOpen(false);
      setSelectedItem(null);
    }, 300);
  }, [cancelCloseTimer, closeDeadline]);

  const toggleModal = useCallback((item = null) => {
    if (isOpen) {
      closeModal();
    } else {
      openModal(item);
    }
  }, [isOpen, openModal, closeModal]);

  const setModalLoading = useCallback((isLoading: boolean) => {
    setLoading(isLoading);
  }, []);

  return {
    isOpen,
    isAnimating,
    selectedItem,
    loading,
    openModal,
    closeModal,
    toggleModal,
    setModalLoading
  };
};

export default useModal;
