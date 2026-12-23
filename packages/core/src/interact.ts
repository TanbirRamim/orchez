import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openPageSession, type PageSession } from './render.ts';
import { opensAsPage, pageIcons } from './site.ts';

/**
 * Interaction checks: a reviewer or a check task lists steps in its report ("click Start",
 * "press ArrowRight", "expect X to be on the page"), and after its turn Orchez tries them on
 * the page in its own headless Chrome, with a screenshot after each step. Orchez decides
 * pass or fail, not the agent, so "the keyboard works" counts as tested only when a key was
 * pressed and the page did what the step expected.
 *
 * The steps come from model output, so they are untrusted: `parseSteps` refuses anything
 * outside a small, fixed vocabulary before Chrome starts, and the steps never run script in
 * the page. They drive real mouse and key events, and read the page from an isolated world
 * the page's own scripts can't reach. The page stays on its own server: the same network
 * guards as the page check (render.ts), and `open` takes only paths inside the folder.
 */

export const INTERACT_LIMITS = {
  steps: 200,
  /** Key presses in all: `press` times `times`, plus every typed character. */
  presses: 600,
  selector: 300,
  typeText: 500,
  expectText: 300,
  path: 300,
  timeoutMin: 100,
  timeoutMax: 10_000,
  /** How long one click, key or page load may take before the page counts as hung. */
  stepMs: 5_000,
  /** The whole try, from Chrome's start to the last screenshot. */
  totalMs: 180_000,
} as const;

/** `hidden`: on the page but not shown. `absent`: nothing matches the selector (removed, or never there). */
export type StepState = 'visible' | 'hidden' | 'absent' | 'focused' | 'checked' | 'unchecked' | 'enabled' | 'disabled';
const STATES: StepState[] = ['visible', 'hidden', 'absent', 'focused', 'checked', 'unchecked', 'enabled', 'disabled'];

export type Step =
  | { do: 'click'; selector: string }
  | { do: 'click'; text: string }
  | { do: 'type'; text: string; into?: string }
  | { do: 'press'; key: string; times: number }
  /** `orText`: a plain string that could be a selector or text ("canvas", "Vue.js"): either one passes. */
  | { do: 'waitFor' | 'expect'; selector?: string; text?: string; value?: string; state?: StepState; orText?: true; timeoutMs: number }
  | { do: 'open'; path: string };

export type ParsedSteps = { ok: true; steps: Step[] } | { ok: false; error: string };

class StepError extends Error {}

// --- Keys --------------------------------------------------------------------------------

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  return: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  left: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  up: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  right: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  down: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

const MODIFIERS: Record<string, { name: string; bit: number }> = {
  alt: { name: 'Alt', bit: 1 },
  option: { name: 'Alt', bit: 1 },
  control: { name: 'Control', bit: 2 },
  ctrl: { name: 'Control', bit: 2 },
  meta: { name: 'Meta', bit: 4 },
  cmd: { name: 'Meta', bit: 4 },
  command: { name: 'Meta', bit: 4 },
  shift: { name: 'Shift', bit: 8 },
};

/** One printable character (no control characters). */
const printable = (c: string) => [...c].length === 1 && !/[\p{Cc}\p{Cs}]/u.test(c);

function charKey(c: string): KeyDef {
  const up = c.toUpperCase();
  if (/^[a-z]$/i.test(c)) return { key: c, code: `Key${up}`, keyCode: up.charCodeAt(0), text: c };
  if (/^[0-9]$/.test(c)) return { key: c, code: `Digit${c}`, keyCode: c.charCodeAt(0), text: c };
  return { key: c, code: '', keyCode: 0, text: c };
}

/** "Shift+Tab", "ctrl+z", "Enter", "x": the key and its modifiers, or null if it isn't allowed. */
export function parseKey(raw: string): { key: string; modifiers: string[] } | null {
  if (typeof raw !== 'string' || !raw || raw.length > 40) return null;
  // "+" alone, or ending in "++" (Shift++), is the plus key.
  const parts = raw === '+' ? ['+'] : raw.endsWith('++') ? [...raw.slice(0, -2).split('+'), '+'] : raw.split('+');
  const last = parts.pop()!;
  const modifiers: string[] = [];
  for (const p of parts) {
    const m = MODIFIERS[p.trim().toLowerCase()];
    if (!m || modifiers.includes(m.name)) return null;
    modifiers.push(m.name);
  }
  const named = NAMED[last.toLowerCase()] ?? (last === ' ' ? NAMED[' '] : undefined);
  if (named) return { key: named.key, modifiers };
  if (printable(last)) return { key: last, modifiers };
  return null;
}

function keyDef(key: string): KeyDef {
  return Object.values(NAMED).find((d) => d.key === key) ?? charKey(key);
}

// --- Parsing -----------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * A light check that a selector is CSS-shaped: no control characters, quotes closed, brackets
 * balanced. The browser has the last word ("not a valid selector" fails the step there).
 */
function selector(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new StepError(`${what} must be a CSS selector`);
  const s = v.trim();
  if (!s) throw new StepError(`${what} is empty`);
  if (s.length > INTERACT_LIMITS.selector) throw new StepError(`${what} is too long (at most ${INTERACT_LIMITS.selector} characters)`);
  if (/[\p{Cc}]/u.test(s)) throw new StepError(`${what} is not a CSS selector`);
  const stack: string[] = [];
  let quote: string | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '[' || c === '(') stack.push(c === '[' ? ']' : ')');
    else if (c === ']' || c === ')') {
      if (stack.pop() !== c) throw new StepError(`${what} is not a CSS selector`);
    }
  }
  if (quote || stack.length) throw new StepError(`${what} is not a CSS selector`);
  return s;
}

function text(v: unknown, what: string, max: number): string {
  if (typeof v !== 'string' && typeof v !== 'number') throw new StepError(`${what} must be text`);
  const s = String(v);
  if (!s.trim()) throw new StepError(`${what} is empty`);
  if (s.length > max) throw new StepError(`${what} is too long (at most ${max} characters)`);
  if (/[\p{Cc}]/u.test(s.replace(/\n/g, ''))) throw new StepError(`${what} has control characters`);
  return s;
}

/** A page of the same folder, by relative path. Anything that could leave the folder is refused. */
function pagePath(v: unknown): string {
  if (typeof v !== 'string') throw new StepError('"open" must be a path such as "about.html"');
  if (!v.trim()) throw new StepError('"open" is empty');
  const raw = v;
  const leave = () => new StepError(`"open" can only open a page of the same folder, by a relative path such as "about.html" (not ${JSON.stringify(raw.slice(0, 80))})`);
  if (raw.length > INTERACT_LIMITS.path || raw !== raw.trim() || /[\p{Cc}\\]/u.test(raw)) throw leave();
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//')) throw leave();
  const path = raw.replace(/[?#].*$/, '');
  const segs = path.replace(/^\/+/, '').split('/');
  if (segs.some((s) => s === '..' || (s.startsWith('.') && s !== '.'))) throw leave();
  // The final word: it must resolve to the same origin.
  const base = 'http://127.0.0.1:1/';
  if (new URL(raw, base).origin !== new URL(base).origin) throw leave();
  return raw;
}

function timeout(v: unknown, fallback: number): number {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new StepError('"timeoutMs" must be a number of milliseconds');
  return Math.min(INTERACT_LIMITS.timeoutMax, Math.max(INTERACT_LIMITS.timeoutMin, Math.round(v)));
}

/** Tag names a checker may write bare, as a selector ("canvas", "ul li"). */
const TAGS = new Set(
  'a abbr article aside audio b blockquote body button canvas caption code dd details dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hr i iframe img input label legend li main mark meter nav ol optgroup option output p picture pre progress section select small span strong sub summary sup svg table tbody td template textarea tfoot th thead time tr ul video'.split(' '),
);

/**
 * Could this plain string be a selector: "#board", ".cell", "div.card", "[data-x]", lowercase tag
 * names ("canvas", "ul > li"; "Table" or "Strong" is a word), or CSS with a combinator or a
 * pseudo-class ("div > .card", "button:disabled"), which Chrome then decides on.
 */
const selectorShaped = (s: string) =>
  /^(?:[a-z][\w-]*)?(?:[#.][a-z_-][\w-]*|\[[a-z_-])/i.test(s) || s.split(/\s*[\s>+~]\s*/).every((w) => TAGS.has(w)) || /[\w\])*]\s*[>~+]\s*[\w#.[*:]/.test(s) || /[\w\])]:[a-z-]+/i.test(s);

/**
 * A plain string: text on the page ("Saved."), or, if it could also be a selector ("canvas",
 * "#board", but also "Vue.js" or "U.S.A."), either one: the step passes if an element matches
 * or the words are on the page. Chrome decides whether it is a valid selector.
 */
function plain(kind: 'waitFor' | 'expect', v: string, timeoutMs: number): Step {
  if (selectorShaped(v.trim())) {
    try {
      return { do: kind, selector: selector(v, `"${kind}"`), orText: true, timeoutMs };
    } catch (err) {
      if (!(err instanceof StepError)) throw err;
      // not even CSS-shaped ("[x Done"): it is text
    }
  }
  return { do: kind, text: text(v, `"${kind}"`, INTERACT_LIMITS.expectText), timeoutMs };
}

function check(kind: 'waitFor' | 'expect', v: unknown): Step {
  const fallback = kind === 'waitFor' ? 5_000 : 2_000;
  if (typeof v === 'string') return plain(kind, v, fallback);
  if (!isObj(v)) throw new StepError(`"${kind}" must be text or {"selector": ..., "text": ...}`);
  const known = new Set(['selector', 'text', 'value', 'state', 'timeoutMs', 'orText']);
  const extra = Object.keys(v).find((k) => !known.has(k));
  if (extra) throw new StepError(`"${kind}" has an unknown field "${extra}"`);
  // The stored form of a plain string, as the checker is shown it again.
  if (v.orText !== undefined) {
    if (v.orText !== true || typeof v.selector !== 'string' || v.text !== undefined || v.value !== undefined || v.state !== undefined) throw new StepError(`"${kind}" orText goes only with a selector`);
    return { do: kind, selector: selector(v.selector, `"${kind}" selector`), orText: true, timeoutMs: timeout(v.timeoutMs, fallback) };
  }
  if (v.selector === undefined && v.text === undefined) throw new StepError(`"${kind}" needs text or a selector`);
  const out: Step & { do: 'waitFor' | 'expect' } = { do: kind, timeoutMs: fallback };
  if (v.selector !== undefined) out.selector = selector(v.selector, `"${kind}" selector`);
  // With a selector, "" means the element shows nothing (an empty cell); on its own it means nothing.
  if (v.text !== undefined) out.text = v.text === '' && out.selector ? '' : text(v.text, `"${kind}" text`, INTERACT_LIMITS.expectText);
  if (v.value !== undefined) {
    if (!out.selector) throw new StepError(`"${kind}" value needs a selector`);
    if (typeof v.value !== 'string' && typeof v.value !== 'number') throw new StepError(`"${kind}" value must be text`);
    out.value = String(v.value).slice(0, INTERACT_LIMITS.expectText);
  }
  if (v.state !== undefined) {
    if (!out.selector) throw new StepError(`"${kind}" state needs a selector`);
    if (!STATES.includes(v.state as StepState)) throw new StepError(`"${kind}" state must be one of ${STATES.join(', ')}`);
    out.state = v.state as StepState;
    if (out.state === 'absent' && (out.text !== undefined || out.value !== undefined)) throw new StepError(`"${kind}" state "absent" can't have text or a value: nothing is there to show them`);
  }
  out.timeoutMs = timeout(v.timeoutMs, fallback);
  // Keep the field order stable for people reading the stored steps.
  const { do: d, selector: sel, text: t, value, state, timeoutMs } = out;
  return { do: d, ...(sel !== undefined ? { selector: sel } : {}), ...(t !== undefined ? { text: t } : {}), ...(value !== undefined ? { value } : {}), ...(state ? { state } : {}), timeoutMs };
}

function parseOne(raw: unknown): Step {
  if (!isObj(raw)) throw new StepError('is not a step');
  // {"do": "press", "key": "Enter"} is the same as {"press": "Enter"}.
  let o = raw;
  if (typeof raw.do === 'string') {
    const { do: action, ...rest } = raw;
    if (action === 'click') o = { click: rest.selector !== undefined && rest.text === undefined ? rest.selector : rest };
    else if (action === 'type') o = { type: rest.text, ...(rest.into !== undefined ? { into: rest.into } : {}) };
    else if (action === 'press') o = { press: rest.key, ...(rest.times !== undefined ? { times: rest.times } : {}) };
    else if (action === 'open') o = { open: rest.path };
    else o = { [action]: rest };
  }
  const actions = Object.keys(o).filter((k) => ['click', 'type', 'press', 'waitFor', 'wait_for', 'expect', 'open'].includes(k));
  if (actions.length !== 1) throw new StepError(`has an unknown action (use click, type, press, waitFor, expect or open)`);
  const action = actions[0];
  const v = o[action];
  switch (action) {
    case 'click': {
      if (typeof v === 'string') return { do: 'click', selector: selector(v, '"click"') };
      if (!isObj(v)) throw new StepError('"click" must be a selector or {"text": ...}');
      if ((v.selector === undefined) === (v.text === undefined)) throw new StepError('"click" takes either a selector or a text, not both');
      return v.selector !== undefined ? { do: 'click', selector: selector(v.selector, '"click" selector') } : { do: 'click', text: text(v.text, '"click" text', INTERACT_LIMITS.expectText).trim() };
    }
    case 'type': {
      const t = text(v, '"type"', INTERACT_LIMITS.typeText);
      return o.into !== undefined ? { do: 'type', text: t, into: selector(o.into, '"into"') } : { do: 'type', text: t };
    }
    case 'press': {
      const k = typeof v === 'string' ? parseKey(v) : null;
      if (!k) throw new StepError(`"press" needs a key such as Enter, Tab, Escape, ArrowRight, Space or one character, optionally with Shift+, Control+, Alt+ or Meta+ (not ${JSON.stringify(String(v).slice(0, 40))})`);
      const times = o.times === undefined ? 1 : o.times;
      if (typeof times !== 'number' || !Number.isInteger(times) || times < 1 || times > 20) throw new StepError('"times" must be a whole number from 1 to 20');
      return { do: 'press', key: [...k.modifiers, k.key === ' ' ? 'Space' : k.key].join('+'), times };
    }
    case 'waitFor':
    case 'wait_for':
      return check('waitFor', v);
    case 'expect':
      return check('expect', v);
    default:
      return { do: 'open', path: pagePath(v) };
  }
}

/**
 * Does this check say what the page shows (text, a value, a state), not only that an element is
 * there? A plain string that could be either counts when the page showed it as text.
 */
const asserts = (s: Step, tried: TriedStep | undefined) => {
  if (s.do !== 'expect' && s.do !== 'waitFor') return false;
  if (s.orText) return tried?.matched === 'text';
  return s.text !== undefined || s.value !== undefined || s.state !== undefined;
};

/**
 * Did the steps try the page: do something to it (click, type, press) and then check what it
 * did (expect, waitFor), whatever comes after? Only looking isn't trying it; an action with
 * nothing checked after it shows only that the page didn't crash, and so does a check that an
 * element is there ("#app", "#board .cell"), which may have held before the action too.
 * `tried`: the steps as Orchez ran them, which say how a plain string matched.
 */
export function exercisesPage(steps: Step[], tried: TriedStep[] = []): boolean {
  const first = steps.findIndex((s) => s.do === 'click' || s.do === 'type' || s.do === 'press');
  return first >= 0 && steps.some((s, i) => i > first && asserts(s, tried.find((t) => t.n === i + 1)));
}

/** The report's "interact" field: a list of steps, or {"steps": [...]}. All or nothing. */
export function parseSteps(raw: unknown): ParsedSteps {
  const list = isObj(raw) && Array.isArray(raw.steps) ? raw.steps : raw;
  if (!Array.isArray(list)) return { ok: false, error: '"interact" must be a list of steps' };
  if (!list.length) return { ok: false, error: '"interact" has no steps' };
  if (list.length > INTERACT_LIMITS.steps) return { ok: false, error: `"interact" can have at most ${INTERACT_LIMITS.steps} steps (it has ${list.length})` };
  const steps: Step[] = [];
  let presses = 0;
  for (let i = 0; i < list.length; i++) {
    try {
      const s = parseOne(list[i]);
      presses += s.do === 'press' ? s.times : s.do === 'type' ? [...s.text].length : 0;
      steps.push(s);
    } catch (err) {
      if (!(err instanceof StepError)) throw err;
      return { ok: false, error: `step ${i + 1} ${err.message}` };
    }
  }
  if (presses > INTERACT_LIMITS.presses) return { ok: false, error: `"interact" can have at most ${INTERACT_LIMITS.presses} key presses in all (it asks for ${presses})` };
  return { ok: true, steps };
}

const q = (s: string, max = 60) => `"${s.length > max ? `${s.slice(0, max - 1)}…` : s}"`;

/** A step the way a person reads it: "Press ArrowRight 2 times". */
export function describeStep(s: Step): string {
  switch (s.do) {
    case 'click':
      return 'selector' in s ? `Click ${s.selector}` : `Click ${q(s.text)}`;
    case 'type':
      return `Type ${q(s.text)}${s.into ? ` into ${s.into}` : ''}`;
    case 'press':
      return `Press ${s.key}${s.times > 1 ? ` ${s.times} times` : ''}`;
    case 'open':
      return `Open ${s.path}`;
    default: {
      const verb = s.do === 'waitFor' ? 'Wait for' : 'Expect';
      if (!s.selector) return `${verb} ${q(s.text!)} on the page`;
      const bits: string[] = [];
      if (s.text !== undefined) bits.push(s.text === '' ? 'to be empty' : `to show ${q(s.text)}`);
      if (s.value !== undefined) bits.push(`to have the value ${q(s.value)}`);
      if (s.state) bits.push(`to be ${s.state}`);
      return s.do === 'waitFor' ? `Wait for ${s.selector}${bits.length ? ` ${bits.join(' and ')}` : ''}` : `Expect ${s.selector}${bits.length ? ` ${bits.join(' and ')}` : ' on the page'}`;
    }
  }
}

// --- Running -----------------------------------------------------------------------------

export interface TriedStep {
  /** 0 is opening the page; the agent's steps start at 1. */
  n: number;
  label: string;
  ok: boolean;
  /** What went wrong, in words. */
  error?: string;
  /** The screenshot's file name in the shots folder (`3.jpg`), or null. */
  shot: string | null;
  /** A plain string that could be an element or text: which one the page showed. */
  matched?: 'element' | 'text';
}

export interface PageTry {
  entry: string;
  /**
   * passed: every step did what it expected. failed: the page didn't (a step failed, the page
   * hung, crashed or left its address). error: Orchez couldn't try it (Chrome didn't start or
   * died); that's not the page's fault.
   */
  outcome: 'passed' | 'failed' | 'error';
  steps: TriedStep[];
  /** Steps not run because an earlier one failed. */
  skipped: number;
  /** Why the try stopped, for `error`. */
  error: string | null;
  /** Console errors while trying. */
  errors: string[];
  blocked: string[];
  /** The folder's files the page asked for while it was tried (scripts, data, pages it opened), missing ones too. */
  served?: string[];
  /** The images, fonts and media it asked for, but not its icons, which Chrome fetches by itself. */
  media?: string[];
  ms: number;
}

export interface TryOptions {
  bin?: string;
  /** Where the screenshots go: `0.jpg`, `1.jpg`, ... New files only. */
  shotsDir?: string;
  signal?: AbortSignal;
  onSpawn?: (pid: number, profile?: string) => void;
  stepMs?: number;
  totalMs?: number;
  /** For tests: the page session, once Chrome is up. */
  onSession?: (s: PageSession) => void;
}

/** The page stopped answering, or crashed: the step fails, and Chrome goes. */
class PageBroke extends Error {}
/** A step's work didn't finish in its time. */
class Hung extends PageBroke {}
/** Chrome didn't start opening the page at all, twice: the machine or Chrome, not the page. */
class ChromeSlow extends Error {}
/** The page didn't do what the step expected. */
class StepFail extends Error {}
/** The step itself is wrong (a selector the browser can't parse): the checker's mistake, not the page's. */
class BadStep extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Runs in an isolated world: the page's DOM, none of the page's scripts or overrides.
const LIB = `
  const clean = (t) => String(t == null ? '' : t).replace(/\\s+/g, ' ').trim();
  const low = (t) => clean(t).toLowerCase();
  const vis = (el) => { if (!el || !el.getBoundingClientRect) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const short = (t) => { const c = clean(t); return c.length > 60 ? c.slice(0, 59) + '…' : c; };
  const name = (el) => { if (!el || el === document.body) return 'the page'; if (el === document.documentElement) return 'the page'; const tag = el.tagName.toLowerCase(); return tag + (el.id ? '#' + el.id : '') + (el.classList && el.classList.length ? '.' + [...el.classList].slice(0, 2).join('.') : ''); };
  const all = (sel) => { try { return [...document.querySelectorAll(sel)]; } catch (e) { return null; } };
  const labelOf = (el) => low(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || '');
  const byText = (want) => {
    want = low(want);
    const sel = 'button, a, summary, label, [role=button], [role=link], [role=tab], [role=menuitem], [role=option], [role=checkbox], [role=radio], [role=switch], [role=gridcell], [role=cell], input[type=button], input[type=submit], input[type=reset], [onclick], [tabindex], td, th, li';
    const cands = [...document.querySelectorAll(sel)].filter(vis);
    // Exact labels first, a control's and then any element's; "contains" only when nothing says exactly that.
    const exact = cands.find((el) => labelOf(el) === want);
    if (exact) return exact;
    const any = [...(document.body ? document.body.querySelectorAll('*') : [])].filter((el) => vis(el) && low(el.innerText) === want);
    const leaf = any.find((el) => !any.some((o) => o !== el && el.contains(o)));
    if (leaf) return leaf;
    return cands.find((el) => labelOf(el).includes(want)) || null;
  };
`;

const FIND_POINT = `function (sel, text) {
  ${LIB}
  let el;
  if (sel) {
    const els = all(sel);
    if (!els) return { bad: sel + ' is not a valid CSS selector' };
    el = els.find(vis) || els[0];
    if (!el) return { error: sel + ' is not on the page' };
  } else {
    el = byText(text);
    if (!el) return { error: 'nothing on the page says "' + short(text) + '"' };
  }
  if (!vis(el)) return { error: name(el) + ' is on the page but not visible' };
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const top = document.elementFromPoint(x, y);
  if (top && top !== el && !el.contains(top) && !top.contains(el)) return { error: name(el) + ' is covered by ' + name(top) + ', so a click lands there' };
  return { x, y };
}`;

const CHECK = `function (sel, text, value, state, either) {
  ${LIB}
  if (either) {
    const els = all(sel);
    if (els && els.length) return { ok: true, via: 'element' };
    // As text, whole words: "table" is not in "Timetable".
    const hay = low(document.body ? document.body.innerText : ''), want = low(sel), w = /[\\p{L}\\p{N}]/u;
    const edge = (c) => !!c && w.test(c);
    for (let i = hay.indexOf(want); i >= 0; i = hay.indexOf(want, i + 1)) {
      if (!(w.test(want[0]) && edge(hay[i - 1])) && !(w.test(want[want.length - 1]) && edge(hay[i + want.length]))) return { ok: true, via: 'text' };
    }
    return { ok: false, why: '"' + short(sel) + '" is not on the page' + (els ? ', as an element or as text' : '') };
  }
  if (!sel) {
    const body = low(document.body ? document.body.innerText : '');
    return body.includes(low(text)) ? { ok: true } : { ok: false, why: '"' + short(text) + '" is not on the page' };
  }
  const els = all(sel);
  if (!els) return { bad: sel + ' is not a valid CSS selector' };
  if (state === 'absent') return els.length ? { ok: false, why: sel + ' is on the page' + (els.some(vis) ? '' : ' (hidden)') } : { ok: true };
  if (!els.length) return { ok: false, why: sel + ' is not on the page' + (state === 'hidden' ? ' (use "absent" for something that should be gone)' : '') };
  const active = document.activeElement;
  const on = (el) => el.checked === true || ['aria-checked', 'aria-pressed', 'aria-selected'].some((a) => el.getAttribute(a) === 'true');
  const off = (el) => el.disabled === true || el.getAttribute('aria-disabled') === 'true';
  const why = (el) => {
    const shown = el.innerText || el.textContent || el.value || '';
    if (text === '' && clean(shown) !== '') return sel + ' is not empty: it shows "' + short(shown) + '"';
    if (text != null && text !== '' && !low(shown).includes(low(text))) return sel + ' shows "' + short(shown) + '"';
    if (value != null && String(el.value) !== value) return sel + ' has the value "' + short(el.value == null ? '' : el.value) + '"';
    if (state === 'visible' && !vis(el)) return sel + ' is not visible';
    if (state === 'hidden' && vis(el)) return sel + ' is visible';
    if (state === 'focused' && !(el === active || el.contains(active))) return sel + ' is not focused (focus is on ' + name(active) + ')';
    if (state === 'checked' && !on(el)) return sel + ' is not checked';
    if (state === 'unchecked' && on(el)) return sel + ' is checked';
    if (state === 'disabled' && !off(el)) return sel + ' is not disabled';
    if (state === 'enabled' && off(el)) return sel + ' is disabled';
    return null;
  };
  const reasons = els.map(why);
  return reasons.some((r) => r === null) ? { ok: true } : { ok: false, why: reasons[0] + (els.length > 1 ? ' (and ' + (els.length - 1) + ' more like it)' : '') };
}`;

const SETTLE = `function () { return new Promise((r) => requestAnimationFrame(() => setTimeout(r, 60))); }`;

/**
 * A step's waits on the page. `within` gives a step's work `ms` before the page counts as hung;
 * once the page has broken (`broke`: it crashed), every wait fails at once, and so does any wait
 * that starts later. Each wait is taken off the list when it ends, so nothing stays attached to
 * the crash or its timer after the step.
 */
export function stepWaits() {
  let brokeWith: string | null = null;
  const waiting = new Set<(why: string) => void>();
  const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
    new Promise<T>((res, rej) => {
      // The call may still fail after the wait is over (Chrome's late answer, the socket closing):
      // it always has a handler, or that failure would end the whole process.
      p.catch(() => undefined);
      if (brokeWith) return rej(new PageBroke(brokeWith));
      const done = () => {
        clearTimeout(timer);
        waiting.delete(broke);
      };
      const broke = (why: string, hung = false) => {
        done();
        rej(hung ? new Hung(why) : new PageBroke(why));
      };
      const timer = setTimeout(() => broke(`the page stopped responding: ${what} did not finish within ${Math.round(ms / 100) / 10} s`, true), ms);
      waiting.add(broke);
      p.then(
        (v) => {
          done();
          res(v);
        },
        (err) => {
          done();
          rej(err);
        },
      );
    });
  return {
    within,
    broke(why: string) {
      brokeWith = why;
      for (const w of [...waiting]) w(why);
    },
  };
}

/**
 * Try the steps on the page: open `entry` from `dir` (served like the page check), run each
 * step, and take a screenshot after it. Stops at the first failing step.
 */
export async function tryPage(dir: string, entry: string, steps: Step[], opts: TryOptions = {}): Promise<PageTry> {
  const started = Date.now();
  const stepMs = opts.stepMs ?? INTERACT_LIMITS.stepMs;
  const totalMs = opts.totalMs ?? INTERACT_LIMITS.totalMs;
  const tried: TriedStep[] = [];
  // The page's own icons: Chrome fetches them by itself, so they say nothing about the page.
  let icons: string[] = [];
  try {
    icons = pageIcons(dir, entry);
  } catch {
    // no markup to read: no icons
  }
  const result = (outcome: PageTry['outcome'], error: string | null, s?: PageSession): PageTry => ({
    entry,
    outcome,
    steps: tried,
    skipped: Math.min(steps.length, Math.max(0, steps.length - (tried.length - 1))),
    error,
    errors: s?.errors ?? [],
    blocked: s?.blocked ?? [],
    served: s ? [...s.served] : [],
    media: s ? s.media.filter((f) => !icons.includes(f)) : [],
    ms: Date.now() - started,
  });
  let session: PageSession;
  try {
    session = await openPageSession(dir, {
      bin: opts.bin,
      limitMs: totalMs,
      limitMessage: `trying the page took longer than ${Math.round(totalMs / 1000)} s in all`,
      signal: opts.signal,
      onSpawn: opts.onSpawn,
    });
  } catch (err) {
    if (opts.signal?.aborted) throw new Error('Stopped');
    return result('error', `Orchez could not start Chrome to try the page: ${(err as Error).message.split('\n')[0]}`);
  }
  const { page, origin } = session;
  opts.onSession?.(session);
  let shooting = false;

  const waits = stepWaits();
  const { within } = waits;
  void session.crashed.then((why) => waits.broke(why));

  /** Wait for one of these page events, then stop listening. */
  const event = (names: string[], ms: number, what: string) => {
    const offs: (() => void)[] = [];
    return within(new Promise<void>((res) => offs.push(...names.map((n) => page.on(n, () => res())))), ms, what).finally(() => offs.forEach((off) => off()));
  };

  /** The page moved to another document while Orchez was reading it (a link, a form, a timer). */
  const moved = (err: unknown) => !(err instanceof PageBroke) && /navigated or closed|Cannot find context|context was destroyed|Execution context/i.test((err as Error)?.message ?? '');
  const loadedSoon = () => event(['Page.loadEventFired', 'Page.frameStoppedLoading'], stepMs, 'loading the next page');

  // One isolated world per document: made the first time Orchez reads the page, and again once
  // the page has moved to another document (Chrome drops the old one then). Same-document moves
  // (a #hash) keep it.
  let world: number | null = null;
  page.on('Runtime.executionContextsCleared', () => (world = null));
  page.on('Page.frameNavigated', (e) => {
    if (!e.frame?.parentId) world = null;
  });
  page.on('Runtime.executionContextDestroyed', (e) => {
    if (e.executionContextId === world) world = null;
  });
  const worldId = async () => {
    if (world === null) {
      const tree = await page.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
      world = (await page.send<{ executionContextId: number }>('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'orchez-try' })).executionContextId;
    }
    return world;
  };

  // If the page moves on mid-call, wait for the new page and ask once more, in a new world.
  const call = async <T>(fn: string, args: unknown[], ms: number, what: string): Promise<T> => {
    try {
      return await callOnce<T>(fn, args, ms, what);
    } catch (err) {
      if (!moved(err)) throw err;
      await Promise.race([loadedSoon(), sleep(1500)]);
      await sleep(150);
      world = null;
      return callOnce<T>(fn, args, ms, what);
    }
  };
  const callOnce = async <T>(fn: string, args: unknown[], ms: number, what: string): Promise<T> =>
    within(
      (async () => {
        const r = await page.send('Runtime.callFunctionOn', {
          functionDeclaration: fn,
          executionContextId: await worldId(),
          arguments: args.map((value) => ({ value })),
          returnByValue: true,
          awaitPromise: true,
        });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value as T;
      })(),
      ms,
      what,
    );

  const settle = () => call(SETTLE, [], stepMs, 'drawing the page after the step');

  const navigate = async (path: string, what: string, first = false) => {
    const url = new URL(path.replace(/^\/+/, ''), `${origin}/`).href;
    if (!url.startsWith(`${origin}/`)) throw new StepFail(`${path} is not a page of this folder`);
    // The open is over when the main frame has loaded the document it ends on: the one this open
    // committed, or one that replaced it while it loaded (location.replace or location.href in
    // the head, a meta refresh). The documents are kept in the order they committed, so with two
    // opens under way (the retry below) the load of one committed before ours never counts.
    const order: string[] = [];
    const loads = new Set<string>();
    let main: string | null = null;
    let here = '';
    // A move to another document the loaded one asked for (a meta refresh, a script) that hasn't
    // committed or stopped yet: the open isn't over until it has. A move within the document (a
    // #hash, pushState) or to a javascript: URL loads nothing, so it is no move here.
    let moving: 'asked' | 'loading' | null = null;
    let settleAsk: ReturnType<typeof setTimeout> | undefined;
    let woke = () => {};
    const ours = (frameId?: string) => !main || frameId === main;
    const elsewhere = (url?: string) => {
      if (!url || !/^https?:/i.test(url)) return false;
      return !here || url.split('#')[0] !== here.split('#')[0];
    };
    const offNav = page.on('Page.frameNavigated', (e: { frame?: { id?: string; parentId?: string; loaderId?: string; url?: string } }) => {
      if (!e.frame || e.frame.parentId) return;
      main = e.frame.id ?? main;
      here = e.frame.url ?? here;
      moving = null;
      if (e.frame.loaderId && order.at(-1) !== e.frame.loaderId) order.push(e.frame.loaderId);
      woke();
    });
    const offWithin = page.on('Page.navigatedWithinDocument', (e: { frameId?: string; url?: string }) => {
      if (!ours(e.frameId)) return;
      here = e.url ?? here;
      if (moving === 'asked') moving = null;
      woke();
    });
    const offLoad = page.on('Page.loadEventFired', () => {
      const current = order.at(-1);
      if (current) loads.add(current);
      woke();
    });
    const offAsk = [
      page.on('Page.frameRequestedNavigation', (e: { frameId?: string; url?: string }) => {
        if (ours(e.frameId) && elsewhere(e.url)) asked();
      }),
      page.on('Page.frameScheduledNavigation', (e: { frameId?: string; delay?: number; url?: string }) => {
        if (ours(e.frameId) && (e.delay ?? 0) <= 1 && elsewhere(e.url)) asked(500 + (e.delay ?? 0) * 1000);
      }),
      page.on('Page.frameStartedLoading', (e: { frameId?: string }) => {
        if (ours(e.frameId) && moving === 'asked') moving = 'loading';
      }),
      // A move that stopped without a new document (refused, or off the page's server).
      page.on('Page.frameStoppedLoading', (e: { frameId?: string }) => {
        if (ours(e.frameId) && moving === 'loading') moving = null;
        woke();
      }),
    ];
    // A move that never starts loading within half a second of when it was due (Chrome dropped it) is no move.
    function asked(ms = 500) {
      moving = 'asked';
      clearTimeout(settleAsk);
      settleAsk = setTimeout(() => {
        if (moving === 'asked') moving = null;
        woke();
      }, ms);
    }
    const loaded = (loaderId: string) =>
      new Promise<void>((res) => {
        woke = () => {
          // The newest document at or after ours has loaded, and it isn't moving on.
          if (order.indexOf(loaderId) >= 0 && loads.has(order.at(-1)!) && !moving) res();
        };
        woke();
      });
    const go = () => page.send<{ loaderId?: string; errorText?: string }>('Page.navigate', { url });
    try {
      // Page.navigate answers once Chrome has the page's response and starts on the document,
      // before any of the page's own script runs; a page that hangs while it loads fails below,
      // waiting for its load. So on the very first open, a Page.navigate that doesn't answer in
      // time is Chrome or a busy machine: it is asked once more, and if that doesn't answer
      // either, the try is an error, not a failure of the page. Chrome may still go through with
      // the first open: it then refuses the second (ERR_ABORTED), and the first's answer counts.
      let nav: { loaderId?: string; errorText?: string };
      if (!first) nav = await within(go(), stepMs, what);
      else {
        const one = go();
        nav = await within(one, stepMs, what).catch(async (err) => {
          if (!(err instanceof Hung)) throw err;
          const slow = (e: unknown) => (e instanceof Hung ? new ChromeSlow(`Chrome did not start opening ${path} within ${Math.round(stepMs / 100) / 10} s, twice; the computer may be busy. That is not the page's fault`) : e);
          const two = await within(go(), stepMs, what).catch((again) => {
            throw slow(again);
          });
          if (!two.errorText) return two;
          // Both refused: the first open hung and the second was cancelled. That is Chrome.
          return within(one, stepMs, what).then(
            (late) => {
              if (late.errorText) throw new ChromeSlow(`Chrome did not open ${path}: the first open hung and both were refused (${late.errorText}); the computer may be busy. That is not the page's fault`);
              return late;
            },
            (again) => {
              throw slow(again);
            },
          );
        });
      }
      // Chrome refused it: the page stays where it was. A file Chrome would download (a .csv, a
      // .zip) ends as ERR_ABORTED: asking to open it is the checker's mistake, not the page's. A
      // page that cancels the open itself (a reload loop, say) ends the same way: that is the page.
      if (nav.errorText && /ERR_ABORTED|download/i.test(nav.errorText) && !opensAsPage(path)) throw new BadStep(`Chrome could not open ${path} (${nav.errorText}): it is a file to download, not a page`);
      if (nav.errorText) throw new StepFail(`Chrome could not open ${path} (${nav.errorText})`);
      // No loader: the same page at another #hash. Nothing loads, so there is nothing to wait for.
      if (nav.loaderId) {
        await within(loaded(nav.loaderId), 10_000, `loading ${path}`);
        await sleep(300); // scripts that run after load
        // The page asked to move on right after it loaded (a meta refresh, a timer at 0): wait for that page.
        if (moving || !loads.has(order.at(-1)!)) await within(loaded(nav.loaderId), 10_000, `loading ${path}`);
      }
    } finally {
      offNav();
      offWithin();
      offLoad();
      offAsk.forEach((off) => off());
      clearTimeout(settleAsk);
    }
    await settle();
  };

  const stayed = async () => {
    const tree = await within(page.send<{ frameTree: { frame: { url: string } } }>('Page.getFrameTree'), stepMs, 'reading the address');
    const url = tree.frameTree.frame.url;
    if (url !== origin && !url.startsWith(`${origin}/`)) throw new StepFail(`the page left its own address (it went to ${url.slice(0, 120)}), and Orchez only tries the page's own folder`);
  };

  const mouse = async (x: number, y: number) => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await within(page.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 }), stepMs, 'the click');
    }
  };

  const key = async (k: string, modifiers: string[]) => {
    const d = keyDef(k);
    const bits = modifiers.reduce((b, m) => b | (Object.values(MODIFIERS).find((x) => x.name === m)?.bit ?? 0), 0);
    // With Control, Alt or Meta held, a key is a shortcut and types nothing.
    const types = d.text !== undefined && !(bits & 7);
    await within(page.send('Input.dispatchKeyEvent', { type: types ? 'keyDown' : 'rawKeyDown', modifiers: bits, key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, ...(types ? { text: d.text, unmodifiedText: d.text } : {}) }), stepMs, `pressing ${k}`);
    await within(page.send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: bits, key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode }), stepMs, `pressing ${k}`);
  };

  const click = async (sel: string | null, txt: string | null) => {
    const p = await call<{ x?: number; y?: number; error?: string; bad?: string }>(FIND_POINT, [sel, txt], stepMs, 'finding what to click');
    if (p.bad) throw new BadStep(p.bad);
    if (p.error) throw new StepFail(p.error);
    await mouse(p.x!, p.y!);
  };

  const shoot = async (n: number): Promise<string | null> => {
    if (!opts.shotsDir) return null;
    shooting = true;
    try {
      const shot = await within(page.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 70 }), stepMs, 'the screenshot');
      mkdirSync(opts.shotsDir, { recursive: true });
      const file = `${n}.jpg`;
      writeFileSync(join(opts.shotsDir, file), Buffer.from(shot.data, 'base64'), { flag: 'wx' });
      return file;
    } catch (err) {
      if (err instanceof PageBroke) return null;
      throw err;
    } finally {
      shooting = false;
    }
  };

  const run = async (s: Step) => {
    switch (s.do) {
      case 'click':
        await click('selector' in s ? s.selector : null, 'text' in s ? s.text : null);
        break;
      case 'type':
        if (s.into) await click(s.into, null);
        for (const ch of s.text) {
          if (ch === '\n') await key('Enter', []);
          else await key(ch, []);
        }
        break;
      case 'press': {
        const k = parseKey(s.key)!;
        for (let i = 0; i < s.times; i++) await key(k.key, k.modifiers);
        break;
      }
      case 'open':
        await navigate(s.path, `opening ${s.path}`);
        return;
      default: {
        const until = Date.now() + s.timeoutMs;
        for (;;) {
          const r = await call<{ ok: boolean; why?: string; bad?: string; via?: 'element' | 'text' }>(CHECK, [s.selector ?? null, s.text ?? null, s.value ?? null, s.state ?? null, !!s.orText], stepMs, 'reading the page');
          if (r.bad) throw new BadStep(r.bad);
          if (r.ok) return r.via;
          if (Date.now() >= until) throw new StepFail(`${r.why}${s.do === 'waitFor' ? ` after ${s.timeoutMs / 1000} s` : ''}`);
          await sleep(100);
        }
        return;
      }
    }
    await settle();
  };

  let current: TriedStep | null = null;
  try {
    await within(page.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }), stepMs, 'setting the window size');
    // Key events reach the page as if its window had focus, as it would for a person.
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);
    current = { n: 0, label: `Open ${entry}`, ok: false, shot: null };
    await navigate(entry, `opening ${entry}`, true);
    current.ok = true;
    current.shot = await shoot(0);
    tried.push(current);
    for (let i = 0; i < steps.length; i++) {
      current = { n: i + 1, label: describeStep(steps[i]), ok: false, shot: null };
      const via = await run(steps[i]);
      if (via) current.matched = via;
      await stayed();
      current.ok = true;
      current.shot = await shoot(i + 1);
      tried.push(current);
    }
    current = null;
    return result('passed', null, session);
  } catch (err) {
    if (opts.signal?.aborted || session.ended() === 'Stopped') throw new Error('Stopped');
    const ended = session.ended();
    if (current && !tried.includes(current)) tried.push(current);
    // The step in hand didn't finish, even if it passed and only its screenshot failed.
    if (current) current.ok = false;
    if (err instanceof ChromeSlow) {
      current!.error = err.message;
      return result('error', err.message, session);
    }
    if (err instanceof StepFail || err instanceof BadStep || err instanceof PageBroke || ended) {
      const why = ended ?? (err as Error).message;
      current!.error = why;
      // A hung or crashed page can't take a screenshot; don't wait for one.
      if (!(err instanceof PageBroke) && !ended && !shooting) current!.shot = await shoot(current!.n).catch(() => null);
      if (err instanceof BadStep) return { ...result('error', `step ${current!.n} could not be run: ${why}`, session) };
      // Out of time in all: the steps asked for more than one try may take, not the page's fault.
      if (ended) return result('error', why, session);
      return result('failed', null, session);
    }
    // The connection to Chrome went away without a reason of ours: Chrome itself stopped.
    if (current) current.error = 'Chrome stopped while Orchez was trying this step';
    return result('error', `Chrome stopped while Orchez was trying the page (${(err as Error).message.split('\n')[0]})`, session);
  } finally {
    await session.close();
  }
}

/** The result of a try, as the note that goes with a task sent back. */
export function tryFailureNote(t: PageTry, opts: { by: string; shotPath?: string | null }): string {
  const failed = t.steps.find((s) => !s.ok);
  if (!failed) return '';
  const passed = t.steps.filter((s) => s.ok && s.n > 0).length;
  const lines = [
    `Orchez tried the page as ${opts.by} asked, and step ${failed.n} failed: ${failed.label}. ${failed.error ?? ''}`.trim(),
    passed ? `The ${passed} step${passed === 1 ? '' : 's'} before it passed.` : '',
    t.skipped ? `${t.skipped} step${t.skipped === 1 ? ' was' : 's were'} not tried after it.` : '',
    t.errors.length ? `Console errors while trying: ${t.errors.slice(0, 3).join(' | ')}` : '',
    opts.shotPath ? `Screenshot of the failed step: ${opts.shotPath}` : '',
    'If the page is right and the step expected the wrong thing, don\'t change working code: say so, and why, in a message to the checker.',
  ];
  return lines.filter(Boolean).join('\n');
}

/** The try as lines for the activity feed and the CLI. */
export function trySummary(t: PageTry): string {
  const n = t.steps.filter((s) => s.n > 0).length + t.skipped;
  if (t.outcome === 'passed') return `Tried ${t.entry}: all ${n} step${n === 1 ? '' : 's'} passed`;
  if (t.outcome === 'error') return `Could not try ${t.entry}: ${t.error ?? 'unknown error'}`;
  const f = t.steps.find((s) => !s.ok)!;
  return `Tried ${t.entry}: step ${f.n} of ${n} failed (${f.label}: ${f.error ?? 'failed'})`;
}

