import { useEffect, useRef, useState } from 'react';
import { Link, Outlet, useRouterState } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Activity, AppWindow, ArrowLeftToLine, ArrowRightToLine, Bell, BellRing, ChevronDown, CircleHelp,
  ContactRound, Image, LayoutDashboard, LockKeyhole, LogOut, MapPin, Menu, MessageSquareText,
  MonitorPlay, Moon, Plus, RefreshCw, Smartphone, Sun, X, type LucideIcon } from 'lucide-react';
import { authClient } from '../lib/auth';
import { relative, type UserSession } from '../lib/api';
import { DeviceProvider, useDevice } from '../lib/device';
import { useCommand } from '../lib/command';

type NavItem = { to: '/' | '/screen' | '/location' | '/messages' | '/notifications' | '/calls' | '/contacts' | '/media' | '/apps' | '/pair'; label: string; icon: LucideIcon };
const groups: { title: string; items: NavItem[] }[] = [
  { title: 'Monitor', items: [{ to: '/', label: 'Overview', icon: LayoutDashboard }, { to: '/screen', label: 'Live screen', icon: MonitorPlay }, { to: '/location', label: 'Location', icon: MapPin }] },
  { title: 'Activity', items: [{ to: '/messages', label: 'Messages', icon: MessageSquareText }, { to: '/notifications', label: 'Notifications', icon: Bell }, { to: '/calls', label: 'Call logs', icon: Activity }, { to: '/contacts', label: 'Contacts', icon: ContactRound }, { to: '/media', label: 'Media', icon: Image }] },
  { title: 'Manage', items: [{ to: '/apps', label: 'App limits', icon: AppWindow }, { to: '/pair', label: 'Pair device', icon: Plus }] },
];
const pageTitle: Record<string, string> = Object.fromEntries(groups.flatMap(g => g.items.map(item => [item.to, item.label])));
function ThemeToggle({ collapsed = false }: { collapsed?: boolean }) {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('phone-pully-theme');
    return saved === 'light' || saved === 'dark' ? saved : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });
  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem('phone-pully-theme', theme); }, [theme]);
  return <button className="nav-action" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')} title={`Switch to ${theme === 'light' ? 'dark' : 'light'} mode`}>
    {theme === 'light' ? <Moon size={18} /> : <Sun size={18} />}{!collapsed && <><span>{theme === 'light' ? 'Dark mode' : 'Light mode'}</span><span className="theme-shortcut">{theme === 'light' ? 'Off' : 'On'}</span></>}
  </button>;
}
function SidebarContents({ collapsed, close, user }: { collapsed: boolean; close?: () => void; user: NonNullable<UserSession>['user'] }) {
  const { device, devices, select, loading, connection } = useDevice();
  const pathname = useRouterState({ select: state => state.location.pathname });
  const queryClient = useQueryClient();
  const [signingOut, setSigningOut] = useState(false);
  return <>
    <div className="brand"><div className="brand-mark" aria-hidden="true"><Smartphone size={19} strokeWidth={2.1} /></div>{!collapsed && <div><strong>phone pully<span className="brand-dot">.</span></strong><small>FAMILY DASHBOARD</small></div>}</div>
    <div className={`device-switch ${collapsed ? 'device-switch-small' : ''}`}>
      {collapsed ? <Smartphone size={18} aria-label={device?.child_name ?? 'No device'} /> : <>
        <span className="device-avatar"><Smartphone size={16} /></span><div className="device-select-wrap"><label htmlFor={close ? 'device-mobile' : 'device-desktop'}>CURRENT DEVICE</label>
          <select id={close ? 'device-mobile' : 'device-desktop'} value={device?.id ?? ''} onChange={e => select(e.target.value)} disabled={!devices.length}>
            {!devices.length && <option value="">{loading ? 'Loading…' : 'No device yet'}</option>}{devices.map(item => <option value={item.id} key={item.id}>{item.child_name}</option>)}
          </select><ChevronDown className="select-chevron" size={14} />
        </div></>}
    </div>
    {!collapsed && <div className="sidebar-connection"><span className={`dot ${connection === 'connected' ? 'good' : ''}`} />{connection === 'connected' ? 'Connected to dashboard' : connection === 'connecting' ? 'Connecting to dashboard' : 'Dashboard disconnected'}</div>}
    <nav className="nav" aria-label="Main navigation">{groups.map(group => <div className="nav-group" key={group.title}>
      {!collapsed && <div className="nav-label">{group.title}</div>}
      {group.items.map(({ to, label, icon: Icon }) => <Link key={to} to={to} onClick={close} className={`nav-link ${pathname === to ? 'active' : ''}`} title={collapsed ? label : undefined} aria-label={collapsed ? label : undefined}>
        <Icon size={18} strokeWidth={1.75} />{!collapsed && <span>{label}</span>}</Link>)}
    </div>)}</nav>
    <div className="sidebar-bottom"><ThemeToggle collapsed={collapsed} />
      <button className="nav-action" disabled={signingOut} title="Sign out" onClick={async () => { setSigningOut(true); try { await authClient.signOut(); queryClient.clear(); window.location.assign('/'); } catch { setSigningOut(false); } }}><LogOut size={18} />{!collapsed && <span>{signingOut ? 'Signing out…' : 'Sign out'}</span>}</button>
      {!collapsed && <div className="account"><span className="account-avatar">{(user.name || user.email || '?').slice(0, 1).toUpperCase()}</span><span className="account-text"><strong>{user.name || 'Parent account'}</strong><small>{user.email}</small></span><CircleHelp size={16} aria-hidden="true" /></div>}
    </div>
  </>;
}
function InnerShell({ user }: { user: NonNullable<UserSession>['user'] }) {
  const { device } = useDevice();
  const [collapsed, setCollapsed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null); const menuButton = useRef<HTMLButtonElement>(null);
  const pathname = useRouterState({ select: state => state.location.pathname });
  const command = useCommand(device?.id);
  return <div className={`app ${collapsed ? 'is-collapsed' : ''}`}>
    <aside className="sidebar"><SidebarContents collapsed={collapsed} user={user} /><button className="collapse-button" onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>{collapsed ? <ArrowRightToLine size={16} /> : <ArrowLeftToLine size={16} />}</button></aside>
    <dialog className="mobile-dialog" ref={dialog} onClose={() => menuButton.current?.focus()}><div className="mobile-drawer"><button className="icon-button drawer-close" aria-label="Close navigation" onClick={() => dialog.current?.close()}><X size={19} /></button><SidebarContents collapsed={false} close={() => dialog.current?.close()} user={user} /></div></dialog>
    <div className="main-column"><header className="topbar"><div className="topbar-left"><button ref={menuButton} className="icon-button mobile-menu" aria-label="Open navigation" onClick={() => dialog.current?.showModal()}><Menu size={20} /></button><span className="breadcrumb">Workspace</span><span className="breadcrumb-separator">/</span><strong>{pageTitle[pathname] ?? 'Dashboard'}</strong></div>
      <div className="topbar-right">{device && <div className="top-device"><span className={`dot ${device.is_online ? 'good' : ''}`} /><span>{device.is_online ? 'Online' : 'Offline'}</span><span className="top-divider" /><span>{device.battery_level == null ? 'Battery unavailable' : `${device.battery_level}% battery`}</span></div>}
        {pathname === '/pair' || !device ? <Link className="button primary top-action" to="/pair"><Plus size={16} /> Pair device</Link> : <button className="button secondary top-action" disabled={command.isPending} onClick={() => command.mutate('SYNC_ALL')}><RefreshCw size={15} /> {command.isPending ? 'Queueing…' : 'Sync now'}</button>}
      </div></header>
      {command.isSuccess && <div className="notice success" role="status">Sync queued. The device must acknowledge the command before it is complete.</div>}
      {command.isError && <div className="notice error" role="alert">{command.error.message}</div>}
      <main className="page" id="main-content"><Outlet /></main>
      <footer className="site-footer"><span>Phone Pully <span className="footer-sep">/</span> Family dashboard</span><span>{device ? `Last seen ${relative(device.last_seen)}` : 'No device connected'}</span></footer>
    </div>
  </div>;
}
export function AppShell({ user }: { user: NonNullable<UserSession>['user'] }) { return <DeviceProvider><InnerShell user={user} /></DeviceProvider>; }
export function SectionHeading({ eyebrow, title, description, aside }: { eyebrow: string; title: string; description: string; aside?: React.ReactNode }) {
  return <div className="page-heading"><div><div className="eyebrow"><span />{eyebrow}</div><h1>{title}</h1><p>{description}</p></div>{aside && <div className="heading-aside">{aside}</div>}</div>;
}
export const ActionIcons = { LockKeyhole, BellRing };
