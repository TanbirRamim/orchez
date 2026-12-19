import { useEffect, useState } from 'react';
import type { Run } from '@orchez/core/types';
import { api, type ResultFile, type ResultFilePreview } from './api.ts';
import { Spinner } from './ui.tsx';

const SHOWN = 300;

function size(n: number) {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** The merged result: where it is, a button to open it, its files, and a text preview. */
export function ResultView({ run, lastSeq, toast, onOpen }: { run: Run; lastSeq: number; toast: (m: string) => void; onOpen: () => void }) {
  const [files, setFiles] = useState<ResultFile[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<ResultFilePreview | null>(null);
  const path = `${run.workspace}/main`;

  // Reload the list as the team merges work (lastSeq moves with every event).
  useEffect(() => {
    if (run.status === 'planning') return;
    let live = true;
    const t = window.setTimeout(() => {
      api.resultFiles(run.id).then(
        (f) => live && setFiles(f),
        (e: Error) => live && toast(e.message),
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
        <button className="btn primary" onClick={onOpen}>
          Open result folder
        </button>
      </div>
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
