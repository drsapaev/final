import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Monitor as Screen } from 'lucide-react';
import { api } from '../../api/client';
import { activeMonitors, approveMonitor, saveCabinets, type Monitor } from '../../api/displayPairing';
import { useTranslation } from '../../i18n/useTranslation';
import { Button, Card, Checkbox, Input, Select, type SelectChangeEvent } from '../ui/macos';

type Props = {
  board: number | string;
  devices: Monitor[];
  onDevices: Dispatch<SetStateAction<Monitor[]>>;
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
  const [pending, setPending] = useState<{ name: string; known: Set<number> } | null>(null);
  const profileVersion = useRef(0);
  const roomVersion = useRef(0);

  // The parent keeps its device list when a keyed editor is replaced. Invalidate
  // outstanding responses before they can write into a different profile.
  useLayoutEffect(() => () => { profileVersion.current += 1; }, [board]);

  useEffect(() => {
    let stale = false;
    void api.get<string[]>('/admin/display/cabinets').then(({ data }) => {
      if (!stale && Array.isArray(data)) setCatalog(data);
    }).catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, []);

  useEffect(() => {
    if (!pending) return;
    const version = profileVersion.current;
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = setTimeout(() => {
      stale = true;
      clearTimeout(timer);
      setPending(null);
      setNotice((current) => current === 'tv_approved' ? 'tv_timeout' : current);
    }, 60000);

    async function refresh() {
      try {
        const roomsAtRequest = roomVersion.current;
        const data = await activeMonitors(board);
        if (stale || version !== profileVersion.current || !pending) return;
        if (roomsAtRequest === roomVersion.current &&
          data.some((device) => !pending.known.has(device.id) && device.device_name === pending.name)) {
          clearTimeout(deadline);
          onDevices(data);
          setPending(null);
          setNotice((current) => current === 'tv_approved' ? 'tv_connected' : current);
          return;
        }
      } catch {
        // A transient network error should not end the wait for the TV.
      }
      if (!stale) timer = setTimeout(refresh, 3000);
    }

    timer = setTimeout(refresh, 3000);
    return () => {
      stale = true;
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [board, onDevices, pending]);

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
    const version = profileVersion.current;
    setBusy(true);
    setNotice('');
    try {
      if (id) {
        await saveCabinets(board, Number(id), rooms);
        if (version !== profileVersion.current) return;
        roomVersion.current += 1;
        onDevices((current) => current.map((device) =>
          String(device.id) === id ? { ...device, cabinets: rooms } : device));
        setNotice('tv_saved');
      } else {
        // The initial list may still be loading, have failed, or be stale.
        // Only IDs absent immediately before approval can be new registrations.
        const baseline = await activeMonitors(board).catch(() => null);
        if (version !== profileVersion.current) return;
        if (!baseline) {
          setNotice('db_test_devices_error');
          return;
        }
        await approveMonitor(board, name.trim(), code, rooms);
        if (version !== profileVersion.current) return;
        select('');
        setNotice('tv_approved');
        setPending({ name: name.trim(), known: new Set(baseline.map((device) => device.id)) });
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
