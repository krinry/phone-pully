import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AppWindow, Globe, History, Plus, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { api, devicePath, formatDate, post, type Page } from '../lib/api';
import { useDevice } from '../lib/device';
import { DeviceGate, Empty, ErrorState, Loading } from '../components/States';

type AppRule = { package_name: string; app_name: string; category: string; blocked: number; daily_limit_min: number; used_today_min: number };
type DevicePolicy = { device_locked: number; lock_message: string; camera_disabled: number; safe_search_enforced: number; version: number; updated_at: number };
type BlockedDomain = { domain: string; created_at: number };
type BrowserHistoryItem = { source_id: string; browser_pkg: string; domain: string; url: string; title: string | null; visited_at: number };

export function Apps() {
  return <DeviceGate><AppsContent /></DeviceGate>;
}

function AppsContent() {
  const { device } = useDevice();
  const d = device!;
  const [tab, setTab] = useState<'apps' | 'dns' | 'history'>('apps');
  const [search, setSearch] = useState('');
  const detail = useQuery({ queryKey: ['device-detail', d.id], queryFn: () => api<{ policies: DevicePolicy | null }>(devicePath(d.id)) });
  const query = useInfiniteQuery({
    queryKey: ['apps', d.id],
    initialPageParam: '',
    queryFn: ({ pageParam }) => api<Page<AppRule>>(devicePath(d.id, `/apps?${pageParam ? `cursor=${encodeURIComponent(pageParam)}` : ''}`)),
    getNextPageParam: page => page.next_cursor ?? undefined,
  });
  const apps = (query.data?.pages.flatMap(page => page.items) ?? []).filter(app => `${app.app_name} ${app.package_name}`.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="phone-view">
      <div className="clean-head">
        <div>
          <h1>App limits & web filter</h1>
          <p>Daily timers (exact UsageEvents since midnight), DNS blocking, and web history</p>
        </div>
      </div>

      <div className="chip-row" role="tablist" aria-label="Manage sections">
        <button role="tab" aria-selected={tab === 'apps'} className={`chip ${tab === 'apps' ? 'active' : ''}`} onClick={() => setTab('apps')}>
          <AppWindow size={13} style={{ display: 'inline', marginRight: 5 }} /> App limits
        </button>
        <button role="tab" aria-selected={tab === 'dns'} className={`chip ${tab === 'dns' ? 'active' : ''}`} onClick={() => setTab('dns')}>
          <Globe size={13} style={{ display: 'inline', marginRight: 5 }} /> Blocked websites
        </button>
        <button role="tab" aria-selected={tab === 'history'} className={`chip ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
          <History size={13} style={{ display: 'inline', marginRight: 5 }} /> Web history
        </button>
      </div>

      {tab === 'apps' && (
        <>
          <DevicePoliciesPanel deviceId={d.id} policy={detail.data?.policies ?? null} />
          <section className="panel data-panel">
            <div className="data-toolbar">
              <div><h2>App rules</h2><p>Exact foreground minutes used today · 0 = no daily limit</p></div>
              <div className="search-field"><Search size={15} /><input aria-label="Search apps" value={search} placeholder="Search apps" onChange={e => setSearch(e.target.value)} /></div>
            </div>
            {query.isLoading ? <Loading text="Loading app rules…" /> : query.error ? <ErrorState error={query.error} retry={() => void query.refetch()} /> : !apps.length ? <Empty title="No apps found" detail="Sync the device to load installed apps." /> : (
              <div className="app-rule-list">
                <div className="app-rule-header"><span>APPLICATION</span><span>DAILY LIMIT</span><span>BLOCK</span></div>
                {apps.map(app => <AppRuleRow key={app.package_name} app={app} deviceId={d.id} />)}
              </div>
            )}
            {query.hasNextPage && <div className="load-more"><button className="button secondary" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>{query.isFetchingNextPage ? 'Loading…' : 'Load more'}</button></div>}
          </section>
        </>
      )}

      {tab === 'dns' && <BlockedDomainsPanel deviceId={d.id} />}
      {tab === 'history' && <BrowserHistoryPanel deviceId={d.id} />}
    </div>
  );
}

function DevicePoliciesPanel({ deviceId, policy }: { deviceId: string; policy: DevicePolicy | null }) {
  const client = useQueryClient();
  const [lockMessage, setLockMessage] = useState(policy?.lock_message ?? '');
  useEffect(() => { setLockMessage(policy?.lock_message ?? ''); }, [policy?.lock_message]);
  const patch = useMutation({
    mutationFn: (value: Partial<{ device_locked: boolean; lock_message: string; camera_disabled: boolean; safe_search_enforced: boolean }>) =>
      api(devicePath(deviceId, '/policies'), { method: 'PATCH', body: JSON.stringify(value) }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['device-detail', deviceId] }); },
  });
  return (
    <section className="panel data-panel">
      <div className="app-rule-list">
        <div className="app-rule-row" style={{ gridTemplateColumns: 'minmax(0,1fr) auto', borderTop: 0 }}>
          <div className="app-rule-name"><span><strong>Device lock state</strong><small>Keep lock overlay active until unlocked</small></span></div>
          <button className={`switch ${policy?.device_locked ? 'on' : ''}`} role="switch" aria-label="Lock device policy" aria-checked={!!policy?.device_locked} disabled={patch.isPending} onClick={() => patch.mutate({ device_locked: !policy?.device_locked })}><span /></button>
        </div>
        <div className="app-rule-row" style={{ gridTemplateColumns: 'minmax(0,1fr) auto' }}>
          <div className="app-rule-name"><span><strong>Disable camera</strong><small>Uses Device Owner camera restriction</small></span></div>
          <button className={`switch ${policy?.camera_disabled ? 'on' : ''}`} role="switch" aria-label="Disable camera" aria-checked={!!policy?.camera_disabled} disabled={patch.isPending} onClick={() => patch.mutate({ camera_disabled: !policy?.camera_disabled })}><span /></button>
        </div>
        <div className="app-rule-row" style={{ gridTemplateColumns: 'minmax(0,1fr) auto' }}>
          <div className="app-rule-name"><span><strong>SafeSearch DNS VPN (1.1.1.3)</strong><small>Blocks adult sites & your blocked domains list at DNS layer</small></span></div>
          <button className={`switch ${(policy?.safe_search_enforced ?? 1) ? 'on' : ''}`} role="switch" aria-label="Enforce SafeSearch" aria-checked={!!(policy?.safe_search_enforced ?? 1)} disabled={patch.isPending} onClick={() => patch.mutate({ safe_search_enforced: !(policy?.safe_search_enforced ?? 1) })}><span /></button>
        </div>
        <div className="app-rule-row" style={{ gridTemplateColumns: 'minmax(0,1fr) auto' }}>
          <input aria-label="Lock screen message" maxLength={240} placeholder="Lock screen message" value={lockMessage} onChange={e => setLockMessage(e.target.value)} style={{ border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface)', padding: '8px 10px', fontSize: 12, minWidth: 0 }} />
          <button className="button secondary" disabled={patch.isPending} onClick={() => patch.mutate({ lock_message: lockMessage })}>Save</button>
        </div>
      </div>
      {patch.isError && <p className="inline-note error-text" role="alert" style={{ paddingBottom: 12 }}>{patch.error.message}</p>}
    </section>
  );
}

function AppRuleRow({ app, deviceId }: { app: AppRule; deviceId: string }) {
  const client = useQueryClient();
  const [limit, setLimit] = useState(String(app.daily_limit_min));
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => { setLimit(String(app.daily_limit_min)); }, [app.daily_limit_min]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const mutation = useMutation({
    mutationFn: (value: { blocked?: boolean; daily_limit_min?: number }) =>
      api(devicePath(deviceId, `/apps/${encodeURIComponent(app.package_name)}`), { method: 'PATCH', body: JSON.stringify(value) }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['apps', deviceId] }); },
  });
  const schedule = (value: string) => {
    setLimit(value);
    if (timer.current) clearTimeout(timer.current);
    const minutes = Number(value);
    if (!/^\d{1,4}$/.test(value) || minutes < 0 || minutes > 1440 || minutes === app.daily_limit_min) return;
    timer.current = setTimeout(() => mutation.mutate({ daily_limit_min: minutes }), 650);
  };
  return (
    <div className="app-rule-row">
      <div className="app-rule-name">
        <span className="health-icon"><AppWindow size={16} /></span>
        <span>
          <strong>{app.app_name}</strong>
          <small>{app.used_today_min}m used today{app.daily_limit_min > 0 ? ` / ${app.daily_limit_min}m limit` : ''}</small>
          {mutation.isError && <small className="error-text" role="alert">{mutation.error.message}</small>}
        </span>
      </div>
      <label className="limit-field">
        <span className="sr-only">Daily limit for {app.app_name}, in minutes</span>
        <input type="number" min="0" max="1440" value={limit} disabled={mutation.isPending} onChange={e => schedule(e.target.value)} />
        <span>min</span>
      </label>
      <button className={`switch ${app.blocked ? 'on' : ''}`} role="switch" aria-label={`Block ${app.app_name}`} aria-checked={!!app.blocked} disabled={mutation.isPending} onClick={() => mutation.mutate({ blocked: !app.blocked })}><span /></button>
    </div>
  );
}

function BlockedDomainsPanel({ deviceId }: { deviceId: string }) {
  const client = useQueryClient();
  const [domain, setDomain] = useState('');
  const list = useQuery({ queryKey: ['blocked-domains', deviceId], queryFn: () => api<{ items: BlockedDomain[] }>(devicePath(deviceId, '/blocked-domains')) });
  const add = useMutation({
    mutationFn: (value: string) => post(devicePath(deviceId, '/blocked-domains'), { domain: value }),
    onSuccess: () => { setDomain(''); void client.invalidateQueries({ queryKey: ['blocked-domains', deviceId] }); },
  });
  const remove = useMutation({
    mutationFn: (value: string) => api(devicePath(deviceId, `/blocked-domains/${encodeURIComponent(value)}`), { method: 'DELETE' }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['blocked-domains', deviceId] }); },
  });
  return (
    <section className="panel shade-panel">
      <div className="shade-toolbar">
        <form
          style={{ display: 'flex', gap: 8, width: '100%', flexWrap: 'wrap' }}
          onSubmit={e => { e.preventDefault(); if (domain.trim()) add.mutate(domain.trim()); }}
        >
          <input
            aria-label="Domain to block"
            placeholder="Block domain (e.g. reddit.com)"
            value={domain}
            onChange={e => setDomain(e.target.value)}
            style={{ flex: 1, minWidth: 180, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface)', padding: '8px 11px', fontSize: 12 }}
          />
          <button className="button primary" type="submit" disabled={!domain.trim() || add.isPending}>
            <Plus size={14} /> Block site
          </button>
        </form>
        {add.isError && <small className="error-text" role="alert">{add.error.message}</small>}
      </div>
      <div className="policy-warning" style={{ margin: 14 }}>
        <ShieldCheck size={16} />
        <div>
          <strong>Dual-layer enforcement</strong>
          <p>Blocked at DNS layer (Cloudflare 1.1.1.3 VPN) and inside Chrome/Firefox/Brave/Edge via Accessibility.</p>
        </div>
      </div>
      {list.isLoading ? <Loading text="Loading blocked websites…" /> : !list.data?.items.length ? (
        <Empty title="No custom domains blocked" detail="Add a domain above to block it on the phone. Adult domains are already filtered by 1.1.1.3." />
      ) : (
        <div className="phone-list">
          {list.data.items.map(item => (
            <div key={item.domain} className="phone-list-row">
              <span className="health-icon"><Globe size={15} /></span>
              <div className="phone-row-main">
                <strong>{item.domain}</strong>
                <small className="phone-row-sub">Added {formatDate(item.created_at)}</small>
              </div>
              <button className="icon-button danger-icon" aria-label={`Unblock ${item.domain}`} onClick={() => remove.mutate(item.domain)}>
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function BrowserHistoryPanel({ deviceId }: { deviceId: string }) {
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const list = useQuery({
    queryKey: ['browser-history', deviceId, search],
    queryFn: () => api<{ items: BrowserHistoryItem[] }>(devicePath(deviceId, `/browser-history${search ? `?q=${encodeURIComponent(search)}` : ''}`)),
  });
  const clear = useMutation({
    mutationFn: () => api(devicePath(deviceId, '/browser-history'), { method: 'DELETE' }),
    onSuccess: () => { void client.invalidateQueries({ queryKey: ['browser-history', deviceId] }); },
  });
  return (
    <section className="panel shade-panel">
      <div className="shade-toolbar">
        <div className="search-field" style={{ flex: 1 }}>
          <Search size={15} />
          <input aria-label="Search browser history" placeholder="Search visited sites" value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        {(list.data?.items.length ?? 0) > 0 && (
          <button className="button secondary" disabled={clear.isPending} onClick={() => clear.mutate()}>
            <Trash2 size={14} /> Clear
          </button>
        )}
      </div>
      {list.isLoading ? <Loading text="Loading web history…" /> : list.error ? <ErrorState error={list.error} retry={() => void list.refetch()} /> : !list.data?.items.length ? (
        <Empty title="No browsing activity yet" detail="Visits from Chrome, Firefox, Brave, Edge, and Opera appear here after syncing." />
      ) : (
        <div className="phone-list">
          {list.data.items.map(item => (
            <div key={item.source_id} className="phone-list-row">
              <span className="health-icon"><Globe size={15} /></span>
              <div className="phone-row-main">
                <strong>{item.domain}</strong>
                <small className="phone-row-sub">{item.url}</small>
              </div>
              <span className="row-time">{formatDate(item.visited_at)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
