import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Crosshair, MapPin, Plus, Radio, Trash2 } from 'lucide-react';
import { api, devicePath, formatDate, post, type Location as LocationPoint } from '../lib/api';
import { useCommandWithPayload } from '../lib/command';
import { useDevice } from '../lib/device';
import { DeviceGate, Empty, ErrorState, Loading } from '../components/States';

type Geofence = { id: string; name: string; latitude: number; longitude: number; radius_m: number; last_state: string; created_at: number };
type GeofenceEvent = { id: string; geofence_id: string; geofence_name: string; event_type: 'ENTER' | 'EXIT'; occurred_at: number };

export function Location() {
  return <DeviceGate><LocationContent /></DeviceGate>;
}

function LocationContent() {
  const { device } = useDevice();
  const d = device!;
  const client = useQueryClient();
  const [showMap, setShowMap] = useState(false);
  const [liveGps, setLiveGps] = useState(false);
  const [zoneName, setZoneName] = useState('');
  const [zoneRadius, setZoneRadius] = useState(200);
  const liveCmd = useCommandWithPayload<{ enabled: boolean }>(d.id, 'SET_LIVE_GPS');

  const q = useQuery({
    queryKey: ['location', d.id],
    queryFn: () => api<{ items: LocationPoint[] }>(devicePath(d.id, '/location')),
    refetchInterval: liveGps ? 15000 : false,
  });
  const geoQuery = useQuery({
    queryKey: ['geofences', d.id],
    queryFn: () => api<{ fences: Geofence[]; events: GeofenceEvent[] }>(devicePath(d.id, '/geofences')),
  });

  const addFence = useMutation({
    mutationFn: (payload: { name: string; latitude: number; longitude: number; radius_m: number }) =>
      post(devicePath(d.id, '/geofences'), payload),
    onSuccess: () => {
      setZoneName('');
      void client.invalidateQueries({ queryKey: ['geofences', d.id] });
    },
  });
  const deleteFence = useMutation({
    mutationFn: (fenceId: string) => api(devicePath(d.id, `/geofences/${encodeURIComponent(fenceId)}`), { method: 'DELETE' }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['geofences', d.id] });
    },
  });

  useEffect(() => {
    return () => {
      if (liveGps && d.is_online) {
        liveCmd.mutate({ enabled: false });
      }
    };
  }, [liveGps, d.is_online]);

  const toggleLiveGps = () => {
    const next = !liveGps;
    setLiveGps(next);
    if (d.is_online) liveCmd.mutate({ enabled: next });
  };

  const points = q.data?.items ?? [];
  const latest = points[0];
  const fences = geoQuery.data?.fences ?? [];
  const events = geoQuery.data?.events ?? [];

  return (
    <div className="phone-view">
      <div className="clean-head">
        <div>
          <h1>Location</h1>
          <p>Recent GPS trail, live tracking, and safe zones</p>
        </div>
        <button
          className={`button ${liveGps ? 'destructive' : 'primary'}`}
          disabled={!d.is_online && !liveGps}
          onClick={toggleLiveGps}
        >
          <Radio size={14} /> {liveGps ? 'Stop live GPS' : 'Live GPS (15s)'}
        </button>
      </div>

      {q.isLoading ? (
        <section className="panel"><Loading text="Loading location…" /></section>
      ) : q.error ? (
        <section className="panel"><ErrorState error={q.error} retry={() => void q.refetch()} /></section>
      ) : !latest ? (
        <section className="panel"><Empty title="No location synced yet" detail="Enable Location on the phone or toggle Live GPS." /></section>
      ) : (
        <div className="location-grid">
          <section className="panel map-panel">
            <div className="panel-header between">
              <div>
                <h2>Recent trail</h2>
                <p>{liveGps ? 'Updating every 15 seconds (auto-stops after 10 min).' : 'Up to 1,000 reported points.'}</p>
              </div>
              <span className="live-pill"><span className={`dot ${liveGps || d.is_online ? 'good' : ''}`} /> {liveGps ? 'Live' : 'Recorded'}</span>
            </div>
            {showMap ? (
              <Map points={points} fences={fences} />
            ) : (
              <div className="map-consent">
                <div className="map-consent-icon"><MapPin size={24} /></div>
                <h3>Load OpenStreetMap view</h3>
                <p>Displays trail and geofence circles using OpenStreetMap tiles.</p>
                <button className="button primary" onClick={() => setShowMap(true)}>Load map</button>
              </div>
            )}
          </section>

          <aside className="panel location-detail">
            <div className="location-title" style={{ marginTop: 0 }}>
              <span className="health-icon"><Crosshair size={17} /></span>
              <div><h2>Last point</h2><p>{formatDate(latest.recorded_at)}</p></div>
            </div>
            <dl>
              <div><dt>Lat</dt><dd>{latest.latitude.toFixed(5)}</dd></div>
              <div><dt>Lng</dt><dd>{latest.longitude.toFixed(5)}</dd></div>
              <div><dt>Accuracy</dt><dd>{latest.accuracy == null ? '—' : `${Math.round(latest.accuracy)} m`}</dd></div>
              <div><dt>Points</dt><dd>{points.length}</dd></div>
            </dl>

            <div style={{ borderTop: '1px solid var(--border)', marginTop: 14, paddingTop: 14, display: 'grid', gap: 10 }}>
              <span className="section-kicker">SAFE ZONES (GEOFENCES)</span>
              <form
                style={{ display: 'grid', gap: 7 }}
                onSubmit={e => {
                  e.preventDefault();
                  if (!zoneName.trim()) return;
                  addFence.mutate({ name: zoneName.trim(), latitude: latest.latitude, longitude: latest.longitude, radius_m: zoneRadius });
                }}
              >
                <input
                  aria-label="Zone name"
                  placeholder="e.g. Home or School"
                  value={zoneName}
                  maxLength={60}
                  onChange={e => setZoneName(e.target.value)}
                  style={{ border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface)', padding: '7px 10px', fontSize: 12 }}
                />
                <div style={{ display: 'flex', gap: 6 }}>
                  <select
                    aria-label="Zone radius"
                    value={zoneRadius}
                    onChange={e => setZoneRadius(Number(e.target.value))}
                    style={{ border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface)', padding: '6px 8px', fontSize: 11, color: 'var(--text)', flex: 1 }}
                  >
                    <option value={100}>100 m radius</option>
                    <option value={200}>200 m radius</option>
                    <option value={500}>500 m radius</option>
                    <option value={1000}>1 km radius</option>
                  </select>
                  <button className="button primary" type="submit" disabled={!zoneName.trim() || addFence.isPending}>
                    <Plus size={14} /> Save here
                  </button>
                </div>
              </form>

              {fences.length > 0 && (
                <div style={{ display: 'grid', gap: 6 }}>
                  {fences.map(f => (
                    <div key={f.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, padding: '7px 9px', borderRadius: 7, background: 'var(--subtle)', fontSize: 11 }}>
                      <span style={{ minWidth: 0 }}>
                        <strong style={{ display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.name}</strong>
                        <small style={{ color: 'var(--muted)' }}>{f.radius_m}m · {f.last_state.toLowerCase()}</small>
                      </span>
                      <button className="icon-button danger-icon" aria-label={`Delete ${f.name}`} onClick={() => deleteFence.mutate(f.id)}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {events.length > 0 && (
                <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10, display: 'grid', gap: 5 }}>
                  <span className="section-kicker">RECENT ALERTS</span>
                  {events.slice(0, 5).map(ev => (
                    <div key={ev.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, gap: 8 }}>
                      <span><strong>{ev.event_type === 'ENTER' ? 'Entered' : 'Left'}</strong> {ev.geofence_name}</span>
                      <small style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>{formatDate(ev.occurred_at)}</small>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

function Map({ points, fences }: { points: LocationPoint[]; fences: Geofence[] }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current || !points.length) return;
    const map = L.map(ref.current, { zoomControl: true, scrollWheelZoom: false });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '&copy; OpenStreetMap', maxZoom: 19 }).addTo(map);
    const trail: L.LatLngTuple[] = [...points].reverse().map(p => [p.latitude, p.longitude]);
    const line = L.polyline(trail, { color: '#0f6e56', weight: 3 }).addTo(map);
    for (const f of fences) {
      L.circle([f.latitude, f.longitude], { radius: f.radius_m, color: '#276c56', fillColor: '#276c56', fillOpacity: 0.12, weight: 1.5 }).addTo(map).bindTooltip(f.name);
    }
    const latest = trail[trail.length - 1];
    L.circleMarker(latest, { radius: 7, color: '#fff', weight: 2, fillColor: '#0f6e56', fillOpacity: 1 }).addTo(map);
    if (trail.length === 1) map.setView(latest, 15);
    else map.fitBounds(line.getBounds(), { padding: [30, 30], maxZoom: 15 });
    return () => { map.remove(); };
  }, [points, fences]);
  return <div className="leaflet-map" ref={ref} aria-label="Map showing recent location history and geofences" />;
}
