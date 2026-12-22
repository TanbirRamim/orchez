import { useEffect, useState } from 'react';
import { Check, ChevronDown, CircleCheck, Copy, ExternalLink, File, FileCode, FileText, FolderOpen, MessageSquare, TriangleExclamationPoint, X } from 'lucide-react';
import type { Agent, Run } from '@orchez/core/types';
import { api, type AcceptanceItem, type CheckedTask, type PageTry, type ProjectChanges, type ResultFile, type ResultFilePreview, type RunCheckReport, type RunNote, type RunUsage, type SuiteRecord, type SuiteSummary, type Toolchain } from './api.ts';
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
  interacted: 'Tried the page',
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
  const acceptance = report.acceptance ?? [];
  // Info notes don't make the result amber: they are folded away under the amber ones.
  const all = report.notes ?? [];
  const amber = [...all.filter((n) => n.level === 'blocking'), ...all.filter((n) => n.level !== 'blocking' && n.level !== 'info')];
  // An unmet criterion shows in the checklist; it still makes the result amber.
  const notes = acceptance.length ? amber.filter((n) => n.kind !== 'acceptance') : amber;
  const info = all.filter((n) => n.level === 'info');
  const tries = report.tries ?? [];
  // While the team works, a try that sent work back is worth showing on its own.
  const failing = done ? [] : latestFailed(tries, report.verified);
  if (!done && !report.verified.length && !report.requests.length && !notes.length && !info.length && !failing.length && !report.remarks?.length) return null;
  const triesOf = (taskId: string) => tries.filter((t) => t.taskId === taskId);
  const agent = (id: string | null | undefined) => (id ? (agents.find((a) => a.id === id) ?? null) : null);
  const notTested = done && !report.tested;
  const withNotes = done && !notTested && amber.length > 0;
  const partly = done && !notTested && !withNotes && report.notVerified.length > 0;
  const tone = notTested || partly || withNotes ? 'warn' : 'ok';
  const tasks = report.verified.length + report.notVerified.length;
  return (
    <section className={`checks ${done ? tone : ''}`} aria-label="How the work was checked">
      {done ? (
        // The verdict is one line; what was run or only read opens on demand. Not-tested results open by default.
        <details className="checks-details" open={(notTested || partly) && tasks <= 3}>
          <summary className="checks-head">
            {tone === 'ok' ? <CircleCheck size={16} className="checks-icon" aria-hidden /> : <TriangleExclamationPoint size={16} className="checks-icon" aria-hidden />}
            <strong>{notTested ? 'Done, not tested' : withNotes ? 'Done, with notes' : partly ? 'Partly tested' : 'Tested'}</strong>
            <span className="checks-sum">
              {notTested
                ? report.abilities?.checksRunCode === 'none' && !report.abilities.pageCheck
                  ? 'The checks could only read the files. Try the result yourself before you rely on it.'
                  : 'Nobody ran the work or opened the page. Try it yourself before you rely on it.'
                : withNotes
                  ? `The checks passed, with ${amber.length === 1 ? 'a note' : `${amber.length} notes`} to read before you rely on it.`
                  : partly
                    ? 'Some work was run or opened; the rest was only read.'
                    : 'Every task was run, tried or opened by a check.'}
            </span>
            <span className="checks-count">
              {tasks} task{tasks === 1 ? '' : 's'}
            </span>
            <ChevronDown size={14} className="chev" aria-hidden />
          </summary>
          <div className="checks-body">
            {report.verified.length > 0 && <CheckList title="Checked" tone="green" items={report.verified} agent={agent} runId={run.id} triesOf={triesOf} />}
            {report.notVerified.length > 0 && <CheckList title="Not run or opened" tone="" items={report.notVerified} agent={agent} runId={run.id} triesOf={triesOf} />}
          </div>
        </details>
      ) : (
        (report.verified.length > 0 || failing.length > 0) && (
          <div className="checks-body">
            {report.verified.length > 0 && <CheckList title="Checked" tone="green" items={report.verified} agent={agent} runId={run.id} triesOf={triesOf} />}
            {failing.length > 0 && (
              <div className="checks-group">
                <h3 className="checks-title">Sent back after a try on the page</h3>
                {failing.map((t) => (
                  <TryView key={`${t.taskId}-${t.id}`} runId={run.id} t={t} task={t.taskId} />
                ))}
              </div>
            )}
          </div>
        )
      )}
      {acceptance.length > 0 && <AcceptanceList items={acceptance} agent={agent} />}
      {notes.length > 0 && (
        <div className="checks-group notes-group">
          <h3 className="checks-title">Notes</h3>
          <NoteList notes={notes} agent={agent} />
        </div>
      )}
      {info.length > 0 && (
        <details className="checks-group notes-group info-notes">
          <summary className="checks-title">
            {info.length} note{info.length === 1 ? '' : 's'} for information <ChevronDown size={12} className="chev" aria-hidden />
          </summary>
          <NoteList notes={info} agent={agent} />
        </details>
      )}
      {(report.remarks ?? []).length > 0 && (
        // What reviewers and checkers wrote beside an approval: for the person to read, never sent back.
        <div className="checks-group remarks-group">
          <h3 className="checks-title">Remarks</h3>
          <ul className="asks remarks">
            {report.remarks!.map((r, i) => (
              <li key={i}>
                <Avatar agent={agent(r.by) ?? { id: r.by ?? 'team', name: r.by ?? 'team' }} size="sm" />
                <div>
                  <span className="asks-who">{agent(r.by)?.name ?? r.by ?? 'team'}</span>
                  <span className="asks-task">{r.taskId}</span>
                  <p>{r.text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      {report.suite && <SuiteLine suite={report.suite} agent={agent} />}
      {report.toolchain && <ToolsLine toolchain={report.toolchain} />}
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

function NoteList({ notes, agent }: { notes: RunNote[]; agent: (id: string | null | undefined) => Agent | null }) {
  return (
    <ul className="check-list notes">
      {notes.map((n, i) => (
        <li key={i}>
          <span className={`dot ${n.level === 'info' ? '' : 'amber'}`} aria-hidden />
          <span className="check-id">{n.taskId ?? ''}</span>
          <div className="check-body">
            <p className="note-text">
              {n.level === 'blocking' && <strong className="note-level">Blocking: </strong>}
              {n.text}
            </p>
            <span className="check-how">{noteSource(n, agent)}</span>
          </div>
        </li>
      ))}
    </ul>
  );
}

function noteSource(n: RunNote, agent: (id: string | null | undefined) => Agent | null): string {
  switch (n.kind) {
    case 'concern':
      return `${agent(n.by)?.name ?? n.by ?? 'The check'}, while approving`;
    case 'acceptance':
      return 'No check confirmed it';
    case 'hygiene':
      return 'Orchez, from the diff';
    case 'proof':
      return 'Orchez, from the new tests on the starting code';
    default:
      return 'Orchez, from the test runs';
  }
}

/** What the finished job must do, as the planner read it from the job, and what the checks found. */
function AcceptanceList({ items, agent }: { items: AcceptanceItem[]; agent: (id: string | null | undefined) => Agent | null }) {
  return (
    <div className="checks-group acceptance-group">
      <h3 className="checks-title">Done when</h3>
      <ul className="check-list">
        {items.map((a) => (
          <li key={a.id}>
            <span className={`dot ${a.state === 'met' ? 'green' : a.state === 'not-met' ? 'amber' : ''}`} aria-hidden />
            <span className="check-id">{a.id}</span>
            <div className="check-body">
              <div>
                <span className="check-name">{a.text}</span>
                <span className="check-how">
                  {a.state === 'open' ? 'No check confirmed it' : a.state === 'met' ? 'Met' : 'Not met'}
                  {a.state !== 'open' && agent(a.by) ? `, by ${agent(a.by)!.name}` : ''}
                </span>
              </div>
              {a.evidence && <p>{a.evidence}</p>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "3.8–3.10" for consecutive versions, else a list. */
function pythonRange(versions: string[]): string {
  if (versions.length < 3) return versions.join(' and ');
  const minor = versions.map((v) => Number(v.split('.')[1]));
  const consecutive = minor.every((m, i) => i === 0 || m === minor[i - 1] + 1);
  return consecutive ? `${versions[0]}–${versions.at(-1)}` : versions.join(', ');
}

/** The Python versions and checkers Orchez prepared, and what it couldn't. One quiet row. */
function ToolsLine({ toolchain }: { toolchain: Toolchain }) {
  const withDeps = toolchain.pythons.filter((p) => p.packages).map((p) => p.version);
  const bare = toolchain.pythons.filter((p) => !p.packages).map((p) => p.version);
  return (
    <div className="checks-group suite-group">
      <h3 className="checks-title">Tools Orchez prepared</h3>
      <dl className="suite-facts">
        {toolchain.pythons.length > 0 && (
          <div>
            <dt>Python</dt>
            <dd>
              {withDeps.length > 0 && `${pythonRange(withDeps)} with the project’s dependencies`}
              {withDeps.length > 0 && bare.length > 0 && '; '}
              {bare.length > 0 && `${pythonRange(bare)} without them`}
            </dd>
          </div>
        )}
        {toolchain.tools.length > 0 && (
          <div>
            <dt>Checkers</dt>
            <dd>{toolchain.tools.join(', ')}</dd>
          </div>
        )}
        {toolchain.notes.length > 0 && (
          <div>
            <dt>Not prepared</dt>
            <dd className="suite-by">{toolchain.notes.join(' ')}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

const counts = (c: SuiteRecord['counts']) =>
  !c ? 'no counts printed' : [c.passed !== null ? `${c.passed} passed` : '', c.failed ? `${c.failed} failed` : '', c.errors ? `${c.errors} error${c.errors === 1 ? '' : 's'}` : '', c.skipped ? `${c.skipped} skipped` : ''].filter(Boolean).join(', ') || 'no tests';

/** The project's tests: on the final code, and what already failed before the run. One quiet row. */
function SuiteLine({ suite, agent }: { suite: SuiteSummary; agent: (id: string | null | undefined) => Agent | null }) {
  const b = suite.baseline;
  const final = suite.final;
  const failingBefore = b?.outcome === 'failed' ? Math.max(suite.alreadyFailing.length, (b.counts?.failed ?? 0) + (b.counts?.errors ?? 0)) : 0;
  return (
    <div className="checks-group suite-group">
      <h3 className="checks-title">
        Tests <code className="suite-cmd">{suite.command}</code>
      </h3>
      <dl className="suite-facts">
        <div>
          <dt>Final code</dt>
          <dd>
            {final ? (
              <>
                {counts(final.record.counts)}
                <span className="suite-by">
                  {' '}
                  · run by {final.record.by === 'orchez' ? 'Orchez' : (agent(final.record.by)?.name ?? final.record.by)} on {final.record.commit.slice(0, 7)}
                </span>
              </>
            ) : (
              <span className="suite-by">No full run recorded on the final code</span>
            )}
          </dd>
        </div>
        <div>
          <dt>Already failing before this run</dt>
          <dd title={suite.alreadyFailing.join('\n') || undefined}>
            {!b ? <span className="suite-by">Still being checked</span> : b.outcome === 'error' ? <span className="suite-by">Unknown: Orchez could not run the tests on the starting commit ({b.why})</span> : failingBefore}
          </dd>
        </div>
      </dl>
    </div>
  );
}

/** Tasks whose latest try on the page failed and that no check has passed since. */
function latestFailed(tries: NonNullable<RunCheckReport['tries']>, verified: CheckedTask[]) {
  const last = new Map<string, (typeof tries)[number]>();
  for (const t of tries) last.set(t.taskId, t);
  return [...last.values()].filter((t) => t.outcome === 'failed' && !verified.some((v) => v.taskId === t.taskId));
}

/** One try on the page: each step with pass or fail, what went wrong, and its screenshot. */
function TryView({ runId, t, task }: { runId: string; t: PageTry; task?: string }) {
  const total = t.steps.filter((s) => s.n > 0).length + t.skipped;
  const failed = t.steps.find((s) => !s.ok);
  const head =
    t.outcome === 'passed'
      ? `Tried the page: ${total} step${total === 1 ? '' : 's'} passed`
      : t.outcome === 'failed' && failed
        ? `Step ${failed.n} of ${total} failed`
        : `Could not try the page: ${t.error ?? 'unknown error'}`;
  return (
    // A long passing try folds into one line; a failed one stays open on its failing step.
    <details className={`try ${t.outcome}`} open={t.outcome !== 'passed' || total <= 3}>
      <summary className="try-head">
        {task && <span className="check-id">{task}</span>}
        <span>{head}</span>
        {t.outcome === 'failed' && <span className="try-note">sent back</span>}
        {t.steps.length > 0 && <ChevronDown size={13} className="chev" aria-hidden />}
      </summary>
      {t.steps.length > 0 && (
        <ol className="try-steps">
          {t.steps.map((s) => (
            <li key={s.n} className={s.ok ? 'ok' : 'fail'}>
              {s.ok ? <Check size={13} className="try-icon" aria-label="Passed" /> : <X size={13} className="try-icon" aria-label="Failed" />}
              <span className="try-n">{s.n === 0 ? '' : s.n}</span>
              <div className="try-text">
                <span className="try-label">{s.label}</span>
                {s.error && <p className="try-error">{s.error}</p>}
              </div>
              {s.shot && t.id ? (
                <a className="try-shot" href={api.shotUrl(runId, t.id, s.shot)} target="_blank" rel="noopener noreferrer" title="Open the screenshot">
                  <img src={api.shotUrl(runId, t.id, s.shot)} alt={`The page after ${s.n === 0 ? 'it opened' : `step ${s.n}`}`} width={72} height={45} />
                </a>
              ) : (
                <span className="try-shot none" aria-hidden />
              )}
            </li>
          ))}
          {t.skipped > 0 && <li className="try-skipped">{t.skipped} more step{t.skipped === 1 ? ' was' : 's were'} not tried after the failure.</li>}
        </ol>
      )}
    </details>
  );
}

function CheckList({
  title,
  tone,
  items,
  agent,
  runId,
  triesOf,
}: {
  title: string;
  tone: string;
  items: CheckedTask[];
  agent: (id: string | null) => Agent | null;
  runId: string;
  triesOf: (taskId: string) => PageTry[];
}) {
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
                  {t.coveredBy ? `Covered by ${t.coveredBy}` : METHOD[t.method]}
                  {!t.coveredBy && agent(t.by) ? `, by ${agent(t.by)!.name}` : ''}
                  {t.inFinalCheck ? `, in the final check (${t.inFinalCheck})` : ''}
                </span>
              </div>
              {(t.downgraded || t.how) && <p>{t.downgraded ? `Not counted: ${t.downgraded}.` : t.how}</p>}
              {t.reused && (
                <p className="check-reused">
                  Used {agent(t.reused.by)?.name ?? t.reused.by}’s run of <code>{t.reused.command}</code> on {t.reused.commit.slice(0, 7)} ({t.reused.counts}), the same code, instead of running it again.
                </p>
              )}
              {triesOf(t.taskId).map((x, i) => (
                <TryView key={`${x.id ?? 'none'}-${i}`} runId={runId} t={x} />
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
