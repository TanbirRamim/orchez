import { useEffect, useState } from 'react';
import { ChevronDown, CircleCheck, Copy, ExternalLink, File, FileCode, FileText, FolderOpen, MessageSquare, TriangleExclamationPoint } from 'lucide-react';
import type { Agent, Run } from '@orchez/core/types';
import { api, type CheckedTask, type ProjectChanges, type ResultFile, type ResultFilePreview, type RunCheckReport, type RunUsage } from './api.ts';
import type { Toast } from './hooks.ts';
import { Avatar, EmptyState, Skeleton, Spinner, Tip } from './ui.tsx';
import { ProjectResult, UsageLine } from './ProjectResult.tsx';

const SHOWN = 300;

function size(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function FileIcon({ path }: { path: string }) {
  if (/\.(md|txt|rst)$/i.test(path)) return <FileText size={14} aria-hidden />;
  if (/\.(html?|css|js|mjs|ts|tsx|jsx|py|rb|go|rs|java|json|ya?ml|toml|sh|c|cpp|h)$/i.test(path)) return <FileCode size={14} aria-hidden />;
  return <File size={14} aria-hidden />;
}

const METHOD: Record<CheckedTask['method'], string> = {
  executed: 'Ran it',
  rendered: 'Looked at the page',
  read: 'Read only',
  none: 'Nobody checked it',
};

/** The merged result: how it was checked, what the team asks, where it is, and its files. */
export function ResultView({ run, agents, lastSeq, toast, onOpen }: { run: Run; agents: Agent[]; lastSeq: number; toast: Toast; onOpen: () => void }) {
  const [files, setFiles] = useState<ResultFile[] | null>(null);
  const [report, setReport] = useState<RunCheckReport | null>(null);
  const [usage, setUsage] = useState<RunUsage | null>(null);
  const [changes, setChanges] = useState<ProjectChanges | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<ResultFilePreview | null>(null);
  const [opening, setOpening] = useState(false);
  // In the separator the run's folder already uses: C:\...\run\main on Windows.
  const path = `${run.workspace}${/^[A-Za-z]:\\|^\\\\/.test(run.workspace) ? '\\' : '/'}main`;

  // Reload as the team merges work (lastSeq moves with every event). The files, the report and
  // the cost line are shown together: the report's card and the cost line sit above the list,
  // and arriving after it they pushed the list down under the pointer.
  useEffect(() => {
    if (run.status === 'planning') return;
    let live = true;
    const t = window.setTimeout(() => {
      // A run in the person's project shows only its changes (ProjectResult) instead of the files.
      const files = run.project ? Promise.resolve(null) : api.resultFiles(run.id);
      const changed = run.project ? api.changes(run.id) : Promise.resolve(null);
      void Promise.allSettled([files, changed, api.report(run.id), api.usage(run.id)]).then(([f, c, r, u]) => {
        if (!live) return;
        if (f.status === 'fulfilled') {
          if (f.value) setFiles(f.value);
        } else toast((f.reason as Error).message, 'error');
        if (c.status === 'fulfilled') {
          if (c.value) setChanges(c.value);
        } else toast((c.reason as Error).message, 'error');
        // A failed report or cost leaves the last one; the files still show and the next event retries.
        if (r.status === 'fulfilled') setReport(r.value);
        if (u.status === 'fulfilled') setUsage(u.value);
      });
    }, 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [run.id, run.status, run.project, lastSeq, toast]);

  // A new file shows the spinner, not the last file's contents under its name.
  useEffect(() => setPreview(null), [selected]);
  // The open file is fetched again only when the list says it changed (size or time),
  // not on every burst of events while the team works.
  const listed = selected ? files?.find((f) => f.path === selected) : undefined;
  const version = listed ? `${listed.size}:${listed.mtime ?? ''}` : 'gone';
  useEffect(() => {
    if (!selected) return;
    let live = true;
    const t = window.setTimeout(() => {
      api.resultFile(run.id, selected).then(
        (p) => live && setPreview(p),
        (e: Error) => live && setPreview({ path: selected, size: 0, text: null, reason: e.message }),
      );
    }, 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [run.id, selected, version]);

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
      toast((e as Error).message, 'error');
    } finally {
      setOpening(false);
    }
  };

  const copy = (text: string, what: string) =>
    navigator.clipboard.writeText(text).then(
      () => toast(`${what} copied`),
      () => toast(`Could not copy the ${what.toLowerCase()}`, 'error'),
    );

  if (run.status === 'planning')
    return (
      <EmptyState icon={<FolderOpen size={20} strokeWidth={1.75} />} title="Nothing to show yet">
        The result appears here once the team starts working.
      </EmptyState>
    );

  return (
    <div className="result">
      <h2 className="visually-hidden">Result</h2>
      <div className="result-head">
        <div className="result-where">
          <div className="path-row">
            <code className="result-path" title={path}>
              <bdi>{path}</bdi>
            </code>
            <Tip label="Copy path">
              <button type="button" className="icon-btn sm" aria-label="Copy the folder path" onClick={() => copy(path, 'Folder path')}>
                <Copy size={13} aria-hidden />
              </button>
            </Tip>
          </div>
        </div>
        <div className="result-actions">
          <button className={`btn${report?.page ? '' : ' primary'}`} onClick={onOpen}>
            <FolderOpen size={14} aria-hidden /> Open result folder
          </button>
          {report?.page && (
            <button className="btn primary" onClick={openPage} disabled={opening} title={`Opens ${report.page} from this computer, read-only`}>
              {opening ? <Spinner label="Opening" /> : <ExternalLink size={14} aria-hidden />} Open the page
            </button>
          )}
        </div>
      </div>
      {report && <CheckCard run={run} agents={agents} report={report} />}
      <UsageLine usage={usage} agents={agents} />
      {run.project ? (
        <ProjectResult run={run} changes={changes} onChanges={setChanges} toast={toast} />
      ) : files === null ? (
        <div className="files" aria-hidden>
          <div className="file-list">
            {[64, 48, 72, 40].map((w, i) => (
              <div key={i} className="file-skel">
                <Skeleton w={14} h={14} r={3} />
                <Skeleton w={`${w}%`} h={10} />
              </div>
            ))}
          </div>
          <div className="file-preview" />
        </div>
      ) : files.length === 0 ? (
        <EmptyState icon={<File size={20} strokeWidth={1.75} />} title="No files yet">
          Files show up here as the team merges its work.
        </EmptyState>
      ) : (
        <div className="files">
          <div className="files-col">
            <div className="files-head">
              <span>Files</span>
              <span className="n">{files.length}</span>
            </div>
            <ul className="file-list" aria-label="Files in the result">
              {files.slice(0, SHOWN).map((f) => (
                <li key={f.path}>
                  <button className={f.path === selected ? 'on' : ''} aria-pressed={f.path === selected} onClick={() => setSelected(f.path === selected ? null : f.path)}>
                    <FileIcon path={f.path} />
                    <span className="file-name">{f.path}</span>
                    <span className="file-size">{size(f.size)}</span>
                  </button>
                </li>
              ))}
              {files.length > SHOWN && <li className="file-more">and {files.length - SHOWN} more. Open the folder to see everything.</li>}
            </ul>
          </div>
          <div className="file-preview" aria-live="polite">
            {!selected ? (
              <div className="preview-empty">Pick a file to preview it.</div>
            ) : !preview ? (
              <div className="preview-empty">
                <Spinner />
              </div>
            ) : preview.text === null ? (
              <div className="preview-empty">
                {preview.path}: {preview.reason ?? 'no preview'}.
              </div>
            ) : (
              <>
                <div className="file-preview-head">
                  <span className="preview-id">
                    <FileIcon path={preview.path} />
                    <span className="mono">{preview.path}</span>
                    <span className="file-size">{size(preview.size)}</span>
                  </span>
                  <span className="preview-label">Contents</span>
                  <span className="spacer" />
                  <Tip label="Copy contents">
                    <button type="button" className="icon-btn sm" aria-label="Copy the file's contents" onClick={() => copy(preview.text ?? '', 'Contents')}>
                      <Copy size={13} aria-hidden />
                    </button>
                  </Tip>
                </div>
                <pre tabIndex={0} aria-label={`Contents of ${preview.path}`} className="numbered">
                  <code>
                    {preview.text.split('\n').map((line, i) => (
                      <span className="ln" key={i}>
                        {line}
                        {'\n'}
                      </span>
                    ))}
                  </code>
                </pre>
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
  const partly = done && !notTested && report.notVerified.length > 0;
  const tone = notTested || partly ? 'warn' : 'ok';
  return (
    <section className={`checks ${done ? tone : ''}`} aria-label="How the work was checked">
      {done ? (
        // The verdict is one line; what was run or only read opens on demand. Not-tested results open by default.
        <details className="checks-details" open={tone === 'warn' && report.verified.length + report.notVerified.length <= 3}>
          <summary className="checks-head">
            {tone === 'ok' ? <CircleCheck size={16} className="checks-icon" aria-hidden /> : <TriangleExclamationPoint size={16} className="checks-icon" aria-hidden />}
            <strong>{notTested ? 'Done, not tested' : partly ? 'Partly tested' : 'Tested'}</strong>
            <span className="checks-sum">
              {notTested
                ? report.abilities?.checksRunCode === 'none' && !report.abilities.pageCheck
                  ? 'The checks could only read the files. Try the result yourself before you rely on it.'
                  : 'Nobody ran the work or opened the page. Try it yourself before you rely on it.'
                : partly
                  ? 'Some work was run or opened; the rest was only read.'
                  : 'Every task was run or opened by a check.'}
            </span>
            <span className="checks-count">
              {report.verified.length + report.notVerified.length} task{report.verified.length + report.notVerified.length === 1 ? '' : 's'}
            </span>
            <ChevronDown size={14} className="chev" aria-hidden />
          </summary>
          <div className="checks-body">
            {report.verified.length > 0 && <CheckList title="Checked" tone="green" items={report.verified} agent={agent} />}
            {report.notVerified.length > 0 && <CheckList title="Not run or opened" tone="" items={report.notVerified} agent={agent} />}
          </div>
        </details>
      ) : (
        report.verified.length > 0 && (
          <div className="checks-body">
            <CheckList title="Checked" tone="green" items={report.verified} agent={agent} />
          </div>
        )
      )}
      {report.requests.length > 0 && (
        <div className="checks-group asks-group">
          <h3 className="checks-title">
            <MessageSquare size={13} aria-hidden /> The team asks you
          </h3>
          <ul className="asks">
            {report.requests.map((r, i) => (
              <li key={i}>
                <Avatar agent={agent(r.from) ?? { id: r.from, name: r.from }} size="sm" />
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

function CheckList({ title, tone, items, agent }: { title: string; tone: string; items: CheckedTask[]; agent: (id: string | null) => Agent | null }) {
  return (
    <div className="checks-group">
      <h3 className="checks-title">{title}</h3>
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
