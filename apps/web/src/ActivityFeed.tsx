import { useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { ArrowDown, ArrowUp, CircleCheck, CircleX, MessageSquare, PanelRightClose, TriangleExclamationPoint } from 'lucide-react';
import type { RunEvent, RunSnapshot } from '@orchez/core/types';
import { describeEvent, type DescribedEvent } from '@orchez/core/describe';
import { api } from './api.ts';
import type { Toast } from './hooks.ts';
import { Avatar, EmptyState, fullTime, timeOf, Tip } from './ui.tsx';

/** Rows from the same speaker within this long read as one block, like a chat. */
const GROUP_MS = 3 * 60_000;
/** Longer messages show three lines until opened, so one report can't fill the panel. */
const LONG = 200;

/** What's typed in the composer, and to whom. Kept by the run screen, so hiding the feed keeps it. */
export interface Draft {
  to: string;
  text: string;
  /** A send is on its way: kept with the draft, so a remounted feed can't send it twice. */
  sending?: boolean;
}

function ToneIcon({ tone }: { tone: DescribedEvent['tone'] }) {
  if (tone === 'success') return <CircleCheck size={13} className="tone-icon green" aria-hidden />;
  if (tone === 'warning') return <TriangleExclamationPoint size={13} className="tone-icon amber" aria-hidden />;
  if (tone === 'danger') return <CircleX size={13} className="tone-icon red" aria-hidden />;
  return null;
}

export function ActivityFeed({
  snap,
  events,
  live,
  toast,
  composerRef,
  draft,
  onDraft,
  asTab,
  onHide,
}: {
  snap: RunSnapshot;
  events: RunEvent[];
  live: boolean | null;
  toast: Toast;
  composerRef?: RefObject<HTMLInputElement | null>;
  draft: Draft;
  onDraft: Dispatch<SetStateAction<Draft>>;
  /** Shown as a tab of the run screen (narrow windows) instead of a side panel. */
  asTab?: boolean;
  onHide?: () => void;
}) {
  const { run, agents } = snap;
  const [details, setDetails] = useState(false);
  const { to, text, sending = false } = draft;
  const setTo = (v: string) => onDraft((d) => ({ ...d, to: v }));
  const setText = (v: string) => onDraft((d) => ({ ...d, text: v }));
  const [unseen, setUnseen] = useState(0);
  const [open, setOpen] = useState<Set<number>>(() => new Set());
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const seenCount = useRef(0);

  const rows = useMemo(
    () =>
      events
        .map((e) => describeEvent(e, agents))
        .filter((d): d is NonNullable<typeof d> => !!d && (details || !d.minor)),
    [events, agents, details],
  );

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (stick.current) {
      el.scrollTop = el.scrollHeight;
      seenCount.current = rows.length;
      setUnseen(0);
    } else setUnseen(Math.max(0, rows.length - seenCount.current));
  }, [rows.length]);

  const toBottom = () => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    stick.current = true;
    seenCount.current = rows.length;
    setUnseen(0);
  };

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    onDraft((d) => ({ ...d, sending: true }));
    try {
      await api.message(run.id, { to, body });
      // Clear only what was sent: anything typed (or a new recipient picked) meanwhile stays.
      onDraft((d) => ({ ...d, sending: false, text: d.text.trim() === body ? '' : d.text }));
      toBottom();
    } catch (e) {
      onDraft((d) => ({ ...d, sending: false }));
      toast((e as Error).message, 'error');
    }
  };

  const canMessage = ['draft', 'running', 'paused', 'stopped'].includes(run.status);
  const liveLabel = live ? 'Live' : live === false ? 'Not connected' : 'Connecting';

  return (
    <section className={`feed-pane${asTab ? ' as-tab' : ''}`} aria-labelledby="feed-title">
      <div className="feed-head">
        <h2 id="feed-title">Activity</h2>
        <span className={`live-state${live === false ? ' off' : ''}`} title={live === false ? 'Not connected to Orchez. Reconnecting…' : undefined}>
          <span className={`dot ${live ? 'green live' : live === false ? 'red' : ''}`} aria-hidden />
          {liveLabel}
        </span>
        <span className="spacer" />
        <label className="switch">
          <input type="checkbox" role="switch" checked={details} onChange={(e) => setDetails(e.target.checked)} />
          <span className="switch-track" aria-hidden />
          Every step
        </label>
        {onHide && (
          <Tip label="Hide activity" keys={[']']}>
            <button type="button" className="icon-btn sm" aria-label="Hide activity panel" onClick={onHide}>
              <PanelRightClose size={15} strokeWidth={1.75} aria-hidden />
            </button>
          </Tip>
        )}
      </div>
      <div
        className="feed"
        ref={scroller}
        role="log"
        aria-label="Activity log"
        aria-live="off"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          if (stick.current && unseen) {
            seenCount.current = rows.length;
            setUnseen(0);
          }
        }}
      >
        {rows.length === 0 ? (
          <EmptyState icon={<MessageSquare size={18} strokeWidth={1.75} />} title="Nothing yet">
            Activity shows up here as the team works.
          </EmptyState>
        ) : (
          <ol className="feed-list">
            {rows.map((d, i) => {
              const prev = rows[i - 1];
              // Orchez's own lines: one quiet line with the time at its end.
              const system = d.who === null && !d.minor;
              const grouped = !system && !!prev && !d.minor && !prev.minor && prev.who === d.who && d.at - prev.at < GROUP_MS && d.tone !== 'warning';
              const agent = agents.find((a) => a.name === d.who) ?? null;
              const toYou = d.text.startsWith('to you:');
              const fromYou = d.who === 'You';
              return (
                <li key={d.seq} className={`feed-row${d.minor ? ' minor' : ''}${system ? ' system' : ''}${grouped ? ' grouped' : ''}${toYou ? ' to-you' : ''}${fromYou ? ' from-you' : ''}`}>
                  <span className="feed-gutter">
                    {grouped || d.minor || system ? null : agent ? <Avatar agent={agent} size="sm" /> : <span className="sys-mark" aria-hidden />}
                  </span>
                  <div className="feed-body">
                    {!grouped && !d.minor && !system && (
                      <div className="feed-meta">
                        <span className="feed-who">{d.who ?? 'Orchez'}</span>
                        <time className="feed-time" dateTime={new Date(d.at).toISOString()} title={fullTime(d.at)}>
                          {timeOf(d.at)}
                        </time>
                      </div>
                    )}
                    <p className={`feed-text ${d.tone}${d.text.length > LONG && !open.has(d.seq) ? ' clamp' : ''}`} id={`feed-${d.seq}`}>
                      <ToneIcon tone={d.tone} />
                      {d.minor && d.who ? <span className="feed-who-inline">{d.who} </span> : null}
                      {toYou ? (
                        <>
                          <span className="to-you-label">To you</span> {d.text.slice('to you:'.length).trim()}
                        </>
                      ) : (
                        d.text
                      )}
                      {system && (
                        <time className="feed-time" dateTime={new Date(d.at).toISOString()} title={fullTime(d.at)}>
                          {timeOf(d.at)}
                        </time>
                      )}
                    </p>
                    {d.text.length > LONG && (
                      <button
                        type="button"
                        className="feed-more"
                        aria-expanded={open.has(d.seq)}
                        aria-controls={`feed-${d.seq}`}
                        onClick={() =>
                          setOpen((o) => {
                            const n = new Set(o);
                            if (n.has(d.seq)) n.delete(d.seq);
                            else n.add(d.seq);
                            return n;
                          })
                        }
                      >
                        {open.has(d.seq) ? 'Show less' : 'Show more'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>
      {unseen > 0 && (
        <button type="button" className="jump" onClick={toBottom}>
          <ArrowDown size={13} aria-hidden /> {unseen} new
        </button>
      )}
      {canMessage && (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          <div className="composer-box">
            <select className="select chip to-pick" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Recipient">
              <option value="all">To everyone</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  To {a.name}
                </option>
              ))}
            </select>
            <input
              ref={composerRef}
              className="composer-input"
              placeholder="Message the team"
              title="Agents read messages at the start of their next turn."
              value={text}
              onChange={(e) => setText(e.target.value)}
              aria-label="Message"
            />
            <button type="submit" className="send-btn" disabled={!text.trim() || sending} aria-label="Send">
              <ArrowUp size={15} strokeWidth={2} aria-hidden />
            </button>
          </div>
          <p className="composer-hint">Agents read messages at the start of their next turn.</p>
        </form>
      )}
    </section>
  );
}
