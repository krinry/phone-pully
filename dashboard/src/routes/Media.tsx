import { useEffect, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, ExternalLink, Film, ImageOff, Images, LoaderCircle, Play, X } from 'lucide-react';
import { api, devicePath, formatDate, post, type Media as MediaItem, type Page } from '../lib/api';
import { useDevice } from '../lib/device';
import { DeviceGate, Empty, ErrorState, Loading } from '../components/States';
import { SectionHeading } from '../components/Shell';

function urlPath(deviceId: string, source: string, variant: 'thumb' | 'full', download = false) {
  return devicePath(deviceId, `/media/${encodeURIComponent(source)}/url?variant=${variant}${download ? '&download=1' : ''}`);
}
export function Media() { return <DeviceGate><MediaContent /></DeviceGate>; }
function MediaContent() {
  const { device } = useDevice(); const d = device!;
  const [type, setType] = useState(''); const [selected, setSelected] = useState<MediaItem>(); const dialog = useRef<HTMLDialogElement>(null);
  const query = useInfiniteQuery({
    queryKey: ['media', d.id, type],
    initialPageParam: '',
    queryFn: ({ pageParam }) => api<Page<MediaItem>>(devicePath(d.id, `/media?limit=40${type ? `&type=${type}` : ''}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`)),
    getNextPageParam: page => page.next_cursor ?? undefined,
  });
  const items = query.data?.pages.flatMap(page => page.items) ?? [];
  const activeItem = selected ? items.find(i => i.source_id === selected.source_id) ?? selected : undefined;
  return <>
    <SectionHeading eyebrow="ACTIVITY" title="Media" description="Photos and videos synced from the selected device. Originals stream directly from R2." />
    <section className="panel data-panel">
      <div className="data-toolbar">
        <div><h2>Media library</h2><p>Thumbnails load automatically; tap any item to view, play video, or download the original.</p></div>
        <div className="tabs" role="group" aria-label="Media type">
          {[['', 'All'], ['IMAGE', 'Photos'], ['VIDEO', 'Videos']].map(([value, label]) => (
            <button key={value} className={value === type ? 'selected' : ''} onClick={() => setType(value)}>{label}</button>
          ))}
        </div>
      </div>
      {query.isLoading ? <Loading text="Loading media…" /> : query.error ? <ErrorState error={query.error} retry={() => { void query.refetch(); }} /> : !items.length ? <Empty title="No media synced yet" detail="Media will appear after the device syncs its library." /> : (
        <div className="media-grid">
          {items.map(item => (
            <button className="media-card" key={item.source_id} onClick={() => { setSelected(item); dialog.current?.showModal(); }}>
              <Thumbnail item={item} deviceId={d.id} />
              <span className="media-caption"><strong>{item.title}</strong><small>{formatDate(item.captured_at)} · {(item.size_bytes / 1024 / 1024).toFixed(1)} MiB</small></span>
            </button>
          ))}
        </div>
      )}
      {query.hasNextPage && <div className="load-more"><button className="button secondary" disabled={query.isFetchingNextPage} onClick={() => { void query.fetchNextPage(); }}>{query.isFetchingNextPage ? 'Loading…' : 'Load more'}</button></div>}
    </section>
    <dialog ref={dialog} className="media-dialog" onClose={() => setSelected(undefined)}>
      {activeItem && <MediaDetail item={activeItem} deviceId={d.id} deviceOnline={!!d.is_online} close={() => dialog.current?.close()} />}
    </dialog>
  </>;
}
function Thumbnail({ item, deviceId }: { item: MediaItem; deviceId: string }) {
  const thumb = useQuery({ queryKey: ['thumb', deviceId, item.source_id], queryFn: () => api<{ url: string }>(urlPath(deviceId, item.source_id, 'thumb')), enabled: !!item.has_thumb, staleTime: 180000 });
  return (
    <span className="media-image">
      {thumb.data ? <img src={thumb.data.url} alt="" loading="lazy" /> : (
        <span className="media-no-image">
          {thumb.error ? <ImageOff size={22} /> : <Images size={22} />}
          <small>{item.has_thumb ? (thumb.error ? 'Unavailable' : 'Loading…') : 'Pending sync'}</small>
        </span>
      )}
      {item.media_type === 'VIDEO' && <span className="video-badge"><Film size={13} /> {item.has_full ? 'Ready' : 'Video'}</span>}
    </span>
  );
}
function MediaDetail({ item, deviceId, deviceOnline, close }: { item: MediaItem; deviceId: string; deviceOnline: boolean; close: () => void }) {
  const client = useQueryClient();
  const [waiting, setWaiting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const thumb = useQuery({ queryKey: ['thumb', deviceId, item.source_id], queryFn: () => api<{ url: string }>(urlPath(deviceId, item.source_id, 'thumb')), enabled: !!item.has_thumb, staleTime: 180000 });
  const original = useQuery({
    queryKey: ['original', deviceId, item.source_id],
    queryFn: () => api<{ url: string }>(urlPath(deviceId, item.source_id, 'full')),
    enabled: !!item.has_full || waiting,
    retry: false,
    refetchInterval: query => (waiting && !query.state.data ? 2500 : false),
    staleTime: 120000,
  });
  useEffect(() => {
    if (original.data && waiting) {
      setWaiting(false);
      void client.invalidateQueries({ queryKey: ['media', deviceId] });
    }
  }, [original.data, waiting, client, deviceId]);
  const request = useMutation({
    mutationFn: () => post(devicePath(deviceId, `/media/${encodeURIComponent(item.source_id)}/request-original`), {}),
    onSuccess: () => { setWaiting(true); },
  });
  const handleDownload = async () => {
    setDownloading(true);
    try {
      const res = await api<{ url: string }>(urlPath(deviceId, item.source_id, 'full', true));
      const a = document.createElement('a');
      a.href = res.url;
      a.download = item.title || item.source_id;
      a.rel = 'noopener noreferrer';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      setDownloading(false);
    }
  };
  const hasOriginalUrl = !!original.data?.url;
  return (
    <div className="media-view">
      <div className="media-view-head">
        <div><h2>{item.title}</h2><p>{item.media_type} · {formatDate(item.captured_at)} · {(item.size_bytes / 1024 / 1024).toFixed(1)} MiB</p></div>
        <button className="icon-button" aria-label="Close viewer" onClick={close}><X size={20} /></button>
      </div>
      <div className="media-stage">
        {hasOriginalUrl && item.media_type === 'VIDEO' ? (
          <video
            src={original.data!.url}
            poster={thumb.data?.url}
            controls
            autoPlay
            playsInline
            style={{ width: '100%', height: '100%', maxHeight: '55vh', objectFit: 'contain', background: '#000' }}
          />
        ) : hasOriginalUrl ? (
          <img src={original.data!.url} alt={item.title} style={{ maxWidth: '100%', maxHeight: '55vh', objectFit: 'contain' }} />
        ) : thumb.data ? (
          <img src={thumb.data.url} alt={`Thumbnail of ${item.title}`} />
        ) : (
          <div className="media-stage-empty"><ImageOff size={26} /><span>Thumbnail unavailable</span></div>
        )}
      </div>
      <div className="media-view-footer" style={{ display: 'grid', gap: 10 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {hasOriginalUrl ? (
            <>
              <button className="button primary" disabled={downloading} onClick={() => { void handleDownload(); }}>
                <ArrowDownToLine size={16} /> {downloading ? 'Preparing…' : 'Download original'}
              </button>
              <a className="button secondary" href={original.data!.url} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={15} /> Open in tab
              </a>
            </>
          ) : (
            <button
              className="button primary"
              disabled={request.isPending || waiting || item.size_bytes > 50 * 1024 * 1024}
              onClick={() => request.mutate()}
            >
              {waiting ? <LoaderCircle size={15} /> : item.media_type === 'VIDEO' ? <Play size={15} /> : <ArrowDownToLine size={16} />}
              {waiting ? 'Waiting for phone upload…' : request.isPending ? 'Requesting…' : item.media_type === 'VIDEO' ? 'Load & play video' : 'Load full photo'}
            </button>
          )}
        </div>
        {waiting && (
          <p role="status">
            {deviceOnline
              ? `Requested ${(item.size_bytes / 1024 / 1024).toFixed(1)} MiB from device. Playback and download will appear automatically once uploaded.`
              : 'Device is currently offline. Upload will start automatically when the phone reconnects.'}
          </p>
        )}
        {request.isError && <p className="error-text" role="alert">{request.error.message}</p>}
        {item.size_bytes > 50 * 1024 * 1024 && !hasOriginalUrl && <p>Original exceeds the 50 MiB upload limit.</p>}
      </div>
    </div>
  );
}
