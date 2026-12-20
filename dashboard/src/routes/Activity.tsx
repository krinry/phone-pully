import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import {
  ArrowDownLeft,
  ArrowLeft,
  ArrowUpRight,
  MessageSquareText,
  Phone,
  PhoneMissed,
  Plus,
  Search,
  Send,
  Star,
} from 'lucide-react';
import {
  api,
  clockTime,
  dayLabel,
  devicePath,
  formatDuration,
  normalizePhoneKey,
  shortTime,
  type Call,
  type Contact,
  type Message,
  type Page,
} from '../lib/api';
import { useDevice } from '../lib/device';
import { useSendSms } from '../lib/command';
import { DeviceGate, Empty, ErrorState, Loading } from '../components/States';

type SimCard = {
  sub_id: number;
  slot_index: number;
  display_name: string | null;
  carrier_name: string | null;
  phone_number: string | null;
};

type ParsedSms = Message & { isSent: boolean; peer: string; peerKey: string };
type SmsThread = {
  peerKey: string;
  address: string;
  displayName: string;
  lastMessage: ParsedSms;
  messages: ParsedSms[];
};

function parseSms(m: Message): ParsedSms {
  const sentMatch = m.sender.match(/^Me\s*(?:➔|->|→)\s*(.+)$/);
  const isSent = !!sentMatch;
  const peer = (sentMatch ? sentMatch[1] : m.sender).trim() || 'Unknown';
  return { ...m, isSent, peer, peerKey: normalizePhoneKey(peer) };
}

function useFeed<T>(stream: 'calls' | 'messages' | 'contacts', filter = '', limit = 50) {
  const { device } = useDevice();
  return useInfiniteQuery({
    queryKey: [stream, device?.id, filter, limit],
    enabled: !!device,
    initialPageParam: '',
    queryFn: ({ pageParam }) =>
      api<Page<T>>(
        devicePath(
          device!.id,
          `/${stream}?limit=${limit}${filter}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`
        )
      ),
    getNextPageParam: page => page.next_cursor ?? undefined,
  });
}

function LoadMore({ more, loading, load }: { more: boolean; loading: boolean; load: () => void }) {
  return more ? (
    <div className="load-more">
      <button className="button secondary" disabled={loading} onClick={load}>
        {loading ? 'Loading…' : 'Load older'}
      </button>
    </div>
  ) : null;
}

export function Calls() {
  return (
    <DeviceGate>
      <CallsContent />
    </DeviceGate>
  );
}

function CallsContent() {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'ALL' | 'MISSED'>('ALL');
  const query = useFeed<Call>('calls', filter === 'MISSED' ? '&type=MISSED' : '', 100);
  const calls = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (query.data?.pages.flatMap(page => page.items) ?? []).filter(
      item => !q || `${item.contact_name ?? ''} ${item.number}`.toLowerCase().includes(q)
    );
  }, [query.data, search]);

  return (
    <div className="phone-view">
      <div className="clean-head">
        <div>
          <h1>Call logs</h1>
          <p>Recent calls on the phone</p>
        </div>
      </div>

      <section className="panel shade-panel">
        <div className="shade-toolbar">
          <div className="chip-row" role="group" aria-label="Filter calls">
            <button className={`chip ${filter === 'ALL' ? 'active' : ''}`} onClick={() => setFilter('ALL')}>
              All
            </button>
            <button className={`chip ${filter === 'MISSED' ? 'active' : ''}`} onClick={() => setFilter('MISSED')}>
              Missed
            </button>
          </div>
          <div className="search-field">
            <Search size={15} />
            <input
              aria-label="Search calls"
              placeholder="Search name or number"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>
        </div>

        {query.isLoading ? (
          <Loading text="Loading calls…" />
        ) : query.error ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : !calls.length ? (
          <Empty
            title={search || filter === 'MISSED' ? 'No matching calls' : 'No calls synced yet'}
            detail={search ? 'Try another search term.' : 'Calls appear here once the phone syncs.'}
          />
        ) : (
          <div className="phone-list">
            {calls.map(c => {
              const label = c.contact_name && c.contact_name !== c.number ? c.contact_name : c.number;
              const isMissed = c.call_type === 'MISSED';
              return (
                <div className="phone-list-row" key={c.source_id}>
                  <span className={`message-avatar ${isMissed ? 'avatar-danger' : ''}`}>
                    {label.slice(0, 1).toUpperCase() || '#'}
                  </span>
                  <div className="phone-row-main">
                    <strong className={isMissed ? 'error-text' : ''}>{label}</strong>
                    <small className="phone-row-sub">
                      {isMissed ? (
                        <PhoneMissed size={13} className="error-text" />
                      ) : c.call_type === 'OUTGOING' ? (
                        <ArrowUpRight size={13} />
                      ) : (
                        <ArrowDownLeft size={13} />
                      )}
                      <span>
                        {c.call_type.charAt(0) + c.call_type.slice(1).toLowerCase()}
                        {!isMissed && c.duration_sec > 0 ? ` · ${formatDuration(c.duration_sec)}` : ''}
                      </span>
                    </small>
                  </div>
                  <div className="phone-row-end">
                    <span className="row-time">{shortTime(c.occurred_at)}</span>
                    <a
                      className="icon-button"
                      href={`tel:${encodeURIComponent(c.number)}`}
                      aria-label={`Call ${label}`}
                      title={`Call ${c.number}`}
                    >
                      <Phone size={15} />
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <LoadMore
          more={!!query.hasNextPage}
          loading={query.isFetchingNextPage}
          load={() => void query.fetchNextPage()}
        />
      </section>
    </div>
  );
}

export function Messages() {
  return (
    <DeviceGate>
      <MessagesContent />
    </DeviceGate>
  );
}

function MessagesContent() {
  const { device } = useDevice();
  const d = device!;
  const [search, setSearch] = useState('');
  const [selectedKey, setSelectedKey] = useState('');
  const [composingNew, setComposingNew] = useState(false);
  const [newRecipient, setNewRecipient] = useState('');
  const [body, setBody] = useState('');
  const [subId, setSubId] = useState(-1);
  const endRef = useRef<HTMLDivElement>(null);

  // Check if navigated from Contacts with ?to=number
  useEffect(() => {
    const to = new URLSearchParams(window.location.search).get('to');
    if (to) {
      setNewRecipient(to);
      setComposingNew(true);
    }
  }, []);

  // Strictly SMS only — WhatsApp/Instagram/other alerts live in /notifications
  const query = useFeed<Message>('messages', '&channel=SMS', 100);
  const contactsQuery = useQuery({
    queryKey: ['contacts-lookup', d.id],
    queryFn: () => api<Page<Contact>>(devicePath(d.id, '/contacts?limit=100')),
    staleTime: 60000,
  });
  const detail = useQuery({
    queryKey: ['device-detail', d.id],
    queryFn: () => api<{ sims: SimCard[] }>(devicePath(d.id)),
  });
  const sendSms = useSendSms(d.id);
  const sims = detail.data?.sims ?? [];

  const contactMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of contactsQuery.data?.items ?? []) {
      const key = normalizePhoneKey(c.phone);
      if (key && c.name) map.set(key, c.name);
    }
    return map;
  }, [contactsQuery.data]);

  const threads = useMemo(() => {
    const raw = query.data?.pages.flatMap(page => page.items) ?? [];
    const grouped = new Map<string, SmsThread>();
    for (const m of raw) {
      const parsed = parseSms(m);
      let thread = grouped.get(parsed.peerKey);
      if (!thread) {
        const displayName = contactMap.get(parsed.peerKey) || parsed.peer;
        thread = {
          peerKey: parsed.peerKey,
          address: parsed.peer,
          displayName,
          lastMessage: parsed,
          messages: [],
        };
        grouped.set(parsed.peerKey, thread);
      }
      thread.messages.push(parsed);
      if (parsed.occurred_at > thread.lastMessage.occurred_at) {
        thread.lastMessage = parsed;
      }
    }
    const list = Array.from(grouped.values()).sort(
      (a, b) => b.lastMessage.occurred_at - a.lastMessage.occurred_at
    );
    for (const t of list) {
      t.messages.sort((a, b) => a.occurred_at - b.occurred_at);
    }
    const q = search.trim().toLowerCase();
    return q
      ? list.filter(
          t =>
            t.displayName.toLowerCase().includes(q) ||
            t.address.toLowerCase().includes(q) ||
            t.lastMessage.body.toLowerCase().includes(q)
        )
      : list;
  }, [query.data, contactMap, search]);

  const activeThread = composingNew
    ? undefined
    : threads.find(t => t.peerKey === selectedKey) ?? undefined;
  const recipient = composingNew ? newRecipient.trim() : activeThread?.address ?? '';
  const mobileThreadOpen = composingNew || !!activeThread;

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [activeThread?.peerKey, activeThread?.messages.length]);

  const handleSend = (e: React.FormEvent) => {
    e.preventDefault();
    if (!recipient || !body.trim()) return;
    sendSms.mutate(
      { recipient, message: body.trim(), subId },
      { onSuccess: () => setBody('') }
    );
  };

  return (
    <div className="phone-view">
      <div className="clean-head">
        <div>
          <h1>Messages</h1>
          <p>
            SMS conversations only ·{' '}
            <Link to="/notifications" className="text-link">
              View app notifications
            </Link>
          </p>
        </div>
        <button
          className="button primary"
          onClick={() => {
            setComposingNew(true);
            setSelectedKey('');
            setNewRecipient('');
          }}
        >
          <Plus size={15} /> New chat
        </button>
      </div>

      <section className={`panel chat-shell ${mobileThreadOpen ? 'thread-open' : ''}`}>
        <aside className="chat-sidebar">
          <div className="chat-search">
            <div className="search-field full">
              <Search size={15} />
              <input
                aria-label="Search SMS conversations"
                placeholder="Search messages"
                value={search}
                onChange={e => setSearch(e.target.value)}
              />
            </div>
          </div>

          {query.isLoading ? (
            <Loading text="Loading SMS…" />
          ) : query.error ? (
            <ErrorState error={query.error} retry={() => void query.refetch()} />
          ) : !threads.length ? (
            <Empty
              title={search ? 'No matching chats' : 'No SMS yet'}
              detail={search ? 'Try another search.' : 'SMS messages synced from the phone appear here.'}
            />
          ) : (
            <div className="thread-list">
              {threads.map(t => (
                <button
                  key={t.peerKey}
                  type="button"
                  className={`thread-row ${!composingNew && activeThread?.peerKey === t.peerKey ? 'selected' : ''}`}
                  onClick={() => {
                    setComposingNew(false);
                    setSelectedKey(t.peerKey);
                  }}
                >
                  <span className="message-avatar">{t.displayName.slice(0, 1).toUpperCase() || '#'}</span>
                  <span className="thread-preview">
                    <span className="thread-top">
                      <strong>{t.displayName}</strong>
                      <small>{shortTime(t.lastMessage.occurred_at)}</small>
                    </span>
                    <span className="thread-snippet">
                      {t.lastMessage.isSent ? 'You: ' : ''}
                      {t.lastMessage.body}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
          <LoadMore
            more={!!query.hasNextPage}
            loading={query.isFetchingNextPage}
            load={() => void query.fetchNextPage()}
          />
        </aside>

        <div className="chat-pane">
          {composingNew ? (
            <>
              <div className="chat-head">
                <button
                  type="button"
                  className="icon-button mobile-back"
                  aria-label="Back to conversations"
                  onClick={() => setComposingNew(false)}
                >
                  <ArrowLeft size={18} />
                </button>
                <div className="chat-new-to">
                  <span>To</span>
                  <input
                    autoFocus
                    aria-label="Recipient phone number"
                    placeholder="Enter phone number"
                    value={newRecipient}
                    onChange={e => setNewRecipient(e.target.value)}
                    maxLength={40}
                  />
                </div>
              </div>
              <div className="chat-empty">
                <MessageSquareText size={24} />
                <strong>New SMS</strong>
                <span>Sent from {d.child_name}’s phone using the selected SIM.</span>
              </div>
            </>
          ) : activeThread ? (
            <>
              <div className="chat-head">
                <button
                  type="button"
                  className="icon-button mobile-back"
                  aria-label="Back to conversations"
                  onClick={() => setSelectedKey('')}
                >
                  <ArrowLeft size={18} />
                </button>
                <span className="message-avatar">
                  {activeThread.displayName.slice(0, 1).toUpperCase() || '#'}
                </span>
                <div className="chat-head-copy">
                  <strong>{activeThread.displayName}</strong>
                  {activeThread.displayName !== activeThread.address && (
                    <small>{activeThread.address}</small>
                  )}
                </div>
                <a
                  className="icon-button"
                  style={{ marginLeft: 'auto' }}
                  href={`tel:${encodeURIComponent(activeThread.address)}`}
                  aria-label={`Call ${activeThread.displayName}`}
                >
                  <Phone size={16} />
                </a>
              </div>

              <div className="chat-messages">
                {activeThread.messages.map((m, idx) => {
                  const prev = activeThread.messages[idx - 1];
                  const showDay = !prev || dayLabel(prev.occurred_at) !== dayLabel(m.occurred_at);
                  return (
                    <div key={m.source_id} className="chat-msg-block">
                      {showDay && <div className="chat-day-chip">{dayLabel(m.occurred_at)}</div>}
                      <div className={`bubble-row ${m.isSent ? 'sent' : 'received'}`}>
                        <div className={`bubble ${m.isSent ? 'bubble-sent' : 'bubble-received'}`}>
                          <span className="bubble-text">{m.body}</span>
                          <span className="bubble-time">{clockTime(m.occurred_at)}</span>
                        </div>
                      </div>
                    </div>
                  );
                })}
                <div ref={endRef} />
              </div>
            </>
          ) : (
            <div className="chat-empty">
              <MessageSquareText size={26} />
              <strong>Select a conversation</strong>
              <span>Choose an SMS thread or start a new chat.</span>
            </div>
          )}

          {(activeThread || composingNew) && (
            <form className="chat-composer" onSubmit={handleSend}>
              {sims.length > 0 && (
                <select
                  aria-label="Select SIM card"
                  className="sim-pill"
                  value={subId}
                  onChange={e => setSubId(Number(e.target.value))}
                >
                  <option value={-1}>Default</option>
                  {sims.map(sim => (
                    <option key={sim.sub_id} value={sim.sub_id}>
                      SIM {sim.slot_index + 1}
                    </option>
                  ))}
                </select>
              )}
              <input
                aria-label="Text message"
                placeholder="Text message"
                value={body}
                onChange={e => setBody(e.target.value)}
                maxLength={1000}
              />
              <button
                className="send-circle"
                type="submit"
                aria-label="Send SMS"
                disabled={sendSms.isPending || !recipient || !body.trim()}
              >
                <Send size={16} />
              </button>
            </form>
          )}
          {sendSms.isSuccess && (
            <small className="composer-status success-text" role="status">
              Queued to send from phone.
            </small>
          )}
          {sendSms.isError && (
            <small className="composer-status error-text" role="alert">
              {sendSms.error.message}
            </small>
          )}
        </div>
      </section>
    </div>
  );
}

export function Contacts() {
  return (
    <DeviceGate>
      <ContactsContent />
    </DeviceGate>
  );
}

function ContactsContent() {
  const [search, setSearch] = useState('');
  const [starred, setStarred] = useState(false);
  const query = useFeed<Contact>('contacts', search ? `&q=${encodeURIComponent(search)}` : '', 100);
  const items = (query.data?.pages.flatMap(page => page.items) ?? []).filter(
    c => !starred || !!c.is_starred
  );

  return (
    <div className="phone-view">
      <div className="clean-head">
        <div>
          <h1>Contacts</h1>
          <p>People saved on the phone</p>
        </div>
      </div>

      <section className="panel shade-panel">
        <div className="shade-toolbar">
          <div className="chip-row">
            <button className={`chip ${!starred ? 'active' : ''}`} onClick={() => setStarred(false)}>
              All
            </button>
            <button className={`chip ${starred ? 'active' : ''}`} onClick={() => setStarred(true)}>
              Starred
            </button>
          </div>
          <div className="search-field">
            <Search size={15} />
            <input
              aria-label="Search contacts"
              placeholder="Search contacts"
              value={search}
              maxLength={100}
              onChange={e => setSearch(e.target.value)}
            />
          </div>
        </div>

        {query.isLoading ? (
          <Loading text="Loading contacts…" />
        ) : query.error ? (
          <ErrorState error={query.error} retry={() => void query.refetch()} />
        ) : !items.length ? (
          <Empty
            title={search || starred ? 'No matching contacts' : 'No contacts synced yet'}
            detail={search || starred ? 'Try a different search.' : 'Contacts appear once the phone syncs.'}
          />
        ) : (
          <div className="phone-list">
            {items.map(c => (
              <div className="phone-list-row" key={c.source_id}>
                <span className="message-avatar">{c.name.slice(0, 1).toUpperCase() || '?'}</span>
                <div className="phone-row-main">
                  <strong>
                    {c.name}{' '}
                    {!!c.is_starred && (
                      <Star size={12} fill="currentColor" aria-label="Starred" className="star inline-star" />
                    )}
                  </strong>
                  <small className="phone-row-sub">{c.phone}</small>
                </div>
                <div className="phone-row-end">
                  <Link
                    to="/messages"
                    className="icon-button"
                    aria-label={`Message ${c.name}`}
                    onClick={() => {
                      window.history.replaceState(null, '', `/messages?to=${encodeURIComponent(c.phone)}`);
                    }}
                  >
                    <MessageSquareText size={15} />
                  </Link>
                  <a
                    className="icon-button"
                    href={`tel:${encodeURIComponent(c.phone)}`}
                    aria-label={`Call ${c.name}`}
                  >
                    <Phone size={15} />
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
        <LoadMore
          more={!!query.hasNextPage}
          loading={query.isFetchingNextPage}
          load={() => void query.fetchNextPage()}
        />
      </section>
    </div>
  );
}
