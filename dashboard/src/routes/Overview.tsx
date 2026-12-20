import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  BatteryCharging,
  BatteryMedium,
  Bell,
  BellOff,
  BellRing,
  Clock3,
  Cpu,
  HardDrive,
  LockKeyhole,
  MapPin,
  MessageSquareText,
  MonitorPlay,
  RefreshCw,
  Smartphone,
  UnlockKeyhole,
  Vibrate,
  Wifi,
} from 'lucide-react';
import {
  api,
  cleanAppName,
  devicePath,
  formatDate,
  localDay,
  relative,
  type Command,
  type Usage,
} from '../lib/api';
import { useDevice } from '../lib/device';
import { useCommand, useCommandWithPayload, type RingerMode } from '../lib/command';
import { DeviceGate, Empty, ErrorState, Loading } from '../components/States';

export function Overview() {
  return (
    <DeviceGate>
      <OverviewContent />
    </DeviceGate>
  );
}

function OverviewContent() {
  const { device } = useDevice();
  const d = device!;
  const command = useCommand(d.id);
  const setRinger = useCommandWithPayload<{ mode: RingerMode }>(d.id, 'SET_RINGER_MODE');
  const formatGb = (mb?: number | null) => (mb == null ? '—' : `${(mb / 1024).toFixed(1)} GB`);
  const commands = useQuery({
    queryKey: ['commands', d.id],
    queryFn: () => api<{ items: Command[] }>(devicePath(d.id, '/commands')),
  });
  const usage = useQuery({
    queryKey: ['usage', d.id, localDay()],
    queryFn: () => api<{ items: Usage[] }>(devicePath(d.id, `/usage?day=${localDay()}`)),
  });
  const max = Math.max(1, ...(usage.data?.items ?? []).map(item => item.minutes_used));

  return (
    <div className="phone-view">
      <section className="panel compact-hero">
        <div className="compact-hero-main">
          <span className="device-avatar large">
            <Smartphone size={20} />
          </span>
          <div className="compact-hero-copy">
            <h1>{d.child_name}</h1>
            <p>
              <span className={`dot ${d.is_online ? 'good' : ''}`} />
              <span>{d.is_online ? 'Online' : 'Offline'}</span>
              <span>·</span>
              <span>{d.model}</span>
              <span>·</span>
              <span>Android {d.android_version}</span>
              <span>·</span>
              <span>Seen {relative(d.last_seen)}</span>
            </p>
          </div>
        </div>
        <div className="compact-hero-actions">
          <Link to="/screen" className="button primary">
            <MonitorPlay size={15} /> Live screen
          </Link>
          <button
            className="button secondary"
            disabled={command.isPending}
            onClick={() => command.mutate('SYNC_ALL')}
          >
            <RefreshCw size={14} /> Sync
          </button>
        </div>
      </section>

      <div className="health-grid compact-health">
        <Health
          icon={d.is_charging ? BatteryCharging : BatteryMedium}
          label="BATTERY"
          value={d.battery_level == null ? '—' : `${d.battery_level}%`}
          sub={d.battery_level == null ? 'Waiting' : d.is_charging ? 'Charging' : 'On battery'}
        />
        <Health
          icon={Wifi}
          label="NETWORK"
          value={d.wifi_ssid || d.network_type || '—'}
          sub={d.wifi_ssid ? 'Wi-Fi SSID' : 'Connection'}
        />
        <Health
          icon={Smartphone}
          label="CURRENT APP"
          value={cleanAppName(d.current_app)}
          sub="Foreground"
        />
        <Health
          icon={Clock3}
          label="LAST SEEN"
          value={relative(d.last_seen)}
          sub={formatDate(d.last_seen)}
        />
      </div>

      {(d.storage_total_mb != null || d.ram_total_mb != null || d.ringer_mode != null) && (
        <div className="device-meta-strip">
          {d.storage_total_mb != null && (
            <span><HardDrive size={13} /> Storage {formatGb(d.storage_free_mb)} free / {formatGb(d.storage_total_mb)}</span>
          )}
          {d.ram_total_mb != null && (
            <span><Cpu size={13} /> RAM {formatGb(d.ram_free_mb)} free / {formatGb(d.ram_total_mb)}</span>
          )}
          {d.ringer_mode && (
            <span><Bell size={13} /> Ringer: {d.ringer_mode.toLowerCase()}</span>
          )}
        </div>
      )}

      <div className="shortcut-strip">
        <Link to="/messages" className="shortcut-tile">
          <MessageSquareText size={16} /> Messages
        </Link>
        <Link to="/notifications" className="shortcut-tile">
          <Bell size={16} /> Notifications
        </Link>
        <Link to="/location" className="shortcut-tile">
          <MapPin size={16} /> Location
        </Link>
        <button className="shortcut-tile" onClick={() => command.mutate('LOCK_DEVICE')} disabled={command.isPending}>
          <LockKeyhole size={16} /> Lock
        </button>
        <button className="shortcut-tile" onClick={() => command.mutate('UNLOCK_DEVICE')} disabled={command.isPending}>
          <UnlockKeyhole size={16} /> Unlock
        </button>
        <button className="shortcut-tile" onClick={() => command.mutate('TRIGGER_ALARM')} disabled={command.isPending}>
          <BellRing size={16} /> Ring
        </button>
        <button className="shortcut-tile" onClick={() => command.mutate('STOP_ALARM')} disabled={command.isPending}>
          <BellOff size={16} /> Stop ring
        </button>
        <button className="shortcut-tile" onClick={() => setRinger.mutate({ mode: 'NORMAL' })} disabled={setRinger.isPending}>
          <Bell size={16} /> Normal
        </button>
        <button className="shortcut-tile" onClick={() => setRinger.mutate({ mode: 'VIBRATE' })} disabled={setRinger.isPending}>
          <Vibrate size={16} /> Vibrate
        </button>
        <button className="shortcut-tile" onClick={() => setRinger.mutate({ mode: 'SILENT' })} disabled={setRinger.isPending}>
          <BellOff size={16} /> Silent
        </button>
      </div>

      {command.isError && <p className="inline-note error-text" role="alert">{command.error.message}</p>}

      <div className="content-grid">
        <section className="panel usage-panel">
          <div className="panel-header between">
            <div>
              <h2>Today’s apps</h2>
              <p>Usage time reported by device</p>
            </div>
            <Link className="text-link" to="/apps">
              Limits <ArrowRight size={14} />
            </Link>
          </div>
          {usage.isLoading ? (
            <Loading text="Loading usage…" />
          ) : usage.error ? (
            <ErrorState error={usage.error} retry={() => void usage.refetch()} />
          ) : !usage.data?.items.length ? (
            <Empty title="No usage yet" detail="Usage updates after the phone syncs." />
          ) : (
            <div className="usage-list">
              {usage.data.items.slice(0, 6).map((item, i) => (
                <div className="usage-row" key={item.package_name}>
                  <div className={`app-initial initial-${i % 4}`}>
                    {(item.app_name || '?').slice(0, 1).toUpperCase()}
                  </div>
                  <div className="usage-info">
                    <div>
                      <strong>{item.app_name}</strong>
                      <span>
                        {item.minutes_used >= 60
                          ? `${Math.floor(item.minutes_used / 60)}h ${item.minutes_used % 60}m`
                          : `${item.minutes_used}m`}
                      </span>
                    </div>
                    <div className="progress">
                      <i style={{ width: `${Math.min(100, (item.minutes_used / max) * 100)}%` }} />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="panel audit-panel">
          <div className="panel-header between">
            <div>
              <h2>Recent actions</h2>
              <p>Commands sent to the phone</p>
            </div>
          </div>
          {commands.isLoading ? (
            <Loading text="Loading actions…" />
          ) : commands.error ? (
            <ErrorState error={commands.error} retry={() => void commands.refetch()} />
          ) : !commands.data?.items.length ? (
            <Empty title="No actions yet" detail="Commands you send appear here." />
          ) : (
            <div className="audit-list">
              {commands.data.items.slice(0, 6).map(item => (
                <div className="audit-row" key={item.id}>
                  <span className="audit-name">
                    <strong>{item.action.replaceAll('_', ' ').toLowerCase()}</strong>
                    <small>{formatDate(item.created_at)}</small>
                  </span>
                  <span
                    className={`status-tag ${
                      item.status === 'EXECUTED'
                        ? 'status-success'
                        : item.status === 'FAILED' || item.status === 'EXPIRED'
                        ? 'status-danger'
                        : ''
                    }`}
                  >
                    {item.status.toLowerCase()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function Health({
  icon: Icon,
  label,
  value,
  sub,
}: {
  icon: typeof Wifi;
  label: string;
  value: string;
  sub: string;
}) {
  return (
    <div className="health-item">
      <span className="health-icon">
        <Icon size={16} />
      </span>
      <div className="health-copy">
        <span>{label}</span>
        <strong title={value}>{value}</strong>
        <small>{sub}</small>
      </div>
    </div>
  );
}
