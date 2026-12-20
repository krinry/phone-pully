import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { QRCodeSVG } from 'qrcode.react';
import { Check, Copy, Plus, ShieldCheck, Smartphone, Trash2 } from 'lucide-react';
import { api, devicePath, post, relative } from '../lib/api';
import { useDevice } from '../lib/device';
import { SectionHeading } from '../components/Shell';
import { ErrorState, Loading } from '../components/States';

type Pairing = { code: string; expires_at: number; qr: { url: string; code: string } };
export function Pair() {
  const { devices, loading, error, retry } = useDevice(); const client = useQueryClient();
  const [label, setLabel] = useState(''); const [now, setNow] = useState(Date.now()); const [copied, setCopied] = useState(false);
  const [target, setTarget] = useState<{ id: string; name: string }>(); const dialog = useRef<HTMLDialogElement>(null);
  const generate = useMutation({ mutationFn: () => post<Pairing>('/api/pairing/codes', { label: label.trim() }), onSuccess: () => setCopied(false) });
  const revoke = useMutation({ mutationFn: (id: string) => api(devicePath(id), { method: 'DELETE' }), onSuccess: () => { dialog.current?.close(); setTarget(undefined); void client.invalidateQueries({ queryKey: ['devices'] }); } });
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const seconds = generate.data ? Math.max(0, Math.ceil((generate.data.expires_at - now) / 1000)) : 0;
  return <><SectionHeading eyebrow="DEVICE SETUP" title="Pair a device" description="Connect a child’s phone to your family dashboard." />
    <div className="pair-grid"><section className="panel pair-panel"><div className="panel-header"><span className="section-kicker">GET STARTED</span><h2>Connect a new device</h2><p>Give the device a name, then scan its one-time QR code in the child app.</p></div>
      <label className="field-label" htmlFor="child-label">Device name</label><div className="pair-form"><input id="child-label" maxLength={80} placeholder="e.g. Alex’s phone" value={label} onChange={e => setLabel(e.target.value)} /><button className="button primary" onClick={() => generate.mutate()} disabled={!label.trim() || generate.isPending}><Plus size={16} /> {generate.isPending ? 'Generating…' : 'Generate code'}</button></div>
      {generate.isError && <p className="inline-note error-text" role="alert">{generate.error.message}</p>}
      {generate.data && seconds > 0 ? <div className="qr-area"><div className="qr-frame"><QRCodeSVG value={JSON.stringify(generate.data.qr)} size={168} level="M" /></div><div className="qr-info"><span className="section-kicker">ONE-TIME PAIRING CODE</span><h3>Scan with the child app</h3><p>This code expires in <strong>{Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</strong>. Keep it private.</p><div className="code-row"><code>{generate.data.code}</code><button className="icon-button" aria-label="Copy pairing code" onClick={async () => { try { await navigator.clipboard.writeText(generate.data!.code); setCopied(true); } catch { setCopied(false); } }}>{copied ? <Check size={16} /> : <Copy size={16} />}</button></div>{copied && <small role="status">Copied to clipboard</small>}</div></div> : <div className="pair-placeholder"><div className="placeholder-icon"><ShieldCheck size={24} /></div><strong>{generate.data ? 'This code has expired' : 'Your QR code will appear here'}</strong><p>{generate.data ? 'Generate a new code to continue pairing.' : 'Codes are single-use and expire after 10 minutes.'}</p></div>}
      <div className="migration-note"><ShieldCheck size={17} /><span><strong>One-time QR pairing</strong> · Scan with the Phone Pully Android agent and confirm your dashboard origin on the device before pairing completes.</span></div>
    </section><section className="panel enrolled-panel"><div className="panel-header"><span className="section-kicker">YOUR FAMILY</span><h2>Paired devices</h2><p>Manage devices connected to this account.</p></div>
      {loading ? <Loading text="Loading devices…" /> : error ? <ErrorState error={error} retry={retry} /> : devices.length === 0 ? <div className="simple-empty"><Smartphone size={22} /><strong>No paired devices</strong><p>Your connected devices will appear here.</p></div> : <div className="device-list">{devices.map(d => <div className="device-row" key={d.id}><span className="device-avatar large"><Smartphone size={18} /></span><div><strong>{d.child_name}</strong><small>{d.model} · Last seen {relative(d.last_seen)}</small></div><button className="icon-button danger-icon" aria-label={`Revoke ${d.child_name}`} onClick={() => { setTarget({ id: d.id, name: d.child_name }); revoke.reset(); dialog.current?.showModal(); }}><Trash2 size={16} /></button></div>)}</div>}
    </section></div>
    <dialog className="confirm-dialog" ref={dialog} onClose={() => setTarget(undefined)}><div className="confirm-content"><div className="confirm-icon"><Trash2 size={19} /></div><h2>Revoke {target?.name}?</h2><p>This revokes the device token and closes its dashboard connections. Existing media URLs may remain valid briefly.</p>{revoke.isError && <p className="error-text" role="alert">{revoke.error.message}</p>}<div className="dialog-actions"><button className="button secondary" onClick={() => dialog.current?.close()}>Cancel</button><button className="button destructive" disabled={revoke.isPending} onClick={() => target && revoke.mutate(target.id)}>{revoke.isPending ? 'Revoking…' : 'Revoke device'}</button></div></div></dialog>
  </>;
}
