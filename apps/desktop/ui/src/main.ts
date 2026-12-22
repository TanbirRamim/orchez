// The desktop app's own pages: the engine starting (or not), the first-run setup check, and
// the settings window. The daemon's web UI is the app; these are only what it can't do itself.
import '@fontsource-variable/inter/opsz.css';
import '@fontsource-variable/geist-mono/wght.css';
import './tokens.css';
import './styles.css';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { icon, brandMark } from './icons.ts';

// ------------------------------------------------------------------------------ types

type Phase =
  | { phase: 'starting' }
  | { phase: 'ready'; port: number; owned: boolean; version: string; note: string | null; ms: number }
  | { phase: 'failed'; message: string };

interface AppInfo {
  engine: Phase;
  onboarded: boolean;
  version: string;
  platform: 'macos' | 'windows' | 'linux' | string;
  logDir: string;
}

interface FixStep {
  text: string;
  command?: string;
}
interface CheckItem {
  id: string;
  group: 'tools' | 'providers';
  label: string;
  ok: boolean;
  state: 'ready' | 'missing' | 'signed-out' | 'broken' | 'unknown';
  detail: string;
  /** Where it was found, shown on its own line. */
  path?: string;
  steps?: FixStep[];
  docsUrl?: string;
}
interface CheckReport {
  ok: boolean;
  providerReady: boolean;
  items: CheckItem[];
  otherReady: string[];
}
interface KeyInfo {
  env: string;
  label: string;
  url: string;
  set: boolean;
  hint: string | null;
}
interface KeyChange {
  restarted: boolean;
  active: number;
  external: boolean;
}

// ------------------------------------------------------------------------------ helpers

const root = document.getElementById('root')!;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, unknown> = {}, ...kids: (Node | string | null | false | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'html') el.innerHTML = String(v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}

function svg(html: string): HTMLElement {
  const s = h('span', { class: 'ico', 'aria-hidden': 'true', html });
  return s;
}

function errText(e: unknown): string {
  return typeof e === 'string' ? e : e instanceof Error ? e.message : 'Something went wrong.';
}

const openUrl = (url: string) => invoke('open_url', { url }).catch(() => undefined);

// Follow the system appearance, like the web UI does when no theme is picked.
const dark = window.matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => (document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light');
applyTheme();
dark.addEventListener('change', applyTheme);

let info: AppInfo;

function fileManager(): string {
  return info.platform === 'macos' ? 'Finder' : info.platform === 'windows' ? 'Explorer' : 'your file manager';
}
function keychainFix(): string {
  if (info.platform === 'macos') return 'Unlock your login keychain in Keychain Access, then try again.';
  if (info.platform === 'windows') return 'Make sure the Credential Manager service is running, then try again.';
  return 'Install and unlock a keyring that speaks the Secret Service API (GNOME Keyring or KWallet), then try again.';
}
function keychainName(): string {
  return info.platform === 'macos' ? 'macOS Keychain' : info.platform === 'windows' ? 'Windows Credential Manager' : 'system keyring (Secret Service)';
}

async function copy(text: string, btn: HTMLButtonElement) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = h('textarea', {}, text);
    document.body.append(t);
    t.select();
    document.execCommand('copy');
    t.remove();
  }
  btn.replaceChildren(svg(icon.check));
  btn.classList.add('done');
  btn.setAttribute('aria-label', 'Copied');
  setTimeout(() => {
    btn.replaceChildren(svg(icon.copy));
    btn.classList.remove('done');
    btn.setAttribute('aria-label', 'Copy command');
  }, 1600);
}

// ------------------------------------------------------------------------------ setup check

const STATE_LABEL: Record<CheckItem['state'], string> = {
  ready: 'Ready',
  missing: 'Not installed',
  'signed-out': 'Signed out',
  broken: 'Not working',
  unknown: 'Unknown',
};

/** The step's command, where the sentence names it, set as inline code. */
function stepText(s: FixStep): HTMLElement {
  const el = h('span', { class: 'step-text' });
  const at = s.command ? s.text.indexOf(s.command) : -1;
  if (at < 0) el.append(s.text);
  else el.append(s.text.slice(0, at), h('code', { class: 'inline' }, s.command!), s.text.slice(at + s.command!.length));
  return el;
}

function stepList(item: CheckItem): HTMLElement | null {
  if (item.ok || !item.steps?.length) return null;
  return h(
    'div',
    { class: 'fix' },
    h(
      'ol',
      { class: 'steps' },
      ...item.steps.map((s) =>
        h(
          'li',
          // "Or install it with Homebrew" is another way to do the step before it, not a next step.
          { class: /^or\b/i.test(s.text) ? 'alt' : undefined },
          stepText(s),
          s.command
            ? h(
                'div',
                { class: 'cmd' },
                h('code', {}, s.command),
                h('button', { type: 'button', class: 'icon-btn sm', 'aria-label': 'Copy command', title: 'Copy', onclick: (e: Event) => copy(s.command!, e.currentTarget as HTMLButtonElement) }, svg(icon.copy)),
              )
            : null,
        ),
      ),
    ),
    item.docsUrl ? h('button', { type: 'button', class: 'link', onclick: () => openUrl(item.docsUrl!) }, 'Setup guide', svg(icon.arrowUpRight)) : null,
  );
}

function checkRow(item: CheckItem): HTMLElement {
  // A provider CLI that isn't installed is optional (one is enough); a tool, or a CLI that is
  // installed but signed out, is something to act on.
  const tone = item.ok ? 'ok' : item.group === 'providers' && item.state === 'missing' ? 'muted' : 'bad';
  const m = /^(.*?) \((.*)\)$/.exec(item.label);
  const name = m ? m[1] : item.label;
  const plan = m ? `Uses ${m[2]}` : null;
  return h(
    'li',
    { class: `check ${tone}` },
    h(
      'div',
      { class: 'check-head' },
      svg(item.ok ? icon.circleCheck : tone === 'muted' ? icon.circleDashed : icon.circleAlert),
      h(
        'div',
        { class: 'check-main' },
        h('div', { class: 'check-label' }, name, plan ? h('span', { class: 'check-plan' }, plan) : null),
        h('div', { class: 'check-detail' }, item.detail),
        item.path ? h('div', { class: 'check-path mono' }, item.path) : null,
      ),
      h('span', { class: `badge ${tone}` }, STATE_LABEL[item.state]),
    ),
    stepList(item),
  );
}

function skeleton(n: number): HTMLElement {
  return h('ul', { class: 'checks', 'aria-hidden': 'true' }, ...Array.from({ length: n }, () => h('li', { class: 'check skel' }, h('span', { class: 'sk sk-dot' }), h('span', { class: 'sk sk-line' }), h('span', { class: 'sk sk-badge' }))));
}

/** The check list, used by the first-run screen and the settings page. */
function checkPanel(opts: { onResult?: (r: CheckReport | null) => void; compact?: boolean }) {
  const body = h('div', { class: 'check-body', 'aria-live': 'polite' });
  let running = false;
  let last: CheckReport | null = null;

  const render = (r: CheckReport) => {
    const tools = r.items.filter((i) => i.group === 'tools');
    const providers = r.items.filter((i) => i.group === 'providers');
    body.replaceChildren(
      h('section', { class: 'group' }, h('h2', { class: 'group-title' }, 'Tools'), h('ul', { class: 'checks' }, ...tools.map(checkRow))),
      h(
        'section',
        { class: 'group' },
        h('div', { class: 'group-head' }, h('h2', { class: 'group-title' }, 'AI providers'), h('span', { class: 'group-note' }, r.providerReady ? 'At least one is ready' : 'Orchez needs at least one')),
        h('ul', { class: 'checks' }, ...providers.map(checkRow)),
        r.otherReady.length
          ? h('p', { class: 'also' }, svg(icon.circleCheck), `Also ready: ${r.otherReady.join(', ')}.`)
          : h(
              'p',
              { class: 'also muted' },
              'Prefer an API key? ',
              h('button', { type: 'button', class: 'link', onclick: () => invoke('open_settings', { page: 'keys' }) }, 'Add one in Settings'),
              '. Keys exported in your shell profile are not visible to apps opened from the Dock or Finder.',
            ),
      ),
    );
  };

  const run = async (fresh: boolean) => {
    if (running) return;
    running = true;
    btn.disabled = true;
    btn.replaceChildren(svg(icon.loader), 'Checking…');
    btn.classList.add('busy');
    if (!last) body.replaceChildren(skeleton(4));
    try {
      const v = await invoke<{ report: CheckReport }>('run_checks', { fresh });
      last = v.report;
      render(v.report);
      opts.onResult?.(v.report);
    } catch (e) {
      body.replaceChildren(h('div', { class: 'banner bad' }, svg(icon.triangleAlert), h('div', {}, h('strong', {}, 'The setup check did not run. '), errText(e))));
      opts.onResult?.(null);
    } finally {
      running = false;
      btn.disabled = false;
      btn.classList.remove('busy');
      btn.replaceChildren(svg(icon.refresh), 'Check again');
    }
  };

  const btn = h('button', { type: 'button', class: 'btn', onclick: () => run(true) }, svg(icon.refresh), 'Check again');
  return { body, button: btn, run };
}

function renderSetup() {
  const footer = h('div', { class: 'setup-foot-inner' });
  const summary = h('p', { class: 'setup-summary' }, 'Looking at this computer…');
  const primary = h('button', { type: 'button', class: 'btn primary', disabled: true, onclick: () => invoke('finish_onboarding') }, 'Open Orchez');

  const panel = checkPanel({
    onResult: (r) => {
      primary.disabled = false;
      if (!r) {
        summary.textContent = 'You can still open Orchez and try the demo.';
        return;
      }
      const problems = r.items.filter((i) => i.group === 'tools' && !i.ok).length + (r.providerReady ? 0 : 1);
      summary.replaceChildren(
        r.ok ? svg(icon.circleCheck) : svg(icon.circleAlert),
        r.ok ? 'Everything Orchez needs is here.' : `${problems === 1 ? 'One thing needs' : `${problems} things need`} fixing before a real job can run. You can try the demo now.`,
      );
      summary.className = `setup-summary ${r.ok ? 'ok' : 'bad'}`;
      // One way forward: open it either way, but only call it the next step when it is ready.
      primary.className = r.ok ? 'btn primary' : 'btn';
      primary.textContent = r.ok ? 'Open Orchez' : 'Open Orchez anyway';
    },
  });

  footer.append(summary, h('div', { class: 'spacer' }), panel.button, primary);
  root.replaceChildren(
    h(
      'div',
      { class: 'setup' },
      h('div', { class: 'titlebar', 'data-tauri-drag-region': true }),
      h(
        'main',
        { class: 'setup-scroll' },
        h(
          'div',
          { class: 'setup-inner' },
          h('header', { class: 'setup-head' }, brandMark(36), h('h1', {}, 'Set up Orchez'), h('p', { class: 'lede' }, 'Orchez runs a team of agents with the AI tools already on this computer. Here is what it found.')),
          panel.body,
        ),
      ),
      h('footer', { class: 'setup-foot' }, footer),
    ),
  );
  void panel.run(false);
}

// ------------------------------------------------------------------------------ engine states

function renderStarting() {
  const slow = h('p', { class: 'start-slow', hidden: true }, 'The first start after installing takes a little longer while the system checks the app.');
  setTimeout(() => (slow.hidden = false), 6000);
  root.replaceChildren(
    h(
      'div',
      { class: 'center' },
      h('div', { class: 'titlebar', 'data-tauri-drag-region': true }),
      h('div', { class: 'start', role: 'status' }, brandMark(40), h('p', { class: 'start-text' }, 'Starting Orchez'), h('div', { class: 'progress', 'aria-hidden': 'true' }, h('span')), slow),
    ),
  );
}

function renderFailed(message: string) {
  const retry = h('button', { type: 'button', class: 'btn primary', onclick: () => {
    retry.disabled = true;
    void invoke('retry_start');
  } }, 'Try again');
  root.replaceChildren(
    h(
      'div',
      { class: 'center' },
      h('div', { class: 'titlebar', 'data-tauri-drag-region': true }),
      h(
        'div',
        { class: 'failed', role: 'alert' },
        h('div', { class: 'failed-icon' }, svg(icon.triangleAlert)),
        h('h1', {}, 'Orchez could not start'),
        h('p', { class: 'lede' }, 'The engine that runs your agents stopped before it was ready. Nothing was lost: runs and their files stay where they were.'),
        h(
          'div',
          { class: 'error-wrap' },
          h('pre', { class: 'error-box' }, message),
          h('button', { type: 'button', class: 'icon-btn sm error-copy', 'aria-label': 'Copy the error', title: 'Copy', onclick: (e: Event) => copy(message, e.currentTarget as HTMLButtonElement) }, svg(icon.copy)),
        ),
        h(
          'div',
          { class: 'actions' },
          retry,
          h('button', { type: 'button', class: 'btn', onclick: () => invoke('open_logs') }, svg(icon.fileText), 'Show logs'),
          h('button', { type: 'button', class: 'btn ghost', onclick: () => openUrl('https://github.com/TanbirRamim/orchez/issues/new/choose') }, 'Report an issue', svg(icon.arrowUpRight)),
        ),
      ),
    ),
  );
}

function renderMain(phase: Phase) {
  if (phase.phase === 'starting') return renderStarting();
  if (phase.phase === 'failed') return renderFailed(phase.message);
  // Ready: the app moves this window to the daemon's page once the setup check is done.
  if (!info.onboarded) return renderSetup();
}

// ------------------------------------------------------------------------------ settings

type Page = 'general' | 'keys' | 'check';

function row(label: string, desc: string | Node | null, control: Node, extra?: Node | null): HTMLElement {
  return h('div', { class: 'row' }, h('div', { class: 'row-text' }, h('div', { class: 'row-label' }, label), desc ? h('div', { class: 'row-desc' }, desc) : null), h('div', { class: 'row-control' }, control), extra ?? null);
}

function toggle(id: string, checked: boolean, onChange: (v: boolean) => Promise<boolean | void>, label: string): HTMLElement {
  const input = h('input', { type: 'checkbox', role: 'switch', id, 'aria-label': label }) as HTMLInputElement;
  input.checked = checked;
  input.addEventListener('change', async () => {
    const want = input.checked;
    input.disabled = true;
    try {
      const r = await onChange(want);
      if (typeof r === 'boolean') input.checked = r;
    } catch (e) {
      input.checked = !want;
      flash(errText(e), 'bad');
    } finally {
      input.disabled = false;
    }
  });
  return h('label', { class: 'switch' }, input, h('span', { class: 'switch-track', 'aria-hidden': 'true' }));
}

let flashTimer: number | undefined;
/** While a saved or removed key waits for the engine: what was done, for the "restarting" line. */
let keyPending: string | null = null;
function flash(text: string | Node, tone: 'ok' | 'bad' | 'info' = 'info', action?: { label: string; run: () => void }) {
  const el = document.getElementById('flash');
  if (!el) return;
  el.className = `flash ${tone}`;
  el.replaceChildren(svg(tone === 'bad' ? icon.triangleAlert : tone === 'ok' ? icon.circleCheck : icon.info), h('span', {}, text));
  if (action) el.append(h('button', { type: 'button', class: 'btn sm', onclick: action.run }, action.label));
  el.hidden = false;
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => (el.hidden = true), action ? 12000 : 5000);
}

async function pageGeneral(): Promise<HTMLElement> {
  const s = await invoke<{ notifications: boolean; autoUpdate: boolean; autostart: boolean }>('get_settings');
  const fresh = await invoke<AppInfo>('app_state');
  info = fresh;
  const e = fresh.engine;
  const engineDesc =
    e.phase === 'ready'
      ? e.owned
        ? `Running on port ${e.port}${e.note ? `. ${e.note}` : '.'}`
        : `Using the Orchez you started in a terminal, on port ${e.port}. Quitting the app leaves it running.`
      : e.phase === 'starting'
        ? 'Starting…'
        : e.message;
  const dot = h('span', { class: `dot ${e.phase === 'ready' ? 'ok' : e.phase === 'starting' ? 'wait' : 'bad'}`, 'aria-hidden': 'true' });
  const updateBtn = h('button', { type: 'button', class: 'btn sm', onclick: async () => {
    updateBtn.disabled = true;
    updateBtn.textContent = 'Checking…';
    try {
      await invoke('check_for_updates');
    } catch {
      // the app shows its own dialog
    } finally {
      updateBtn.disabled = false;
      updateBtn.textContent = 'Check for updates';
    }
  } }, 'Check for updates');
  return h(
    'div',
    {},
    h('h1', { class: 'page-title' }, 'General'),
    h('p', { class: 'page-lede' }, 'How Orchez starts, tells you about your jobs, and stays up to date.'),
    h('h2', { class: 'list-title first' }, 'App'),
    h(
      'div',
      { class: 'list' },
      row('Open at login', 'Start Orchez in the menu bar when you log in.', toggle('autostart', s.autostart, (v) => invoke<boolean>('set_autostart', { enabled: v }), 'Open at login')),
      row('Notifications', 'When a job needs you or finishes, and the window is not in front.', toggle('notifications', s.notifications, (v) => invoke('set_setting', { key: 'notifications', value: v }), 'Notifications')),
    ),
    h('h2', { class: 'list-title' }, 'Updates'),
    h(
      'div',
      { class: 'list' },
      row('Check automatically', 'Once a day. Updates install only when you say so.', toggle('autoUpdate', s.autoUpdate, (v) => invoke('set_setting', { key: 'autoUpdate', value: v }), 'Check for updates automatically')),
      row(`Orchez ${fresh.version}`, null, updateBtn),
    ),
    h('h2', { class: 'list-title' }, 'Engine'),
    h(
      'div',
      { class: 'list' },
      row(
        'Status',
        h('span', { class: 'status-line' }, dot, engineDesc),
        h('button', { type: 'button', class: 'btn sm', disabled: e.phase === 'ready' && !e.owned, onclick: () => {
          void invoke('restart_engine');
          flash('Restarting the engine. Running jobs pick up where they left off.', 'info');
        } }, 'Restart'),
      ),
      row('Logs', h('span', { class: 'mono path' }, fresh.logDir), h('button', { type: 'button', class: 'btn sm', onclick: () => invoke('open_logs') }, `Show in ${fileManager()}`)),
    ),
  );
}

async function pageKeys(): Promise<HTMLElement> {
  const view = await invoke<{ keys: KeyInfo[]; error: string | null }>('list_keys');
  const list = h('div', { class: 'list' });

  const after = (c: KeyChange, what: string) => {
    if (c.external) flash(`${what} Orchez is using the engine you started in a terminal, which reads keys from its own environment; this key applies the next time the app runs its own.`, 'info');
    else if (c.restarted) flash(`${what} The engine restarted with it.`, 'ok');
    else if (c.active > 0)
      flash(`${what} It applies after a restart, and ${c.active} ${c.active === 1 ? 'job is' : 'jobs are'} running.`, 'info', {
        label: 'Restart now',
        run: () => void invoke('restart_engine'),
      });
    else flash(what, 'ok');
  };

  const draw = (keys: KeyInfo[]) => {
    list.replaceChildren(
      ...keys.map((k) => {
        const status = k.set ? h('span', { class: 'status-line' }, h('span', { class: 'dot ok', 'aria-hidden': 'true' }), 'Saved', h('span', { class: 'mono hint-key' }, `…${k.hint}`)) : h('span', { class: 'status-line muted' }, 'Not set');
        const actions = h('div', { class: 'row-actions' });
        const editor = h('form', { class: 'key-editor', hidden: true });
        const input = h('input', { class: 'input mono', type: 'password', autocomplete: 'off', spellcheck: 'false', placeholder: `Paste your ${k.label} key`, 'aria-label': `${k.label} API key` }) as HTMLInputElement;
        const err = h('p', { class: 'field-error', role: 'alert', hidden: true });
        const save = h('button', { type: 'submit', class: 'btn primary sm' }, 'Save');
        const open = () => {
          editor.hidden = false;
          actions.hidden = true;
          input.value = '';
          err.hidden = true;
          input.focus();
        };
        const close = () => {
          editor.hidden = true;
          actions.hidden = false;
        };
        editor.append(
          h('div', { class: 'key-input' }, input, save, h('button', { type: 'button', class: 'btn sm', onclick: close }, 'Cancel')),
          err,
          h('p', { class: 'row-desc' }, h('button', { type: 'button', class: 'link', onclick: () => openUrl(k.url) }, `Get ${/^[AEIOU]/.test(k.label) ? 'an' : 'a'} ${k.label} key`, svg(icon.arrowUpRight))),
        );
        editor.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          save.disabled = true;
          err.hidden = true;
          keyPending = `${k.label} key saved.`;
          try {
            const c = await invoke<KeyChange>('set_key', { env: k.env, value: input.value });
            input.value = '';
            after(c, `${k.label} key saved.`);
            await refresh();
          } catch (e) {
            err.textContent = errText(e);
            err.hidden = false;
          } finally {
            keyPending = null;
            save.disabled = false;
          }
        });
        input.addEventListener('keydown', (ev) => ev.key === 'Escape' && close());
        if (k.set) {
          const remove: HTMLButtonElement = h('button', { type: 'button', class: 'btn sm danger', onclick: async () => {
            // Removing waits for the engine to restart: one click at a time.
            remove.disabled = true;
            keyPending = `${k.label} key removed.`;
            try {
              const c = await invoke<KeyChange>('delete_key', { env: k.env });
              after(c, `${k.label} key removed.`);
              await refresh();
            } catch (e) {
              flash(errText(e), 'bad');
            } finally {
              keyPending = null;
              remove.disabled = false;
            }
          } }, 'Remove');
          actions.append(h('button', { type: 'button', class: 'btn sm', onclick: open }, 'Replace'), remove);
        } else actions.append(h('button', { type: 'button', class: 'btn sm', disabled: !!view.error, onclick: open }, 'Add key'));
        return h('div', { class: 'row key-row' }, h('div', { class: 'row-text' }, h('div', { class: 'row-label' }, k.label), h('div', { class: 'row-desc' }, status)), h('div', { class: 'row-control' }, actions), editor);
      }),
    );
  };
  const refresh = async () => {
    const v = await invoke<{ keys: KeyInfo[]; error: string | null }>('list_keys');
    draw(v.keys);
  };
  draw(view.keys);
  return h(
    'div',
    {},
    h('h1', { class: 'page-title' }, 'API keys'),
    h('p', { class: 'page-lede' }, `Pay per use with your own key instead of a subscription CLI. Keys are stored in your ${keychainName()}, never in a file, and passed to the engine when it starts.`),
    view.error
      ? h(
          'div',
          { class: 'banner bad' },
          svg(icon.triangleAlert),
          h('div', { class: 'banner-text' }, h('strong', {}, `Orchez can't reach your ${keychainName()}.`), h('span', {}, keychainFix()), h('span', { class: 'banner-detail' }, view.error)),
          h('button', { type: 'button', class: 'btn sm', onclick: () => document.querySelector<HTMLButtonElement>('.nav-item[aria-current="page"]')?.click() }, 'Try again'),
        )
      : null,
    list,
  );
}

async function pageCheck(): Promise<HTMLElement> {
  const panel = checkPanel({});
  void panel.run(true);
  return h('div', {}, h('div', { class: 'page-head' }, h('h1', { class: 'page-title' }, 'Setup check'), panel.button), h('p', { class: 'page-lede' }, 'What Orchez needs on this computer, and how to fix what is missing.'), panel.body);
}

function renderSettings(initial: Page) {
  const content = h('main', { class: 'settings-content', tabindex: '-1' });
  const nav = h('nav', { class: 'settings-nav', 'aria-label': 'Settings' });
  const pages: [Page, string, string][] = [
    ['general', 'General', icon.sliders],
    ['keys', 'API keys', icon.key],
    ['check', 'Setup check', icon.listChecks],
  ];
  const show = async (p: Page) => {
    for (const b of nav.querySelectorAll('button')) b.setAttribute('aria-current', b.dataset.page === p ? 'page' : 'false');
    location.hash = `#/settings/${p}`;
    content.replaceChildren(h('div', { class: 'page-loading' }, skeleton(3)));
    try {
      const page = p === 'general' ? await pageGeneral() : p === 'keys' ? await pageKeys() : await pageCheck();
      content.replaceChildren(page);
    } catch (e) {
      content.replaceChildren(h('div', { class: 'banner bad' }, svg(icon.triangleAlert), h('div', {}, errText(e))));
    }
  };
  nav.append(...pages.map(([id, label, ic]) => h('button', { type: 'button', class: 'nav-item', 'data-page': id, onclick: () => show(id) }, svg(ic), label)));
  root.replaceChildren(
    h(
      'div',
      { class: 'settings' },
      h('aside', { class: 'settings-side' }, h('div', { class: 'titlebar side-drag', 'data-tauri-drag-region': true }), nav),
      h('div', { class: 'settings-main' }, h('div', { class: 'titlebar', 'data-tauri-drag-region': true }), content, h('div', { id: 'flash', class: 'flash', hidden: true, role: 'status' })),
    ),
  );
  void show(initial);
}

// ------------------------------------------------------------------------------ boot

async function boot() {
  info = await invoke<AppInfo>('app_state');
  document.documentElement.dataset.platform = info.platform;
  const m = /^#\/settings(?:\/(\w+))?/.exec(location.hash);
  if (m) {
    document.title = 'Settings';
    renderSettings((['general', 'keys', 'check'].includes(m[1] ?? '') ? m[1] : 'general') as Page);
    await listen<string>('settings-page', (e) => renderSettings(e.payload as Page));
    // A saved or removed key restarts the engine, which takes a moment: say so meanwhile.
    await listen('keys-restarting', () => {
      if (keyPending) flash(`${keyPending} Restarting the engine…`, 'info');
    });
    return;
  }
  renderMain(info.engine);
  await listen<Phase>('engine', async (e) => {
    info = await invoke<AppInfo>('app_state');
    renderMain(e.payload);
  });
}

void boot().catch((e) => renderFailed(errText(e)));
