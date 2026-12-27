import { useEffect, useState } from 'react';
import { Monitor as Screen } from 'lucide-react';
import { api } from '../../api/client';
import { activeMonitors, approveMonitor, saveCabinets, type Monitor } from '../../api/displayPairing';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Card, Checkbox, Input, Select, type SelectChangeEvent } from '../ui/macos';

type Props = {
  board: number | string;
  devices: Monitor[];
  onDevices: (devices: Monitor[]) => void;
};

export default function DisplayMonitorEditor({ board, devices, onDevices }: Props) {
  const { t } = useTranslation();
  const [catalog, setCatalog] = useState<string[]>([]);
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [rooms, setRooms] = useState<string[] | null>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let stale = false;
    void api.get<string[]>('/admin/display/cabinets').then(({ data }) => {
      if (!stale && Array.isArray(data)) setCatalog(data);
    }).catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, []);

  useEffect(() => {
    if (!refresh) return;
    let stale = false;
    const timer = setTimeout(() => {
      void activeMonitors(board).then((data) => {
        if (!stale) onDevices(data);
      }).catch(() => { if (!stale) setFailed(true); });
    }, 5000);
    return () => { stale = true; clearTimeout(timer); };
  }, [board, onDevices, refresh]);

  function select(value: string) {
    const device = devices.find((row) => String(row.id) === value);
    setId(value);
    setRooms(device ? device.cabinets ?? null : []);
    setCode('');
    setName('');
    setNotice('');
  }

  const valid = (rooms === null || (rooms.length > 0 && rooms.every((room) => catalog.includes(room))))
    && (id !== '' || (name.trim() !== '' && code.length === 6));

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setNotice('');
    try {
      if (id) {
        await saveCabinets(board, Number(id), rooms);
        onDevices(devices.map((device) => String(device.id) === id ? { ...device, cabinets: rooms } : device));
        setNotice('tv_saved');
      } else {
        await approveMonitor(board, name.trim(), code, rooms);
        select('');
        setNotice('tv_approved');
        setRefresh((version) => version + 1);
      }
    } catch (reason) {
      const status = (reason as { response?: { status?: number } }).response?.status;
      setNotice(!id && status === 409 ? 'tv_invalid' : 'tv_error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-6 space-y-4">
      <h3 className="text-lg font-medium flex items-center"><Screen size={20} className="mr-2" />{t('admin2.tv_title')}</h3>
      <Select aria-label={t('admin2.tv_target')} value={id} disabled={busy}
        options={[{ value: '', label: t('admin2.tv_new') }, ...devices.map((device) => ({
          value: String(device.id), label: device.device_name + ' · #' + device.id,
        }))]}
        onChange={(event: SelectChangeEvent) => select(event.target.value)} />
      {!id && <>
        <p>{t('admin2.tv_open')} <strong>{window.location.origin}/tv</strong></p>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Input label={t('admin2.tv_code')} aria-label={t('admin2.tv_code')} autoComplete="off"
            inputMode="numeric" value={code} disabled={busy}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} />
          <Input label={t('admin2.tv_name')} aria-label={t('admin2.tv_name')} maxLength={120}
            value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
        </div>
      </>}
      <fieldset className="space-y-3">
        <legend className="font-medium">{t('admin2.tv_rooms')}</legend>
        <Checkbox label={t('admin2.tv_all')} aria-label={t('admin2.tv_all')} disabled={busy}
          checked={rooms === null} onChange={(all) => setRooms(all ? null : [])} />
        {rooms !== null && <div className="flex flex-wrap gap-4">
          {[...new Set([...catalog, ...rooms])].map((room) => (
            <Checkbox key={room} disabled={busy} aria-label={room} label={room}
              checked={rooms.includes(room)} onChange={(checked) =>
                setRooms(checked ? [...rooms, room] : rooms.filter((value) => value !== room))} />
          ))}
          {!catalog.length && !failed && <p>{t('admin2.tv_empty')}</p>}
        </div>}
      </fieldset>
      <Button disabled={busy || !valid} onClick={submit}>{t(id ? 'admin2.tv_save' : 'admin2.tv_pair')}</Button>
      {notice && <p role="status">{t('admin2.' + notice)}</p>}
      {failed && <p role="alert">{t('admin2.db_test_devices_error')}</p>}
    </Card>
  );
}
