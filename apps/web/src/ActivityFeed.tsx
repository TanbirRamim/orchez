import { useEffect, useMemo, useRef, useState } from 'react';
import type { RunEvent, RunSnapshot } from '@orchez/core/types';
import { describeEvent } from '@orchez/core/describe';
import { api } from './api.ts';
import { Avatar, timeOf } from './ui.tsx';

export function ActivityFeed({ snap, events, live, toast }: { snap: RunSnapshot; events: RunEvent[]; live: boolean | null; toast: (m: string) => void }) {
  const { run, agents } = snap;
  const [details, setDetails] = useState(false);
  const [to, setTo] = useState('all');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const rows = useMemo(
    () =>
      events
        .map((e) => describeEvent(e, agents))
        .filter((d): d is NonNullable<typeof d> => !!d && (details || !d.minor)),
    [events, agents, details],
  );

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [rows.length]);

  const send = async () => {
    if (!text.trim()) return;
    setSending(true);
    try {
      await api.message(run.id, { to, body: text.trim() });
      setText('');
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setSending(false);
    }
  };

  const canMessage = ['draft', 'running', 'paused', 'stopped'].includes(run.status);

  return (
    <aside className="feed-pane" aria-label="Activity">
      <div className="feed-head">
        Activity
        <span className={`dot ${live ? 'green' : live === false ? 'red' : ''}`} title={live ? 'Live' : live === false ? 'Not connected to the daemon' : 'Connecting'} />
        {live === false && <span className="feed-offline">Not connected</span>}
        <span className="spacer" />
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 400, color: 'var(--text-2)', fontSize: 12 }}>
          <input type="checkbox" checked={details} onChange={(e) => setDetails(e.target.checked)} />
          Show every step
        </label>
      </div>
      <div
        className="feed"
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {rows.length === 0 && <div className="empty">Activity shows up here as the team works.</div>}
        {rows.map((d) => {
          const agent = agents.find((a) => a.name === d.who) ?? null;
          return (
            <div key={d.seq} className={`feed-row${d.minor ? ' minor' : ''}`}>
              {agent ? <Avatar agent={agent} /> : <span className="sys-mark"><span className="dot" /></span>}
              <div>
                {!d.minor && d.who && <span className="feed-who">{d.who}</span>}
                <span className={`feed-text ${d.tone}`}>{d.text}</span>
                {!d.minor && <span className="feed-time">{timeOf(d.at)}</span>}
              </div>
            </div>
          );
        })}
      </div>
      {canMessage && (
        <div className="composer">
          <div className="composer-row">
            <span style={{ color: 'var(--text-3)', fontSize: 12, alignSelf: 'center' }}>To</span>
            <select className="select" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Recipient">
              <option value="all">Everyone</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <div className="composer-row">
            <input
              className="input"
              placeholder="Message the team"
              title="Agents read messages at the start of their next turn."
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && send()}
              aria-label="Message"
            />
            <button className="btn" onClick={send} disabled={!text.trim() || sending}>
              Send
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
