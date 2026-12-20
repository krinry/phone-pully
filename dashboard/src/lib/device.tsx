import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Device } from './api';

type RtcStateEvent = { state: 'READY' | 'STOPPED' | 'ERROR'; sessionId?: string; trackName?: string; error?: string };
type CommandAckEvent = { id: string; status: 'EXECUTED' | 'FAILED'; error?: string };
type DeviceContextValue = {
  devices: Device[]; device: Device | undefined; select: (id: string) => void;
  loading: boolean; error: Error | null; retry: () => void;
  connection: 'connecting' | 'connected' | 'disconnected';
  sendEvent: (payload: unknown) => boolean;
  rtcEvent: RtcStateEvent | null;
  snapshotTick: number;
  lastCommandAck: CommandAckEvent | null;
};
const DeviceContext = createContext<DeviceContextValue | null>(null);
export function DeviceProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const query = useQuery({ queryKey: ['devices'], queryFn: () => api<{ devices: Device[] }>('/api/devices'), refetchInterval: 60000 });
  const devices = useMemo(() => query.data?.devices ?? [], [query.data]);
  const [selected, select] = useState(() => localStorage.getItem('phone-pully-device') ?? '');
  const device = devices.find(d => d.id === selected) ?? devices[0];
  const [connection, setConnection] = useState<'connecting' | 'connected' | 'disconnected'>('disconnected');
  const [rtcEvent, setRtcEvent] = useState<RtcStateEvent | null>(null);
  const [snapshotTick, setSnapshotTick] = useState(0);
  const [lastCommandAck, setLastCommandAck] = useState<CommandAckEvent | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sendEvent = useCallback((payload: unknown): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try { ws.send(JSON.stringify(payload)); return true; } catch { return false; }
  }, []);
  useEffect(() => { if (device) localStorage.setItem('phone-pully-device', device.id); }, [device]);
  useEffect(() => {
    setRtcEvent(null);
    setLastCommandAck(null);
    if (!device) return;
    let ws: WebSocket | undefined; let timer: ReturnType<typeof setTimeout> | undefined; let stopped = false; let attempt = 0;
    const connect = () => {
      setConnection('connecting');
      const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${scheme}//${window.location.host}/ws/parent/${encodeURIComponent(device.id)}`);
      wsRef.current = ws;
      ws.onopen = () => { attempt = 0; setConnection('connected'); void client.invalidateQueries({ queryKey: ['devices'] }); };
      ws.onmessage = event => {
        try {
          const data = JSON.parse(String(event.data)) as { type?: string; id?: string; status?: 'EXECUTED' | 'FAILED'; error?: string; source_id?: string; variant?: 'thumb' | 'full'; payload?: RtcStateEvent };
          if (data.type === 'presence' || data.type === 'status') void client.invalidateQueries({ queryKey: ['devices'] });
          if (data.type === 'command_ack') {
            void client.invalidateQueries({ queryKey: ['commands', device.id] });
            if (data.id && data.status) setLastCommandAck({ id: data.id, status: data.status, error: data.error });
          }
          if (data.type === 'snapshot_updated') setSnapshotTick(t => t + 1);
          if (data.type === 'geofence_alert') void client.invalidateQueries({ queryKey: ['geofences', device.id] });
          if (data.type === 'media_uploaded') {
            void client.invalidateQueries({ queryKey: ['media', device.id] });
            if (data.source_id && data.variant === 'thumb') void client.invalidateQueries({ queryKey: ['thumb', device.id, data.source_id] });
            if (data.source_id && data.variant === 'full') void client.invalidateQueries({ queryKey: ['original', device.id, data.source_id] });
          }
          if (data.type === 'rtc_state' && data.payload) setRtcEvent(data.payload);
        } catch { /* Ignore malformed events; the REST API remains authoritative. */ }
      };
      ws.onerror = () => ws?.close();
      ws.onclose = event => {
        if (wsRef.current === ws) wsRef.current = null;
        setConnection('disconnected');
        if (!stopped && event.code !== 1008) timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** attempt++));
      };
    };
    connect();
    return () => { stopped = true; if (timer) clearTimeout(timer); ws?.close(); if (wsRef.current === ws) wsRef.current = null; };
  }, [device?.id, client]);
  return <DeviceContext.Provider value={{ devices, device, select, loading: query.isLoading, error: query.error, retry: () => { void query.refetch(); }, connection, sendEvent, rtcEvent, snapshotTick, lastCommandAck }}>{children}</DeviceContext.Provider>;
}
export function useDevice() { const value = useContext(DeviceContext); if (!value) throw new Error('DeviceProvider missing'); return value; }
