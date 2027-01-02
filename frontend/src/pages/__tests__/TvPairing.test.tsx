import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../api/client';
import TvPairing from '../../components/display/TvPairing';
import { getEffectiveRouteByPath } from '../../routing/routeSelectors';

vi.mock('../../api/client', () => ({ api: { post: vi.fn() } }));

describe('TV pairing', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.resetAllMocks(); });
  afterEach(() => { vi.useRealTimers(); });

  it('keeps leading zeroes and polls only with the browser cookie', async () => {
    expect(getEffectiveRouteByPath('/tv')).toMatchObject({ auth: 'public', component: 'DisplayBoardUnified' });
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: { verification_code: '012345', expires_in: 300 } })
      .mockResolvedValueOnce({ data: { status: 'pending' } })
      .mockResolvedValueOnce({ data: { status: 'connected', board_name: 'synthetic_board' } });
    const paired = vi.fn();
    const view = render(<TvPairing onPaired={paired} />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText('012 345')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(paired).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenLastCalledWith('/display/devices/token/pair/poll', {},
      expect.objectContaining({ withCredentials: true }));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(paired).toHaveBeenCalledWith('synthetic_board');
    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(30000));
    expect(api.post).toHaveBeenCalledTimes(3);
  });

  it('checks once at expiry for a last-second approval before replacing the code', async () => {
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: { verification_code: '012345', expires_in: 5 } })
      .mockResolvedValueOnce({ data: { status: 'pending' } })
      .mockResolvedValueOnce({ data: { status: 'connected', board_name: 'synthetic_board' } });
    const paired = vi.fn();
    render(<TvPairing onPaired={paired} />);
    await act(() => vi.advanceTimersByTimeAsync(5010));
    expect(paired).toHaveBeenCalledExactlyOnceWith('synthetic_board');
    expect(screen.queryByText('012 345')).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(api.post).toHaveBeenCalledTimes(3);
  });

  it.each(['connected', 'pending'])('finishes an in-flight %s poll before rotating at expiry', async (status) => {
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: { verification_code: '012345', expires_in: 4 } })
      .mockImplementationOnce(() => new Promise((resolve) => {
        setTimeout(() => resolve({ data: { status, board_name: 'synthetic_board' } }), 1500);
      }))
      .mockResolvedValueOnce({ data: { status: 'connected', board_name: 'synthetic_board' } });
    const paired = vi.fn();
    render(<TvPairing onPaired={paired} />);
    await act(() => vi.advanceTimersByTimeAsync(4100));
    expect(screen.queryByText('012 345')).not.toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(600));
    expect(paired).toHaveBeenCalledExactlyOnceWith('synthetic_board');
    expect(api.post).toHaveBeenCalledTimes(status === 'connected' ? 2 : 3);
  });

  it('rotates an unapproved code after a bounded final retry', async () => {
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: { verification_code: '012345', expires_in: 2 } })
      .mockResolvedValueOnce({ data: { status: 'pending' } })
      .mockResolvedValueOnce({ data: { status: 'pending' } })
      .mockResolvedValueOnce({ data: { verification_code: '987654', expires_in: 300 } });
    const paired = vi.fn();
    render(<TvPairing onPaired={paired} />);
    await act(() => vi.advanceTimersByTimeAsync(2050));
    expect(screen.queryByText('012 345')).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText('987 654')).toBeInTheDocument();
    expect(paired).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledTimes(4);
  });

  it('replaces expired codes without accepting an expired response', async () => {
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: { verification_code: '012345', expires_in: 2 } })
      .mockRejectedValueOnce({ response: { status: 410 } })
      .mockResolvedValueOnce({ data: { verification_code: '987654', expires_in: 300 } });
    const paired = vi.fn();
    render(<TvPairing onPaired={paired} />);
    await act(() => vi.advanceTimersByTimeAsync(10));
    await act(() => vi.advanceTimersByTimeAsync(2100));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText('987 654')).toBeInTheDocument();
    expect(paired).not.toHaveBeenCalled();
  });
});
