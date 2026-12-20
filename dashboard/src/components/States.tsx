import { AlertCircle, Inbox, LoaderCircle } from 'lucide-react';
import { Link } from '@tanstack/react-router';
import { useDevice } from '../lib/device';

export function Loading({ text = 'Loading…' }: { text?: string }) { return <div className="state"><LoaderCircle className="state-icon" size={22} /><p>{text}</p></div>; }
export function Empty({ title, detail, action }: { title: string; detail: string; action?: React.ReactNode }) {
  return <div className="state"><Inbox className="state-icon" size={22} /><h3>{title}</h3><p>{detail}</p>{action}</div>;
}
export function ErrorState({ error, retry }: { error: Error; retry: () => void }) {
  return <div className="state"><AlertCircle className="state-icon error-icon" size={22} /><h3>Couldn’t load this view</h3><p>{error.message}</p><button className="button secondary" onClick={retry}>Try again</button></div>;
}
export function DeviceGate({ children }: { children: React.ReactNode }) {
  const { device, loading, error, retry } = useDevice();
  if (loading) return <Loading text="Loading your devices…" />;
  if (error) return <ErrorState error={error} retry={retry} />;
  if (!device) return <Empty title="No device selected" detail="Pair a child device to start seeing its activity here." action={<Link to="/pair" className="button primary">Pair a device</Link>} />;
  return <>{children}</>;
}
