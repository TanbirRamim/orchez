import { useEffect, useState } from 'react';
import { Copy, GitBranch } from 'lucide-react';
import type { Agent, Run } from '@orchez/core/types';
import { api, type ChangedFile, type FileDiff, type ProjectChanges, type RunUsage } from './api.ts';
import type { Toast } from './hooks.ts';
import { EmptyState, Skeleton, Spinner, Tip } from './ui.tsx';

const STATUS: Record<ChangedFile['status'], string> = { A: 'Added', M: 'Changed', D: 'Deleted', T: 'Type changed' };

function copyText(text: string, what: string, toast: Toast) {
  navigator.clipboard.writeText(text).then(
    () => toast(`${what} copied`),
    () => toast(`Could not copy the ${what.toLowerCase()}`, 'error'),
  );
}

/**
 * The result of a run in the person's own project: where the work went back (a branch), how to
 * take it, and only the files the team changed, each with its diff.
 */
export function ProjectResult({ run, lastSeq, toast }: { run: Run; lastSeq: number; toast: Toast }) {
  const project = run.project!;
  const [changes, setChanges] = useState<ProjectChanges | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [making, setMaking] = useState(false);

  useEffect(() => {
    if (run.status === 'planning') return;
    let live = true;
    const t = window.setTimeout(() => {
      api.changes(run.id).then(
        (c) => live && setChanges(c),
        (e: Error) => live && toast(e.message, 'error'),
      );
    }, 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [run.id, run.status, lastSeq, toast]);

  // The first changed file opens by itself; a file that is no longer changed closes.
  const files = changes?.files ?? null;
  useEffect(() => {
    if (!files) return;
    if (selected && !files.some((f) => f.path === selected)) setSelected(null);
    else if (!selected && files.length) setSelected(files[0].path);
  }, [files, selected]);

  // The open diff is fetched again only when that file's counts change, not on every event.
  const listed = selected ? files?.find((f) => f.path === selected) : undefined;
  const diffKey = listed ? `${listed.status}:${listed.additions}:${listed.deletions}` : 'gone';
  useEffect(() => setDiff(null), [selected]);
  useEffect(() => {
    if (!selected) return;
    let live = true;
    const t = window.setTimeout(() => {
      api.fileDiff(run.id, selected).then(
        (d) => live && setDiff(d),
        (e: Error) => live && setDiff({ path: selected, diff: null, reason: e.message }),
      );
    }, 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [run.id, selected, diffKey]);

  const makeBranch = async () => {
    setMaking(true);
    try {
      const r = await api.handBack(run.id);
      toast(r.handback ? `Branch ${r.handback.branch} is ready` : 'Nothing has changed yet, so there is no branch');
      setChanges(await api.changes(run.id));
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setMaking(false);
    }
  };

  const hb = changes?.handback ?? project.handback;
  const added = files?.reduce((n, f) => n + (f.additions ?? 0), 0) ?? 0;
  const removed = files?.reduce((n, f) => n + (f.deletions ?? 0), 0) ?? 0;
  return (
    <>
      <section className="handback" aria-label="Where the work goes">
        <div className="handback-head">
          <GitBranch size={16} className="handback-icon" aria-hidden />
          <div className="handback-text">
            {hb ? (
              <>
                <strong>
                  Branch <code>{hb.branch}</code> in {project.name}
                </strong>
                <span>
                  {hb.files} changed file{hb.files === 1 ? '' : 's'} on top of <code>{project.base.slice(0, 7)}</code>. Your checked-out branch and files weren’t touched. Review it and merge it yourself.
                </span>
              </>
            ) : (
              <>
                <strong>Working on a copy of {project.name}</strong>
                <span>
                  {run.status === 'done'
                    ? files && files.length === 0
                      ? 'The team changed nothing, so there is no branch.'
                      : 'The branch could not be made. The run’s note says why.'
                    : <>The team started from <code>{project.base.slice(0, 7)}</code>{project.branch ? <> on {project.branch}</> : null}. When it’s done, the changes come back as a new branch in your repository.</>}
                </span>
              </>
            )}
          </div>
          {run.status !== 'planning' && run.status !== 'draft' && files && files.length > 0 && (
            <button className="btn" onClick={makeBranch} disabled={making} title="Make or update the branch with what the team has merged so far">
              {making ? <Spinner label="Making the branch" /> : null}
              {hb ? 'Update the branch' : 'Make the branch now'}
            </button>
          )}
        </div>
        {hb && changes && changes.steps.length > 0 && (
          <div className="handback-steps">
            <pre tabIndex={0} aria-label="Commands to review, merge or throw away the branch">
              <code>{changes.steps.join('\n')}</code>
            </pre>
            <Tip label="Copy commands">
              <button type="button" className="icon-btn sm" aria-label="Copy the commands" onClick={() => copyText(changes.steps.join('\n'), 'Commands', toast)}>
                <Copy size={13} aria-hidden />
              </button>
            </Tip>
          </div>
        )}
      </section>
      {files === null ? (
        <div className="files" aria-hidden>
          <div className="file-list">
            {[64, 48, 72].map((w, i) => (
              <div key={i} className="file-skel">
                <Skeleton w={14} h={14} r={3} />
                <Skeleton w={`${w}%`} h={10} />
              </div>
            ))}
          </div>
          <div className="file-preview" />
        </div>
      ) : files.length === 0 ? (
        <EmptyState icon={<GitBranch size={20} strokeWidth={1.75} />} title="No changes yet">
          Changed files show up here as the team merges its work.
        </EmptyState>
      ) : (
        <div className="files changes">
          <div className="files-col">
            <div className="files-head">
              <span>Changed files</span>
              <span className="n">{files.length}</span>
              <span className="spacer" />
              <span className="diff-count">
                <span className="add">+{added}</span> <span className="del">−{removed}</span>
              </span>
            </div>
            <ul className="file-list" aria-label="Files the team changed">
              {files.map((f) => (
                <li key={f.path}>
                  <button className={f.path === selected ? 'on' : ''} aria-pressed={f.path === selected} onClick={() => setSelected(f.path)} title={`${STATUS[f.status]}: ${f.path}${f.link !== undefined ? ` (a link to ${f.link})` : ''}`}>
                    <span className={`change-mark ${f.status}`} aria-hidden>
                      {f.status}
                    </span>
                    <span className="visually-hidden">{STATUS[f.status]}: </span>
                    <span className="file-name">
                      {f.path}
                      {f.link !== undefined && <span className="link-target"> → {f.link}</span>}
                    </span>
                    <span className="diff-count">
                      {f.additions === null ? (
                        <span className="file-size">binary</span>
                      ) : (
                        <>
                          <span className="add">+{f.additions}</span> <span className="del">−{f.deletions}</span>
                        </>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
          <div className="file-preview" aria-live="polite">
            {!selected ? (
              <div className="preview-empty">Pick a file to see what changed.</div>
            ) : !diff ? (
              <div className="preview-empty">
                <Spinner />
              </div>
            ) : diff.diff === null ? (
              <div className="preview-empty">
                {diff.path}: {diff.reason ?? 'no diff'}.
              </div>
            ) : (
              <>
                <div className="file-preview-head">
                  <span className="preview-id">
                    <span className="mono">{diff.path}</span>
                  </span>
                  <span className="spacer" />
                  <Tip label="Copy diff">
                    <button type="button" className="icon-btn sm" aria-label="Copy the diff" onClick={() => copyText(diff.diff ?? '', 'Diff', toast)}>
                      <Copy size={13} aria-hidden />
                    </button>
                  </Tip>
                </div>
                <DiffView text={diff.diff} path={diff.path} />
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}

/** A unified diff with old and new line numbers. Git's own header lines are left out. */
export function DiffView({ text, path }: { text: string; path: string }) {
  const rows: { kind: 'hunk' | 'add' | 'del' | 'ctx' | 'note'; old: number | null; new: number | null; text: string }[] = [];
  let o = 0;
  let n = 0;
  let inHunk = false;
  for (const line of text.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (h) {
      o = Number(h[1]);
      n = Number(h[2]);
      inHunk = true;
      rows.push({ kind: 'hunk', old: null, new: null, text: line });
      continue;
    }
    if (!inHunk) {
      if (/^Binary files/.test(line)) rows.push({ kind: 'note', old: null, new: null, text: line });
      continue;
    }
    if (line.startsWith('+')) rows.push({ kind: 'add', old: null, new: n++, text: line.slice(1) });
    else if (line.startsWith('-')) rows.push({ kind: 'del', old: o++, new: null, text: line.slice(1) });
    else if (line.startsWith('\\')) rows.push({ kind: 'note', old: null, new: null, text: line });
    else if (line.startsWith(' ')) rows.push({ kind: 'ctx', old: o++, new: n++, text: line.slice(1) });
  }
  return (
    <pre tabIndex={0} aria-label={`Changes to ${path}`} className="diff">
      <code>
        {rows.map((r, i) => (
          <span key={i} className={`dl ${r.kind}`}>
            <span className="dn" aria-hidden>
              {r.old ?? ''}
            </span>
            <span className="dn" aria-hidden>
              {r.new ?? ''}
            </span>
            <span className="dm" aria-hidden>
              {r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ' '}
            </span>
            {r.text}
            {'\n'}
          </span>
        ))}
      </code>
    </pre>
  );
}

const money = (n: number) => (n < 0.01 && n > 0 ? '<$0.01' : `$${n.toFixed(2)}`);
const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const minutes = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** What the run used: total cost (planning included), turns, tokens and the cost per agent. */
export function UsageLine({ run, agents, lastSeq }: { run: Run; agents: Agent[]; lastSeq: number }) {
  const [u, setU] = useState<RunUsage | null>(null);
  useEffect(() => {
    let live = true;
    const t = window.setTimeout(() => {
      api.usage(run.id).then(
        (r) => live && setU(r),
        () => undefined,
      );
    }, 200);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [run.id, lastSeq]);
  if (!u || (u.turns === 0 && u.planning.costUsd === null)) return null;
  const name = (id: string) => agents.find((a) => a.id === id)?.name ?? id;
  const meaning = u.billing === 'subscription-cli' ? 'API-equivalent, your plan covers it' : u.billing === 'api-key' ? 'billed to your API key' : u.billing === 'none' ? 'demo, no AI used' : u.billing === 'local' ? 'on this computer' : null;
  return (
    <section className="usage" aria-label="What the run used">
      <details>
        <summary className="usage-head">
          <span className="usage-k">Cost</span>
          <strong className="usage-v">{u.costUsd === null ? 'not reported' : money(u.costUsd)}</strong>
          {meaning && <span className="usage-note">{meaning}</span>}
          <span className="usage-sep" aria-hidden />
          <span className="usage-note">
            {u.turns} turn{u.turns === 1 ? '' : 's'}
            {u.turnMs ? `, ${minutes(u.turnMs)} of agent time` : ''}
          </span>
          {u.inputTokens !== null && u.outputTokens !== null && (
            <span className="usage-note">
              {tokens(u.inputTokens)} in, {tokens(u.outputTokens)} out
            </span>
          )}
        </summary>
        <table className="usage-table">
          <tbody>
            <tr>
              <th scope="row">Planning</th>
              <td>{u.planning.costUsd === null ? 'not reported' : money(u.planning.costUsd)}</td>
              <td>{u.planning.ms ? minutes(u.planning.ms) : ''}</td>
            </tr>
            {u.agents.map((a) => (
              <tr key={a.agentId}>
                <th scope="row">{name(a.agentId)}</th>
                <td>{a.costUsd === null ? 'not reported' : money(a.costUsd)}</td>
                <td>
                  {a.turns} turn{a.turns === 1 ? '' : 's'}, {minutes(a.ms)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </section>
  );
}
