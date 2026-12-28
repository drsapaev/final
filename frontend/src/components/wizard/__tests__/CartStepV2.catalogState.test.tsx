import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import CartStepV2, { type CartStepV2Props } from '../CartStepV2';

const props = (): CartStepV2Props => ({
  cart: { items: [{ id: 'test', service_id: 1, name: 'SYNTHETIC-Selected', quantity: 1 }] },
  onAddToCart: vi.fn(),
  onRemoveFromCart: vi.fn(),
  onUpdateItem: vi.fn(),
  onReloadServices: vi.fn(),
  servicesData: [],
  doctorsData: [],
  activeCategory: 'all',
  searchQuery: '',
  getServiceName: item => item.name || '',
});

describe('Состояние каталога при регистрации', () => {
  it('отличает сбой и загрузку от пустого каталога, сохраняет корзину при повторной попытке', () => {
    const data = props();
    const { rerender } = render(<CartStepV2 {...data} servicesStatus="error" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Не удалось обновить список услуг');
    expect(screen.queryByText('Услуги не найдены')).not.toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-Selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Обновить список услуг' }));
    expect(data.onReloadServices).toHaveBeenCalledOnce();

    rerender(<CartStepV2 {...data} servicesStatus="loading" />);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(/Загрузка/);
    expect(screen.queryByText('Услуги не найдены')).not.toBeInTheDocument();

    rerender(<CartStepV2 {...data} servicesStatus="loaded" />);
    expect(screen.getByText('Услуги не найдены')).toBeInTheDocument();
    expect(screen.getByText('SYNTHETIC-Selected')).toBeInTheDocument();
  });

  it('не предлагает позиции из прежнего ответа до успешного обновления', () => {
    const data = props();
    data.servicesData = [{ id: 2, name: 'SYNTHETIC-Catalog', queue_tag: 'laboratory' }];
    const { rerender } = render(<CartStepV2 {...data} servicesStatus="error" />);
    expect(screen.queryByText('SYNTHETIC-Catalog')).not.toBeInTheDocument();
    rerender(<CartStepV2 {...data} servicesStatus="loaded" />);
    expect(screen.getByText('SYNTHETIC-Catalog')).toBeInTheDocument();
  });
});

it('название общей услуги работает как флажок, без двойного добавления', () => {
  const data = props();
  const service = { id: 2, name: 'SYNTHETIC-Procedure', queue_tag: 'procedures' };
  render(<CartStepV2 {...data} servicesData={[service]} />);
  fireEvent.click(screen.getByText(service.name));
  expect(data.onAddToCart).toHaveBeenCalledExactlyOnceWith(service, null);
});

it('показывает отдельные визиты для двух кабинетов без врача', () => {
  const data = props();
  data.cart.items?.push({ id: 'two', service_id: 2, name: 'SYNTHETIC-Physio', quantity: 1 });
  render(<CartStepV2 {...data} plannedVisitCount={2} />);
  expect(screen.getByText('Будет создано визитов: 2 · Услуг: 2')).toBeInTheDocument();
});
