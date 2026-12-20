import { useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Bell, Instagram, MessageCircle, Reply, Search, Send, Trash2 } from 'lucide-react';
import { api, clockTime, dayLabel, devicePath, type Message, type Page } from '../lib/api';
import { useCommandWithPayload } from '../lib/command';
import { useDevice } from '../lib/device';
import { DeviceGate, Empty, ErrorState, Loading } from '../components/States';

type ChannelFilter = 'NOTIFICATIONS' | 'WHATSAPP' | 'INSTAGRAM' | 'NOTIFICATION';

const channelMeta: Record<string, { label: string; cls: string }> = {
  WHATSAPP: { label: 'WhatsApp', cls: 'notif-wa' },
  INSTAGRAM: { label: 'Instagram', cls: 'notif-ig' },
  NOTIFICATION: { label: 'App', cls: 'notif-app' },
};

type GroupedNotification = Message & { count: number; day: string };

function appIcon(channel: string) {
  if (channel === 'WHATSAPP') return <MessageCircle size={15} />;
  if (channel === 'INSTAGRAM') return <Instagram size={15} />;
  return <Bell size={15} />;
}

export function Notifications() {
  return (
    <DeviceGate>
      <NotificationsContent />
    </DeviceGate>
  );
}

function NotificationsContent() {
  const { device } = useDevice();
  const d = device!;
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<ChannelFilter>('NOTIFICATIONS');
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [replyOpen, setReplyOpen] = useState<string | null>(null);
  const [replyText, setReplyText] = useState('');
  const [replyNotice, setReplyNotice] = useState('');
  const confirmDialog = useRef<HTMLDialogElement>(null);
  const replyCmd = useCommandWithPayload<{ source_id: string; text: string }>(d.id, 'REPLY_NOTIFICATION');

  const query = useInfiniteQuery({
    queryKey: ['notifications', d.id, filter],
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api<Page<Message>>(
        devicePath(
          d.id,
          `/messages?limit=100&channel=${encodeURIComponent(filter)}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`
        )
      ),
    getNextPageParam: page => page.next_cursor ?? undefined,
  });

  const clearAll = useMutation({
    mutationFn: () => api<{ deleted: number }>(devicePath(d.id, '/notifications'), { method: 'DELETE' }),
    onSuccess: () => {
      confirmDialog.current?.close();
      void queryClient.invalidateQueries({ queryKey: ['notifications', d.id] });
    },
  });

  const sections = useMemo(() => {
    const raw = query.data?.pages.flatMap(p => p.items) ?? [];
    const needle = search.trim().toLowerCase();
    const deduped: GroupedNotification[] = [];
    const seen = new Map<string, GroupedNotification>();

    for (const item of raw) {
      if (needle && !`${item.sender} ${item.body} ${item.channel}`.toLowerCase().includes(needle)) continue;
      const day = dayLabel(item.occurred_at);
      const key = `${day}|${item.channel}|${item.sender.trim()}|${item.body.trim()}`;
      const prev = seen.get(key);
      if (prev) {
        prev.count += 1;
        if (item.occurred_at > prev.occurred_at) {
          prev.occurred_at = item.occurred_at;
          prev.source_id = item.source_id;
          prev.can_reply = Math.max(prev.can_reply ?? 0, item.can_reply ?? 0);
        }
      } else {
        const entry: GroupedNotification = { ...item, count: 1, day };
        seen.set(key, entry);
        deduped.push(entry);
      }
    }

    const byDay: { day: string; items: GroupedNotification[] }[] = [];
    for (const item of deduped) {
      const last = byDay[byDay.length - 1];
      if (last && last.day === item.day) last.items.push(item);
      else byDay.push({ day: item.day, items: [item] });
    }
    return byDay;
  }, [query.data, search]);

  const totalCount = useMemo(() => sections.reduce((sum, s) => sum + s.items.length, 0), [sections]);

  return (
    <div className="phone-view">
      <div className="clean-head">
        <div>
          <h1>Notifications</h1>
          <p>App alerts from WhatsApp, Instagram, and other apps</p>
        </div>
        {totalCount > 0 && (
          <button
            className="button secondary"
            onClick={() => {
              clearAll.reset();
              confirmDialog.current?.showModal();
            }}
          >
            <Trash2 size={14} /> Clear all
          </button>
        )}
      </div>

      <section className="panel shade-panel">
        <div className="shade-toolbar">
          <div className="chip-row" role="group" aria-label="Filter notifications by app">
            {(
              [
                ['NOTIFICATIONS', 'All'],
                ['WHATSAPP', 'WhatsApp'],
                ['INSTAGRAM', 'Instagram'],
                ['NOTIFICATION', 'Other'],
              ] as [ChannelFilter, string][]
            ).map(([value, label]) => (
              <button
                key={value}
                className={`chip ${filter === value ? 'active' : ''}`}
                onClick={() => setFilter(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="search-field">
            <Search size={15} />
            <input
              aria-label="Search notifications"
              placeholder="Search"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>
        </div>

        {replyNotice && (
          <p className="inline-note success-text" role="status" style={{ padding: '0 16px 8px', margin: 0 }}>
            {replyNotice}
          </p>
        )}

        {query.isLoading ? (
          <Loading text="Loading notifications…" />
        ) : query.error ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : !sections.length ? (
          <Empty
            title={search ? 'No matching notifications' : 'No notifications'}
            detail={
              search
                ? 'Try a different keyword or filter.'
                : 'Enable Notification Access on the phone to see app alerts here.'
            }
          />
        ) : (
          <div className="shade-list">
            {sections.map(section => (
              <div className="shade-day" key={section.day}>
                <div className="shade-day-label">{section.day}</div>
                {section.items.map(n => {
                  const meta = channelMeta[n.channel] ?? channelMeta.NOTIFICATION;
                  const isOpen = !!expanded[n.source_id];
                  const hasLongBody = n.body.length > 140 || n.body.includes('\n');
                  const isReplying = replyOpen === n.source_id;
                  return (
                    <div key={n.source_id} className="shade-card">
                      <span className={`shade-app-icon ${meta.cls}`}>{appIcon(n.channel)}</span>
                      <div className="shade-content">
                        <div className="shade-meta">
                          <span className="shade-app-name">{meta.label}</span>
                          {n.count > 1 && <span className="shade-dup">×{n.count}</span>}
                          <span className="shade-time">{clockTime(n.occurred_at)}</span>
                        </div>
                        <button
                          type="button"
                          className="shade-text-btn"
                          onClick={() =>
                            hasLongBody && setExpanded(prev => ({ ...prev, [n.source_id]: !prev[n.source_id] }))
                          }
                        >
                          <strong className="shade-title">{n.sender}</strong>
                          {n.body && (
                            <span className={`shade-body ${isOpen ? 'expanded' : ''}`}>{n.body}</span>
                          )}
                        </button>
                        {!!n.can_reply && (
                          <div className="shade-actions">
                            {!isReplying ? (
                              <button
                                type="button"
                                className="reply-chip"
                                disabled={!d.is_online}
                                onClick={() => {
                                  setReplyOpen(n.source_id);
                                  setReplyText('');
                                  setReplyNotice('');
                                }}
                              >
                                <Reply size={12} /> Reply
                              </button>
                            ) : (
                              <form
                                className="shade-reply-form"
                                onSubmit={e => {
                                  e.preventDefault();
                                  if (!replyText.trim()) return;
                                  replyCmd.mutate(
                                    { source_id: n.source_id, text: replyText.trim() },
                                    {
                                      onSuccess: () => {
                                        setReplyOpen(null);
                                        setReplyText('');
                                        setReplyNotice(`Reply queued for ${n.sender}.`);
                                        setTimeout(() => setReplyNotice(''), 3000);
                                      },
                                    }
                                  );
                                }}
                              >
                                <input
                                  autoFocus
                                  aria-label={`Reply to ${n.sender}`}
                                  placeholder={`Reply to ${n.sender}…`}
                                  value={replyText}
                                  maxLength={1000}
                                  onChange={e => setReplyText(e.target.value)}
                                />
                                <button
                                  type="submit"
                                  className="button primary"
                                  style={{ minHeight: 32, padding: '0 10px' }}
                                  disabled={replyCmd.isPending || !replyText.trim()}
                                >
                                  <Send size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="button secondary"
                                  style={{ minHeight: 32, padding: '0 10px' }}
                                  onClick={() => setReplyOpen(null)}
                                >
                                  Cancel
                                </button>
                              </form>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}

        {query.hasNextPage && (
          <div className="load-more">
            <button
              className="button secondary"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              {query.isFetchingNextPage ? 'Loading…' : 'Load older'}
            </button>
          </div>
        )}
      </section>

      <dialog className="confirm-dialog" ref={confirmDialog}>
        <div className="confirm-content">
          <div className="confirm-icon">
            <Trash2 size={18} />
          </div>
          <h2>Clear synced notifications?</h2>
          <p>
            This removes all WhatsApp, Instagram, and app notification records from the dashboard. SMS messages are kept untouched.
          </p>
          {clearAll.isError && (
            <p className="error-text" role="alert">
              {clearAll.error.message}
            </p>
          )}
          <div className="dialog-actions">
            <button className="button secondary" onClick={() => confirmDialog.current?.close()}>
              Cancel
            </button>
            <button
              className="button destructive"
              disabled={clearAll.isPending}
              onClick={() => clearAll.mutate()}
            >
              {clearAll.isPending ? 'Clearing…' : 'Clear all'}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
