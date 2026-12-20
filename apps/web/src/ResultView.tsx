import { useEffect, useState } from 'react';
import type { Agent, Run } from '@orchez/core/types';
import { api, type CheckedTask, type ResultFile, type ResultFilePreview, type RunCheckReport } from './api.ts';
import { Avatar, Spinner } from './ui.tsx';

const SHOWN = 300;

function size(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const METHOD: Record<CheckedTask['method'], string> = {
  executed: 'Ran it',
  rendered: 'Looked at the page',
  read: 'Read only',
  none: 'Nobody checked it',
};

/** The merged result: how it was checked, what the team asks, where it is, and its files. */
export function ResultView({
  run,
  agents,
  lastSeq,
  toast,
  onOpen,
}: {
  run: Run;
  agents: Agent[];
  lastSeq: number;
  toast: (m: string) => void;
  onOpen: () => void;
}) {
  const [files, setFiles] = useState<ResultFile[] | null>(null);
  const [report, setReport] = useState<RunCheckReport | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<ResultFilePreview | null>(null);
  const [opening, setOpening] = useState(false);
  const path = `${run.workspace}/main`;

  // Reload as the team merges work (lastSeq moves with every event).
  useEffect(() => {
    if (run.status === 'planning') return;
    let live = true;
    const t = window.setTimeout(() => {
      api.resultFiles(run.id).then(
        (f) => live && setFiles(f),
        (e: Error) => live && toast(e.message),
      );
      api.report(run.id).then(
        (r) => live && setReport(r),
        () => undefined, // the files still show; the card waits for the next event
      );
    }, 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [run.id, run.status, lastSeq, toast]);

  useEffect(() => {
    if (!selected) return setPreview(null);
    let live = true;
    api.resultFile(run.id, selected).then(
      (p) => live && setPreview(p),
      (e: Error) => live && setPreview({ path: selected, size: 0, text: null, reason: e.message }),
    );
    return () => {
      live = false;
    };
  }, [run.id, selected, lastSeq]);

  // The tab opens before the request, so the browser doesn't treat it as an unasked pop-up.
  const openPage = async () => {
    const tab = window.open('about:blank', '_blank');
    setOpening(true);
    try {
      const { url } = await api.openSite(run.id);
      if (tab) {
        tab.opener = null;
        tab.location.href = url;
      } else {
        window.open(url, '_blank', 'noopener');
      }
    } catch (e) {
      tab?.close();
      toast((e as Error).message);
    } finally {
      setOpening(false);
    }
  };

  if (run.status === 'planning') return <div className="empty">The result appears here once the team starts working.</div>;

  return (
    <div className="result">
      <div className="result-head">
        <div className="result-where">
          <div className="section-title" style={{ margin: 0 }}>
            The team's work is saved in
          </div>
          <code className="inline result-path" title={path}>
            {path}
          </code>
        </div>
        {report?.page && (
          <button className="btn primary" onClick={openPage} disabled={opening} title={`Opens ${report.page} from this computer, read-only`}>
            Open the page
          </button>
        )}
        <button className={`btn${report?.page ? '' : ' primary'}`} onClick={onOpen}>
          Open result folder
        </button>
      </div>
      {report && <CheckCard run={run} agents={agents} report={report} />}
      {files === null ? (
        <div className="empty">
          <Spinner />
        </div>
      ) : files.length === 0 ? (
        <div className="empty">No files yet.</div>
      ) : (
        <div className="result-body">
          <ul className="file-list" aria-label="Files in the result">
            {files.slice(0, SHOWN).map((f) => (
              <li key={f.path}>
                <button className={f.path === selected ? 'on' : ''} onClick={() => setSelected(f.path === selected ? null : f.path)}>
                  <span className="file-name">{f.path}</span>
                  <span className="file-size">{size(f.size)}</span>
                </button>
              </li>
            ))}
            {files.length > SHOWN && <li className="file-more">and {files.length - SHOWN} more. Open the folder to see everything.</li>}
          </ul>
          <div className="file-preview" aria-live="polite">
            {!selected ? (
              <div className="empty">Pick a file to preview it.</div>
            ) : !preview ? (
              <div className="empty">
                <Spinner />
              </div>
            ) : preview.text === null ? (
              <div className="empty">
                {preview.path}: {preview.reason ?? 'no preview'}.
              </div>
            ) : (
              <>
                <div className="file-preview-head">{preview.path}</div>
                <pre>{preview.text}</pre>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The honest finish: which work was run or opened and how, which was only read, and what
 * the team asks of the person. Shown once there is anything to say.
 */
function CheckCard({ run, agents, report }: { run: Run; agents: Agent[]; report: RunCheckReport }) {
  const done = run.status === 'done';
  if (!done && !report.verified.length && !report.requests.length) return null;
  const agent = (id: string | null) => (id ? (agents.find((a) => a.id === id) ?? null) : null);
  const notTested = done && !report.tested;
  return (
    <section className={`checks${notTested ? ' warn' : ''}`} aria-label="How the work was checked">
      {done && (
        <div className="checks-head">
          <strong>{notTested ? 'Done, not tested' : report.notVerified.length ? 'Partly tested' : 'Tested'}</strong>
          <span>
            {notTested
              ? report.abilities?.checksRunCode === 'none' && !report.abilities.pageCheck
                ? 'The checks in this run could only read the files. Try the result yourself before you rely on it.'
                : 'Nobody ran the work or opened the page. Try it yourself before you rely on it.'
              : report.notVerified.length
                ? 'Some work was run or opened; the rest was only read.'
                : 'Every task was run or opened by a check.'}
          </span>
        </div>
      )}
      {report.verified.length > 0 && (
        <CheckList title="Checked" tone="green" items={report.verified} agent={agent} />
      )}
      {done && report.notVerified.length > 0 && (
        <CheckList title="Not run or opened" tone="" items={report.notVerified} agent={agent} />
      )}
      {report.requests.length > 0 && (
        <div className="checks-group">
          <div className="checks-title">The team asks you</div>
          <ul className="asks">
            {report.requests.map((r, i) => (
              <li key={i}>
                <Avatar agent={agent(r.from) ?? { id: r.from, name: r.from }} />
                <div>
                  <span className="asks-who">{agent(r.from)?.name ?? r.from}</span>
                  {r.taskId && <span className="asks-task">{r.taskId}</span>}
                  <p>{r.body}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function CheckList({
  title,
  tone,
  items,
  agent,
}: {
  title: string;
  tone: string;
  items: CheckedTask[];
  agent: (id: string | null) => Agent | null;
}) {
  return (
    <div className="checks-group">
      <div className="checks-title">{title}</div>
      <ul className="check-list">
        {items.map((t) => (
          <li key={t.taskId}>
            <span className={`dot ${tone}`} aria-hidden />
            <span className="check-id">{t.taskId}</span>
            <div className="check-body">
              <div>
                <span className="check-name">{t.title}</span>
                <span className="check-how">
                  {METHOD[t.method]}
                  {agent(t.by) ? `, by ${agent(t.by)!.name}` : ''}
                </span>
              </div>
              {(t.downgraded || t.how) && <p>{t.downgraded ? `Not counted: ${t.downgraded}.` : t.how}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
