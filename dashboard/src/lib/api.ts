export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin', ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...init?.headers } });
  const text = await response.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error */ }
  if (!response.ok) {
    const message = data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' ? data.error : `Request failed (${response.status})`;
    throw new ApiError(message, response.status);
  }
  return data as T;
}
export function post<T>(path: string, value: unknown): Promise<T> {
  return api<T>(path, { method: 'POST', body: JSON.stringify(value) });
}
export const devicePath = (id: string, suffix = '') => `/api/devices/${encodeURIComponent(id)}${suffix}`;
export type Device = { id: string; child_name: string; model: string; android_version: number; is_online: number;
  last_seen: number; battery_level: number | null; is_charging: number; network_type: string | null; current_app: string | null; enrolled_at: number;
  storage_free_mb?: number | null; storage_total_mb?: number | null; ram_free_mb?: number | null; ram_total_mb?: number | null;
  wifi_ssid?: string | null; ringer_mode?: 'NORMAL' | 'VIBRATE' | 'SILENT' | null };
export type UserSession = { user: { id: string; name: string; email: string; image?: string | null } } | null;
export type Command = { id: string; action: string; status: string; error: string | null; created_at: number; executed_at: number | null };
export type Page<T> = { items: T[]; next_cursor: string | null };
export type Call = { source_id: string; number: string; contact_name: string | null; call_type: string; duration_sec: number; occurred_at: number };
export type Message = { source_id: string; channel: string; sender: string; body: string; occurred_at: number; can_reply?: number };
export type Contact = { source_id: string; name: string; phone: string; is_starred: number; updated_at: number };
export type Media = { source_id: string; title: string; media_type: 'IMAGE' | 'VIDEO'; mime_type: string; size_bytes: number; captured_at: number; has_thumb: number; has_full: number };
export type Location = { source_id: string; latitude: number; longitude: number; accuracy: number | null; recorded_at: number };
export type Usage = { package_name: string; app_name: string; minutes_used: number };
export function formatDate(value: number | null | undefined): string {
  if (!value) return 'Not available';
  const d = new Date(value); return Number.isNaN(d.valueOf()) ? 'Not available' : d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
}
export function shortTime(value: number | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.valueOf())) return '';
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startToday - startDay) / 86400000);
  if (diffDays === 0) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (diffDays === 1) return 'Yesterday';
  if (diffDays > 1 && diffDays < 7) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
export function clockTime(value: number | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.valueOf()) ? '' : d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}
export function dayLabel(value: number): string {
  const d = new Date(value);
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startDay = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((startToday - startDay) / 86400000);
  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
}
export function formatDuration(seconds: number): string {
  if (seconds <= 0) return '0s';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}
export function cleanAppName(pkg: string | null | undefined): string {
  if (!pkg) return 'Unavailable';
  const map: Record<string, string> = {
    'home': 'Home screen',
    'com.android.systemui': 'System UI',
    'com.android.launcher': 'Home screen',
    'com.android.launcher3': 'Home screen',
    'com.google.android.apps.nexuslauncher': 'Home screen',
    'com.whatsapp': 'WhatsApp',
    'com.whatsapp.w4b': 'WhatsApp Business',
    'com.instagram.android': 'Instagram',
    'com.google.android.youtube': 'YouTube',
    'com.android.chrome': 'Chrome',
    'com.google.android.apps.messaging': 'Messages',
    'com.android.settings': 'Settings',
    'com.krinry.phonepully': 'Phone Pully',
  };
  if (map[pkg]) return map[pkg];
  if (!pkg.includes('.')) return pkg;
  const last = pkg.split('.').pop() || pkg;
  return last.charAt(0).toUpperCase() + last.slice(1);
}
export function normalizePhoneKey(value: string): string {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : value.trim().toLowerCase();
}
export function relative(value: number | null | undefined): string {
  if (!value) return 'Not seen yet';
  const m = Math.max(0, Math.floor((Date.now() - value) / 60000));
  if (m < 1) return 'Just now'; if (m < 60) return `${m}m ago`; const h = Math.floor(m / 60); if (h < 24) return `${h}h ago`; return `${Math.floor(h / 24)}d ago`;
}
export function localDay(): string {
  const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}
