import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bell, BellRing, Camera, Home,
  Layers, LockKeyhole, Mic, MonitorPlay, RefreshCw, Send, Square, UnlockKeyhole, Video,
} from 'lucide-react';
import { api, devicePath, post } from '../lib/api';
import { useCommand, useCommandWithPayload, type LiveMediaKind } from '../lib/command';
import { useDevice } from '../lib/device';
import { DeviceGate } from '../components/States';
import { SectionHeading } from '../components/Shell';

type Publication = { session_id: string; track_name: string; expires_at: number };
type BootstrapResult = { session_id: string; iceServers: RTCIceServer[] };
type SubscribeResult = {
  sessionDescription: RTCSessionDescriptionInit;
  mid: string;
  trackName: string;
  publisherSessionId: string;
};
type RtcStatusResponse = { enabled: boolean; configured?: boolean };
type PointerStart = { x: number; y: number; clientX: number; clientY: number; at: number };
type TapMarker = { x: number; y: number; id: number };

function mapContainedPoint(
  el: HTMLElement,
  clientX: number,
  clientY: number,
): { x: number; y: number; inside: boolean } | null {
  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;

  let natW = 0;
  let natH = 0;
  if (el instanceof HTMLVideoElement) {
    natW = el.videoWidth;
    natH = el.videoHeight;
  } else if (el instanceof HTMLImageElement) {
    natW = el.naturalWidth;
    natH = el.naturalHeight;
  }

  let renderW = rect.width;
  let renderH = rect.height;
  let offsetX = 0;
  let offsetY = 0;

  if (natW > 0 && natH > 0) {
    const mediaAspect = natW / natH;
    const boxAspect = rect.width / rect.height;
    if (mediaAspect > boxAspect) {
      renderW = rect.width;
      renderH = rect.width / mediaAspect;
      offsetY = (rect.height - renderH) / 2;
    } else {
      renderH = rect.height;
      renderW = rect.height * mediaAspect;
      offsetX = (rect.width - renderW) / 2;
    }
  }

  const localX = clientX - rect.left - offsetX;
  const localY = clientY - rect.top - offsetY;
  const inside = localX >= 0 && localX <= renderW && localY >= 0 && localY <= renderH;
  const x = Math.min(1, Math.max(0, localX / renderW));
  const y = Math.min(1, Math.max(0, localY / renderH));
  return { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), inside };
}

export function Screen() {
  return <DeviceGate><ScreenContent /></DeviceGate>;
}

function ScreenContent() {
  const { device, connection, sendEvent, rtcEvent, snapshotTick: wsSnapshotTick, lastCommandAck } = useDevice();
  const d = device!;
  const videoRef = useRef<HTMLVideoElement>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const warmedBootstrapRef = useRef<Promise<BootstrapResult> | null>(null);
  const pointerStartRef = useRef<PointerStart | null>(null);
  const subscribedPubRef = useRef<string | null>(null);
  const markerSeqRef = useRef(0);

  const [status, setStatus] = useState<'idle' | 'waiting' | 'connecting' | 'live' | 'error'>('idle');
  const [liveSnapshots, setLiveSnapshots] = useState(false);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [inputNotice, setInputNotice] = useState('');
  const [manualTick, setManualTick] = useState(0);
  const [snapshotBroken, setSnapshotBroken] = useState(false);
  const [streamStats, setStreamStats] = useState<string>('');
  const [tapMarker, setTapMarker] = useState<TapMarker | null>(null);
  const [streamMode, setStreamMode] = useState<'SCREEN' | LiveMediaKind>('SCREEN');
  const audioRef = useRef<HTMLAudioElement>(null);
  const command = useCommand(d.id);
  const startMediaCmd = useCommandWithPayload<{ kind: LiveMediaKind }>(d.id, 'START_LIVE_MEDIA');

  useEffect(() => {
    if (wsSnapshotTick > 0) setSnapshotBroken(false);
  }, [wsSnapshotTick]);

  // Continuous live snapshot fallback loop when toggled on (spaced 3.5s to avoid Android code 3 rate limit).
  useEffect(() => {
    if (!liveSnapshots || !d.is_online || status === 'live') return;
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      command.mutate('CAPTURE_SNAPSHOT');
    };
    tick();
    const timer = setInterval(tick, 3500);
    return () => { cancelled = true; clearInterval(timer); };
  }, [liveSnapshots, d.is_online, d.id, status]);

  const rtcStatus = useQuery({
    queryKey: ['rtc-status'],
    queryFn: () => api<RtcStatusResponse>('/api/rtc/status'),
    staleTime: 60000,
  });

  const publications = useQuery({
    queryKey: ['rtc-publications', d.id, rtcEvent?.sessionId, rtcEvent?.state],
    queryFn: () => api<{ items: Publication[] }>(`/api/rtc/publications?device_id=${encodeURIComponent(d.id)}`),
    enabled: rtcStatus.data?.enabled === true,
    // WebSocket delivers rtc_state instantly; keep polling light as a fallback only.
    refetchInterval: status === 'waiting' && connection !== 'connected' ? 3000 : status === 'live' ? false : 15000,
  });

  const closeViewer = useCallback(async () => {
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    subscribedPubRef.current = null;
    warmedBootstrapRef.current = null;
    setStreamStats('');
    if (pcRef.current) {
      pcRef.current.close();
      pcRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    if (audioRef.current) audioRef.current.srcObject = null;
    setStatus('idle');
    if (sid) {
      try {
        await api(`/api/rtc/sessions/${encodeURIComponent(sid)}`, {
          method: 'DELETE',
          body: JSON.stringify({ device_id: d.id }),
        });
      } catch { /* best-effort teardown */ }
    }
  }, [d.id]);

  const stopLiveWebRtc = useCallback(async () => {
    await closeViewer();
    if (d.is_online) {
      if (streamMode === 'SCREEN') command.mutate('STOP_SCREEN_SHARE');
      else command.mutate('STOP_LIVE_MEDIA');
    }
  }, [closeViewer, command, d.is_online, streamMode]);

  useEffect(() => () => { void closeViewer(); }, [closeViewer]);

  const subscribeToPublication = useCallback(async (pub: Publication) => {
    if (subscribedPubRef.current === pub.session_id && (status === 'connecting' || status === 'live')) return;
    subscribedPubRef.current = pub.session_id;
    setError('');
    setLiveSnapshots(false);
    setStatus('connecting');
    try {
      // Reuse pre-warmed bootstrap (TURN + subscriber session in 1 request) started when clicking Start.
      const bootPromise = warmedBootstrapRef.current ?? post<BootstrapResult>('/api/rtc/bootstrap', { device_id: d.id });
      warmedBootstrapRef.current = null;
      const boot = await bootPromise;
      sessionIdRef.current = boot.session_id;
      const pc = new RTCPeerConnection({ iceServers: boot.iceServers });
      pcRef.current = pc;
      pc.ontrack = event => {
        // Minimize Chrome/Edge jitter buffer for AnyDesk-like glass-to-glass latency.
        const receiver = event.receiver as RTCRtpReceiver & { playoutDelayHint?: number; jitterBufferTarget?: number };
        try { receiver.playoutDelayHint = 0; } catch { /* unsupported browser */ }
        try { receiver.jitterBufferTarget = 0; } catch { /* unsupported browser */ }
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        if (event.track.kind === 'audio' && audioRef.current) {
          audioRef.current.srcObject = stream;
          void audioRef.current.play().catch(() => {});
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        void video.play().catch(() => {});
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') setStatus('live');
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          setStreamStats('');
          setStatus('idle');
          subscribedPubRef.current = null;
        }
      };
      const sub = await post<SubscribeResult>('/api/rtc/subscribe', {
        device_id: d.id,
        subscriber_session_id: boot.session_id,
        publisher_session_id: pub.session_id,
        track_name: pub.track_name,
      });
      await pc.setRemoteDescription(sub.sessionDescription);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await api(`/api/rtc/sessions/${encodeURIComponent(boot.session_id)}/renegotiate`, {
        method: 'PUT',
        body: JSON.stringify({
          device_id: d.id,
          session_description: { type: 'answer', sdp: pc.localDescription?.sdp ?? answer.sdp ?? '' },
        }),
      });
      setStatus('live');
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Unable to start WebRTC stream';
      setError(msg);
      await closeViewer();
      void publications.refetch();
      setStatus('error');
    }
  }, [closeViewer, d.id, status]);

  const startLiveWebRtc = async () => {
    setError('');
    const targetTrack = streamMode === 'SCREEN' ? 'screen' : streamMode === 'MIC' ? 'mic' : 'camera';
    const pub = publications.data?.items.find(p => p.track_name === targetTrack);
    if (pub) {
      await subscribeToPublication(pub);
      return;
    }
    // Pre-warm subscriber session + TURN in parallel while the phone starts capturing.
    const warm = post<BootstrapResult>('/api/rtc/bootstrap', { device_id: d.id });
    warm.catch(() => { /* handled when subscribe consumes it */ });
    warmedBootstrapRef.current = warm;
    setStatus('waiting');
    if (streamMode === 'SCREEN') {
      command.mutate('START_SCREEN_SHARE');
    } else {
      startMediaCmd.mutate({ kind: streamMode });
    }
  };

  // React to phone rtc_state WebSocket events (auto-subscribe on READY, stop on STOPPED, surface ERROR).
  const expectedTrack = streamMode === 'SCREEN' ? 'screen' : streamMode === 'MIC' ? 'mic' : 'camera';
  useEffect(() => {
    if (!rtcEvent) return;
    if (rtcEvent.state === 'READY' && rtcEvent.sessionId && rtcEvent.trackName && rtcEvent.trackName === expectedTrack && (status === 'waiting' || status === 'idle')) {
      void subscribeToPublication({
        session_id: rtcEvent.sessionId,
        track_name: rtcEvent.trackName,
        expires_at: Date.now() + 30 * 60_000,
      });
    } else if (rtcEvent.state === 'STOPPED' && (!rtcEvent.trackName || rtcEvent.trackName === expectedTrack)) {
      if (status === 'live' || status === 'connecting' || status === 'waiting') {
        void closeViewer();
      }
    } else if (rtcEvent.state === 'ERROR') {
      setError(rtcEvent.error || 'Phone could not start WebRTC stream.');
      void closeViewer();
      setStatus('error');
    }
  }, [rtcEvent, expectedTrack, status, subscribeToPublication, closeViewer]);

  // Also auto-subscribe once a waiting publication shows up from polling.
  useEffect(() => {
    if (status !== 'waiting') return;
    const pub = publications.data?.items.find(p => p.track_name === expectedTrack);
    if (pub) void subscribeToPublication(pub);
  }, [status, expectedTrack, publications.data, subscribeToPublication]);

  // Show real WebRTC FPS & resolution from RTCPeerConnection stats.
  useEffect(() => {
    if (status !== 'live' || !pcRef.current) return;
    let cancelled = false;
    const timer = setInterval(async () => {
      const pc = pcRef.current;
      if (cancelled || !pc) return;
      try {
        const stats = await pc.getStats();
        let fps = 0;
        let w = 0;
        let h = 0;
        stats.forEach(report => {
          if (report.type === 'inbound-rtp' && report.kind === 'video') {
            if (typeof report.framesPerSecond === 'number') fps = Math.round(report.framesPerSecond);
            if (typeof report.frameWidth === 'number') w = report.frameWidth;
            if (typeof report.frameHeight === 'number') h = report.frameHeight;
          }
        });
        if (!cancelled && (w > 0 || fps > 0)) {
          setStreamStats(w > 0 && h > 0 ? `${w}×${h}${fps > 0 ? ` · ${fps} fps` : ''}` : `${fps} fps`);
        }
      } catch { /* ignore transient stats error */ }
    }, 1500);
    return () => { cancelled = true; clearInterval(timer); };
  }, [status]);

  const sendRemote = (payload: Record<string, unknown>, label: string) => {
    const ok = sendEvent({ type: 'remote_input', payload });
    setInputNotice(ok ? `Sent ${label}` : 'WebSocket not connected');
    setTimeout(() => setInputNotice(''), 2000);
    if (ok && !liveSnapshots && status !== 'live') {
      setTimeout(() => command.mutate('CAPTURE_SNAPSHOT'), 550);
    }
  };

  const showTapMarker = (x: number, y: number) => {
    const id = ++markerSeqRef.current;
    setTapMarker({ x, y, id });
    setTimeout(() => {
      setTapMarker(curr => (curr?.id === id ? null : curr));
    }, 260);
  };

  const handlePointerDown = (event: PointerEvent<HTMLElement>) => {
    if (!d.is_online || event.button !== 0) return;
    const pt = mapContainedPoint(event.currentTarget, event.clientX, event.clientY);
    if (!pt || !pt.inside) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointerStartRef.current = { x: pt.x, y: pt.y, clientX: event.clientX, clientY: event.clientY, at: Date.now() };
  };

  const handlePointerUp = (event: PointerEvent<HTMLElement>) => {
    const start = pointerStartRef.current;
    pointerStartRef.current = null;
    if (!start || !d.is_online) return;
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    const end = mapContainedPoint(event.currentTarget, event.clientX, event.clientY);
    if (!end) return;
    const dist = Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY);
    if (dist < 12) {
      showTapMarker(start.x, start.y);
      sendRemote(
        { kind: 'TOUCH', x: start.x, y: start.y },
        `tap (${Math.round(start.x * 100)}%, ${Math.round(start.y * 100)}%)`,
      );
    } else {
      const durationMs = Math.min(1000, Math.max(100, Date.now() - start.at));
      sendRemote(
        { kind: 'SWIPE', x1: start.x, y1: start.y, x2: end.x, y2: end.y, durationMs },
        `swipe (${Math.round(start.x * 100)}→${Math.round(end.x * 100)}%, ${Math.round(start.y * 100)}→${Math.round(end.y * 100)}%)`,
      );
    }
  };

  const rtcEnabled = rtcStatus.data?.enabled === true;
  const rtcActive = status === 'waiting' || status === 'connecting' || status === 'live';
  const hasPub = (publications.data?.items.some(p => p.track_name === expectedTrack)) ?? false;
  const snapshotUrl = `${devicePath(d.id, '/snapshot')}?t=${wsSnapshotTick}-${manualTick}`;
  const statusLabel = status === 'live'
    ? `Live WebRTC${streamStats ? ` · ${streamStats}` : ' · 30 fps'}`
    : status === 'connecting'
      ? 'Connecting WebRTC…'
      : status === 'waiting'
        ? 'Waiting for phone consent…'
        : liveSnapshots
          ? 'Snapshot fallback (2s)'
          : d.is_online
            ? 'Device online'
            : 'Device offline';

  return (
    <>
      <SectionHeading
        eyebrow="MONITOR"
        title="Live view & media"
        description="Stream live screen (30 fps), front/back camera, or microphone over WebRTC."
      />
      <div className="chip-row" style={{ marginBottom: 12 }} role="group" aria-label="Stream source">
        {([
          ['SCREEN', 'Screen', MonitorPlay],
          ['CAM_FRONT', 'Front cam', Video],
          ['CAM_BACK', 'Back cam', Video],
          ['MIC', 'Microphone', Mic],
        ] as const).map(([mode, label, Icon]) => (
          <button
            key={mode}
            className={`chip ${streamMode === mode ? 'active' : ''}`}
            disabled={rtcActive && streamMode !== mode}
            onClick={() => { setError(''); setStreamMode(mode); }}
          >
            <Icon size={13} style={{ display: 'inline', marginRight: 5 }} />{label}
          </button>
        ))}
      </div>
      <audio ref={audioRef} autoPlay playsInline style={{ display: 'none' }} />
      <div className="screen-layout">
        <section className="panel screen-stage">
          {streamMode === 'MIC' && (status === 'live' || status === 'connecting' || status === 'waiting') ? (
            <div className="phone-frame" style={{ gap: 14 }}>
              <Mic size={42} />
              <strong>{status === 'live' ? 'Live microphone audio' : status === 'connecting' ? 'Connecting audio…' : 'Waiting for phone…'}</strong>
              <span>{status === 'live' ? 'Audio is playing from the phone microphone.' : 'Keep this tab open to listen live.'}</span>
            </div>
          ) : status === 'live' || status === 'connecting' ? (
            <div className="phone-frame" style={{ position: 'relative', padding: 0, overflow: 'hidden', width: 'min(340px, 92%)' }}>
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted={streamMode === 'SCREEN'}
                onPointerDown={streamMode === 'SCREEN' ? handlePointerDown : undefined}
                onPointerUp={streamMode === 'SCREEN' ? handlePointerUp : undefined}
                onPointerCancel={() => { pointerStartRef.current = null; }}
                style={{ width: '100%', height: '100%', objectFit: 'contain', cursor: streamMode === 'SCREEN' && d.is_online ? 'crosshair' : 'default', touchAction: 'none', userSelect: 'none' }}
              />
              {tapMarker && (
                <span
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: `${tapMarker.x * 100}%`,
                    top: `${tapMarker.y * 100}%`,
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    border: '2px solid #83c5a4',
                    background: 'rgb(131 197 164 / 28%)',
                    transform: 'translate(-50%, -50%)',
                    pointerEvents: 'none',
                  }}
                />
              )}
              <span
                style={{
                  position: 'absolute',
                  top: 8,
                  left: 8,
                  padding: '3px 7px',
                  borderRadius: 4,
                  background: 'rgb(17 20 18 / 72%)',
                  color: '#f0f2ed',
                  fontSize: 10,
                  fontWeight: 700,
                  pointerEvents: 'none',
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {statusLabel}
              </span>
            </div>
          ) : !snapshotBroken ? (
            <div className="phone-frame" style={{ position: 'relative', padding: 0, overflow: 'hidden', width: 'min(340px, 92%)' }}>
              <img
                src={snapshotUrl}
                alt={`Latest screen from ${d.child_name}`}
                draggable={false}
                onPointerDown={handlePointerDown}
                onPointerUp={handlePointerUp}
                onPointerCancel={() => { pointerStartRef.current = null; }}
                onError={() => setSnapshotBroken(true)}
                style={{ width: '100%', height: '100%', objectFit: 'contain', cursor: d.is_online ? 'crosshair' : 'default', touchAction: 'none', userSelect: 'none' }}
              />
              {tapMarker && (
                <span
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: `${tapMarker.x * 100}%`,
                    top: `${tapMarker.y * 100}%`,
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    border: '2px solid #83c5a4',
                    background: 'rgb(131 197 164 / 28%)',
                    transform: 'translate(-50%, -50%)',
                    pointerEvents: 'none',
                  }}
                />
              )}
            </div>
          ) : (
            <div className="phone-frame">
              <MonitorPlay size={28} />
              <strong>
                {status === 'waiting'
                  ? 'Waiting for phone…'
                  : d.is_online
                    ? 'No live stream yet'
                    : 'Device offline'}
              </strong>
              <span>
                {status === 'waiting'
                  ? 'Approve the screen share prompt on the phone to start 30 fps WebRTC video.'
                  : d.is_online
                    ? 'Start Live WebRTC (30 fps) or capture a snapshot. Enable Accessibility on the phone for touch control.'
                    : 'Open Phone Pully Agent on the device to bring it online.'}
              </span>
            </div>
          )}
        </section>
        <aside className="panel control-rail">
          <span className="section-kicker">LIVE STREAM</span>
          <h2>Screen controls</h2>
          <div className="rail-status">
            <span className={`dot ${d.is_online && connection === 'connected' ? 'good' : ''}`} />
            {statusLabel}
          </div>
          <div style={{ display: 'grid', gap: 8 }}>
            {rtcEnabled ? (
              <button
                className={`button ${rtcActive ? 'destructive' : 'primary'}`}
                disabled={!d.is_online && !rtcActive}
                onClick={() => { void (rtcActive ? stopLiveWebRtc() : startLiveWebRtc()); }}
              >
                {rtcActive
                  ? <><Square size={14} /> Stop {streamMode === 'SCREEN' ? 'screen' : streamMode === 'MIC' ? 'microphone' : 'camera'}</>
                  : <>{streamMode === 'MIC' ? <Mic size={15} /> : streamMode === 'SCREEN' ? <MonitorPlay size={15} /> : <Video size={15} />} {hasPub ? `Join ${streamMode === 'SCREEN' ? 'Screen' : streamMode === 'MIC' ? 'Mic' : 'Camera'}` : `Start ${streamMode === 'SCREEN' ? 'Live Screen (30 fps)' : streamMode === 'MIC' ? 'Live Mic' : streamMode === 'CAM_FRONT' ? 'Front Camera' : 'Back Camera'}`}</>}
              </button>
            ) : (
              <p className="inline-note" style={{ margin: '0 0 2px', color: 'var(--muted)' }}>
                WebRTC is disabled on this Worker (set <code>RTC_EXPERIMENTAL=true</code> + Realtime secrets). Using snapshot fallback.
              </p>
            )}
            <button
              className={`button ${liveSnapshots ? 'destructive' : rtcEnabled ? 'secondary' : 'primary'}`}
              disabled={(!d.is_online && !liveSnapshots) || status === 'live'}
              onClick={() => setLiveSnapshots(v => !v)}
            >
              {liveSnapshots ? <><Square size={14} /> Stop snapshot loop</> : <><Camera size={14} /> Snapshot loop (2s)</>}
            </button>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
              <button className="button secondary" disabled={!d.is_online || command.isPending} onClick={() => command.mutate('CAPTURE_SNAPSHOT')}>
                <Camera size={14} /> Snapshot
              </button>
              <button className="button secondary" onClick={() => { setSnapshotBroken(false); setManualTick(t => t + 1); }}>
                <RefreshCw size={14} /> Refresh
              </button>
            </div>
          </div>
          {error && <p className="inline-note error-text" role="alert" style={{ marginLeft: 0, marginRight: 0 }}>{error}</p>}
          {lastCommandAck?.status === 'FAILED' && lastCommandAck.error && (
            <p className="inline-note error-text" role="alert" style={{ marginLeft: 0, marginRight: 0 }}>
              Device error: {lastCommandAck.error}
            </p>
          )}

          <div style={{ borderTop: '1px solid var(--border)', marginTop: 18, paddingTop: 14 }}>
            <span className="section-kicker">SWIPE & SCROLL</span>
            <p style={{ marginTop: 4, fontSize: 10 }}>Tip: tap or drag directly on the phone frame above.</p>
            <div className="action-grid" style={{ padding: 0, marginTop: 8 }}>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'SWIPE', x1: 0.5, y1: 0.72, x2: 0.5, y2: 0.25, durationMs: 320 }, 'Scroll down')}>
                <ArrowDown size={15} /> <span><strong>Down</strong></span>
              </button>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'SWIPE', x1: 0.5, y1: 0.28, x2: 0.5, y2: 0.75, durationMs: 320 }, 'Scroll up')}>
                <ArrowUp size={15} /> <span><strong>Up</strong></span>
              </button>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'SWIPE', x1: 0.8, y1: 0.5, x2: 0.2, y2: 0.5, durationMs: 260 }, 'Swipe left')}>
                <ArrowLeft size={15} /> <span><strong>Swipe L</strong></span>
              </button>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'SWIPE', x1: 0.2, y1: 0.5, x2: 0.8, y2: 0.5, durationMs: 260 }, 'Swipe right')}>
                <ArrowRight size={15} /> <span><strong>Swipe R</strong></span>
              </button>
            </div>
          </div>

          <div style={{ borderTop: '1px solid var(--border)', marginTop: 16, paddingTop: 14 }}>
            <span className="section-kicker">NAVIGATION & ACTIONS</span>
            <div className="action-grid" style={{ padding: 0, marginTop: 8 }}>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'NAV', action: 'BACK' }, 'Back')}>
                <ArrowLeft size={15} /> <span><strong>Back</strong></span>
              </button>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'NAV', action: 'HOME' }, 'Home')}>
                <Home size={15} /> <span><strong>Home</strong></span>
              </button>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'NAV', action: 'RECENTS' }, 'Recents')}>
                <Layers size={15} /> <span><strong>Recents</strong></span>
              </button>
              <button disabled={!d.is_online || connection !== 'connected'} onClick={() => sendRemote({ kind: 'NAV', action: 'NOTIFICATIONS' }, 'Shade')}>
                <Bell size={15} /> <span><strong>Shade</strong></span>
              </button>
              <button disabled={!d.is_online} onClick={() => command.mutate('LOCK_DEVICE')}>
                <LockKeyhole size={15} /> <span><strong>Lock</strong></span>
              </button>
              <button disabled={!d.is_online} onClick={() => command.mutate('UNLOCK_DEVICE')}>
                <UnlockKeyhole size={15} /> <span><strong>Unlock</strong></span>
              </button>
            </div>
            <button className="button secondary" style={{ marginTop: 8 }} disabled={!d.is_online} onClick={() => command.mutate('TRIGGER_ALARM')}>
              <BellRing size={14} /> Ring alarm
            </button>
            <form
              style={{ display: 'flex', gap: 6, marginTop: 12 }}
              onSubmit={e => {
                e.preventDefault();
                if (!text.trim()) return;
                sendRemote({ kind: 'TYPE', text: text.trim() }, 'text');
                setText('');
              }}
            >
              <input
                aria-label="Send text to focused field"
                placeholder="Type into phone..."
                value={text}
                maxLength={500}
                onChange={e => setText(e.target.value)}
                style={{ flex: 1, minWidth: 0, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--surface)', padding: '0 10px', minHeight: 35, fontSize: 11 }}
              />
              <button className="button secondary" type="submit" disabled={!text.trim() || !d.is_online || connection !== 'connected'} aria-label="Send text">
                <Send size={14} />
              </button>
            </form>
            {inputNotice && <p className="inline-note success-text" role="status" style={{ marginLeft: 0, marginRight: 0 }}>{inputNotice}</p>}
          </div>
        </aside>
      </div>
    </>
  );
}
