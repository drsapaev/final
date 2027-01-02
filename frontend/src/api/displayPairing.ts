import { api } from './client';

const endpoint = '/display/devices/token/pair';

export type Monitor = {
  id: number;
  device_name: string;
  status: string;
  cabinets: string[] | null;
};

type Challenge = { verification_code: string; expires_in: number };
type Receipt = { status: 'pending' | 'connected'; board_name: string | null };

export async function requestCode(signal: AbortSignal) {
  const { data } = await api.post<Challenge>(endpoint, {}, { withCredentials: true, signal });
  if (!/^\d{6}$/.test(data.verification_code) || !(data.expires_in > 0)) {
    throw new Error('Invalid pairing response');
  }
  return data;
}

export async function checkApproval(signal: AbortSignal) {
  const { data } = await api.post<Receipt>(endpoint + '/poll', {}, { withCredentials: true, signal, timeout: 10000 });
  return data.status === 'connected' ? data.board_name : null;
}

export const monitorPath = (board: number | string) => '/admin/display/boards/' + board + '/devices';

export async function activeMonitors(board: number | string) {
  const { data } = await api.get<Monitor[]>(monitorPath(board));
  // An unreadable list must never count as an empty set of existing devices.
  if (!Array.isArray(data) || data.some((device) =>
    !Number.isSafeInteger(device?.id) || device.id <= 0 ||
    typeof device.device_name !== 'string' || !device.device_name.trim() ||
    (device.status !== 'active' && device.status !== 'revoked') ||
    (device.cabinets != null && (!Array.isArray(device.cabinets) ||
      !device.cabinets.every((room: unknown) => typeof room === 'string'))))) {
    throw new Error('Invalid display device list');
  }
  return data.filter((device) => device.status === 'active');
}

export async function approveMonitor(board: number | string, name: string, code: string, cabinets: string[] | null) {
  const { data } = await api.post<{ status: 'approved' }>(monitorPath(board) + '/pair', {
    verification_code: code, device_name: name, cabinets,
  });
  if (data.status !== 'approved') throw new Error('Missing pairing approval');
}

export async function saveCabinets(board: number | string, id: number, cabinets: string[] | null) {
  await api.put(monitorPath(board) + '/' + id + '/cabinets', { cabinets });
}
