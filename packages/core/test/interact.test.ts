import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INTERACT_LIMITS, addNote, checkClaim, describeStep, exercisesPage, parseKey, parseReport, opensAsPage, pageFiles, pageFilesByKind, pageIcons, parseSteps, plannerAbilities, stepWaits, turnAbilities, type Step } from '../src/index.ts';

const ok = (raw: unknown): Step[] => {
  const r = parseSteps(raw);
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.steps;
};
const bad = (raw: unknown, pattern: RegExp) => {
  const r = parseSteps(raw);
  assert.ok(!r.ok, `expected ${JSON.stringify(raw)} to be refused`);
  assert.match(r.error, pattern);
};

test('the documented step forms are understood', () => {
  const steps = ok([
    { click: '#start' },
    { click: { text: 'New game' } },
    { type: 'Ada', into: '#name' },
    { press: 'ArrowRight', times: 2 },
    { press: 'shift+tab' },
    { press: 'x' },
    { waitFor: { text: 'Your move' } },
    { waitFor: '#board' },
    { expect: { selector: '#cell-1', text: 'X' } },
    { expect: { selector: '#cell-1', state: 'focused' } },
    { expect: { selector: '#name', value: 'Ada' } },
    { expect: 'X wins' },
    { open: 'about.html' },
  ]);
  assert.deepEqual(steps[0], { do: 'click', selector: '#start' });
  assert.deepEqual(steps[1], { do: 'click', text: 'New game' });
  assert.deepEqual(steps[2], { do: 'type', text: 'Ada', into: '#name' });
  assert.deepEqual(steps[3], { do: 'press', key: 'ArrowRight', times: 2 });
  assert.deepEqual(steps[4], { do: 'press', key: 'Shift+Tab', times: 1 });
  assert.deepEqual(steps[5], { do: 'press', key: 'x', times: 1 });
  assert.deepEqual(steps[6], { do: 'waitFor', text: 'Your move', timeoutMs: 5000 });
  assert.deepEqual(steps[7], { do: 'waitFor', selector: '#board', orText: true, timeoutMs: 5000 });
  assert.deepEqual(steps[8], { do: 'expect', selector: '#cell-1', text: 'X', timeoutMs: 2000 });
  assert.deepEqual(steps[9], { do: 'expect', selector: '#cell-1', state: 'focused', timeoutMs: 2000 });
  assert.deepEqual(steps[10], { do: 'expect', selector: '#name', value: 'Ada', timeoutMs: 2000 });
  assert.deepEqual(steps[11], { do: 'expect', text: 'X wins', timeoutMs: 2000 });
  assert.deepEqual(steps[12], { do: 'open', path: 'about.html' });
  // what a person reads in the Result screen
  assert.equal(describeStep(steps[0]), 'Click #start');
  assert.equal(describeStep(steps[1]), 'Click "New game"');
  assert.equal(describeStep(steps[2]), 'Type "Ada" into #name');
  assert.equal(describeStep(steps[3]), 'Press ArrowRight 2 times');
  assert.equal(describeStep(steps[8]), 'Expect #cell-1 to show "X"');
  assert.equal(describeStep(steps[9]), 'Expect #cell-1 to be focused');
  assert.equal(describeStep(steps[11]), 'Expect "X wins" on the page');
  assert.equal(describeStep(steps[12]), 'Open about.html');
});

test('an object with a steps list, and the step spelled with "do", both work', () => {
  assert.equal(ok({ steps: [{ click: '#a' }] }).length, 1);
  assert.deepEqual(ok([{ do: 'press', key: 'Enter' }]), [{ do: 'press', key: 'Enter', times: 1 }]);
});

test('bad selectors are refused before Chrome starts', () => {
  bad([{ click: '' }], /empty/);
  bad([{ click: 'a'.repeat(INTERACT_LIMITS.selector + 1) }], /too long/);
  bad([{ click: 'div[data-x="1"' }], /not a CSS selector/);
  bad([{ click: 'button:not(.a' }], /not a CSS selector/);
  bad([{ click: "a[title='x]" }], /not a CSS selector/);
  bad([{ click: '#a\u0000' }], /not a CSS selector/);
  bad([{ click: 42 }], /selector/);
  bad([{ click: { text: '' } }], /empty/);
  bad([{ click: { selector: '#a', text: 'b' } }], /either/);
  // the step number is in the error, so the agent knows which one
  bad([{ click: '#ok' }, { click: '[' }], /step 2/);
});

test('unknown actions, keys and fields are refused, and nothing half-runs', () => {
  bad([{ click: '#a' }, { eval: 'alert(1)' }], /step 2.*unknown/);
  bad([{ press: 'F5' }], /key/);
  bad([{ press: 'Control+' }], /key/);
  bad([{ press: 'Hyper+a' }], /key/);
  bad([{ press: 'ab' }], /key/);
  bad([{ press: 'Enter', times: 0 }], /times/);
  bad([{ press: 'Enter', times: 21 }], /times/);
  bad([{ expect: { selector: '#a', state: 'glowing' } }], /state/);
  // "absent" is about the element being gone: nothing to show or hold
  bad([{ expect: { selector: '#a', state: 'absent', text: 'x' } }], /absent/);
  bad([{ expect: { selector: '#a', state: 'absent', value: 'x' } }], /absent/);
  bad([{ expect: {} }], /text or a selector/);
  bad([{ type: '' }], /empty/);
  bad([{ type: 'x'.repeat(INTERACT_LIMITS.typeText + 1) }], /too long/);
  bad([{ expect: { text: 'x'.repeat(INTERACT_LIMITS.expectText + 1) } }], /too long/);
  bad('click the button', /list/);
  bad([], /no steps/);
  bad([null], /step 1/);
});

test('too many steps or key presses are refused', () => {
  ok(Array.from({ length: INTERACT_LIMITS.steps }, () => ({ press: 'Tab' })));
  bad(Array.from({ length: INTERACT_LIMITS.steps + 1 }, () => ({ press: 'Tab' })), /at most 200 steps/);
  bad(Array.from({ length: 31 }, () => ({ press: 'ArrowRight', times: 20 })), /600 key presses/);
  // typed text counts as key presses too
  bad([{ type: 'x'.repeat(500) }, { type: 'y'.repeat(150) }], /600 key presses/);
});

test('timeouts are kept within limits', () => {
  const [a, b, c] = ok([{ waitFor: { text: 'x', timeoutMs: 50 } }, { expect: { text: 'x', timeoutMs: 999_999 } }, { expect: { text: 'x', timeoutMs: 1500 } }]);
  assert.equal((a as { timeoutMs: number }).timeoutMs, 100);
  assert.equal((b as { timeoutMs: number }).timeoutMs, 10_000);
  assert.equal((c as { timeoutMs: number }).timeoutMs, 1500);
  bad([{ expect: { text: 'x', timeoutMs: 'soon' } }], /timeoutMs/);
});

test('steps can only open pages of the same folder: other sites, file: and javascript: are refused', () => {
  ok([{ open: 'about.html' }, { open: 'docs/help.html' }, { open: './game.html?level=2#top' }, { open: '/index.html' }]);
  bad([{ open: 'https://example.com/' }], /same folder/);
  bad([{ open: 'http://127.0.0.1:4317/api/runs' }], /same folder/);
  bad([{ open: '//example.com/x' }], /same folder/);
  bad([{ open: 'file:///etc/passwd' }], /same folder/);
  bad([{ open: 'javascript:alert(1)' }], /same folder/);
  bad([{ open: 'data:text/html,hi' }], /same folder/);
  bad([{ open: ' https://example.com' }], /same folder/);
  bad([{ open: '../other-run/index.html' }], /same folder/);
  bad([{ open: 'a/../../x.html' }], /same folder/);
  bad([{ open: '.git/config' }], /same folder/);
  bad([{ open: 'a\\b.html' }], /same folder/);
  bad([{ open: '' }], /empty/);
});

test('keys: names are normalised, modifiers are allowed, F-keys and words are not', () => {
  assert.deepEqual(parseKey('enter'), { key: 'Enter', modifiers: [] });
  assert.deepEqual(parseKey('Esc'), { key: 'Escape', modifiers: [] });
  assert.deepEqual(parseKey('left'), { key: 'ArrowLeft', modifiers: [] });
  assert.deepEqual(parseKey('Space'), { key: ' ', modifiers: [] });
  assert.deepEqual(parseKey('ctrl+shift+Z'), { key: 'Z', modifiers: ['Control', 'Shift'] });
  assert.deepEqual(parseKey('+'), { key: '+', modifiers: [] });
  assert.equal(parseKey('F12'), null);
  assert.equal(parseKey('Shift+Shift'), null);
  assert.equal(parseKey('hello'), null);
});

test('an empty text with a selector means the element shows nothing (an empty cell)', () => {
  const [e] = ok([{ expect: { selector: '#cell-0', text: '' } }]);
  assert.deepEqual(e, { do: 'expect', selector: '#cell-0', text: '', timeoutMs: 2000 });
  assert.equal(describeStep(e), 'Expect #cell-0 to be empty');
  // on its own, empty text says nothing about the page
  bad([{ expect: { text: '' } }], /empty/);
});

test('the report carries the steps the checker asked for', () => {
  const r = parseReport('<report>{"status":"done","summary":"s","review":{"verdict":"approve","notes":""},"verified":{"method":"interacted","how":"pressed keys"},"interact":[{"press":"ArrowRight"}]}</report>');
  assert.deepEqual(r.interact, [{ press: 'ArrowRight' }]);
  assert.equal(r.verified?.method, 'interacted');
  assert.equal(parseReport('<report>{"status":"done","summary":"s"}</report>').interact, null);
  // a plain "tried" word means the same method
  assert.equal(parseReport('<report>{"status":"done","summary":"s","verified":"tried: clicked Start"}</report>').verified?.method, 'interacted');
});

test('"tried the page" counts only when Orchez ran the steps and every one passed', () => {
  const base = { code: 'none' as const, pageChecked: true };
  // claimed, and it happened
  assert.equal(checkClaim({ method: 'interacted', how: 'pressed keys' }, { ...base, tried: true }).verified.method, 'interacted');
  // claimed, nothing ran: what's left is the page Orchez opened
  const noTry = checkClaim({ method: 'interacted', how: 'pressed keys' }, { ...base, tried: false });
  assert.equal(noTry.verified.method, 'rendered');
  assert.match(noTry.downgraded!, /Orchez did not try the page/);
  assert.equal(checkClaim({ method: 'interacted', how: '' }, { ...base, pageChecked: false, tried: false }).verified.method, 'read');
  // "looked at the page" while saying it pressed keys: nobody pressed a key
  const said = checkClaim({ method: 'rendered', how: 'Pressed the arrow keys and the cursor moved.' }, { ...base, tried: false });
  assert.equal(said.verified.method, 'read');
  assert.match(said.downgraded!, /it said it tried the page/);
  // looking at the page alone is still looking at the page
  assert.equal(checkClaim({ method: 'rendered', how: 'The board shows nine cells and the buttons are visible.' }, { ...base, tried: false }).verified.method, 'rendered');
  // a passing try is evidence even when the agent undersold it
  const up = checkClaim({ method: 'read', how: 'read app.js' }, { ...base, tried: true });
  assert.equal(up.verified.method, 'interacted');
  assert.equal(up.downgraded, null);
  assert.equal(checkClaim(null, { ...base, tried: true }).verified.method, 'interacted');
  // a claim to have run code on a turn that ran nothing still keeps a passing try
  assert.equal(checkClaim({ method: 'executed', how: 'ran tests' }, { code: 'sandbox', commandsRun: 0, pageChecked: true, tried: true }).verified.method, 'interacted');
  // running the code is kept as it is
  assert.equal(checkClaim({ method: 'executed', how: 'ran tests' }, { code: 'sandbox', commandsRun: 2, pageChecked: true, tried: true }).verified.method, 'executed');
});

test('a try only counts as trying the page when it clicked, typed or pressed something, and then checked what it did', () => {
  assert.equal(exercisesPage(ok([{ expect: { text: 'Score' } }, { waitFor: '#board' }, { open: 'about.html' }])), false);
  assert.equal(exercisesPage(ok([{ press: 'Enter' }, { expect: { text: 'Score' } }])), true);
  assert.equal(exercisesPage(ok([{ click: '#a' }, { open: 'b.html' }, { waitFor: { text: 'Page B' } }])), true);
  // a real test followed by one more action still tried the page
  assert.equal(exercisesPage(ok([{ type: 'Buy milk', into: '#todo' }, { press: 'Enter' }, { waitFor: 'Saved' }, { click: { text: 'Close' } }])), true);
  assert.equal(exercisesPage(ok([{ click: '#a' }, { expect: { selector: '#dialog', state: 'absent' } }])), true);
  // a plain string that could be an element counts only when the page showed it as text
  const typed = (n: number, matched: 'element' | 'text') => [{ n, label: '', ok: true, shot: null, matched }];
  assert.equal(exercisesPage(ok([{ click: '#a' }, { expect: 'U.S.A.' }]), typed(2, 'text')), true);
  assert.equal(exercisesPage(ok([{ click: '#a' }, { expect: 'U.S.A.' }])), false);
  assert.equal(exercisesPage(ok([{ click: '#start' }, { expect: '#board .cell' }]), typed(2, 'element')), false);
  assert.equal(exercisesPage(ok([{ click: '#start' }, { expect: '[data-ready] span' }]), typed(2, 'element')), false);
  assert.equal(exercisesPage(ok([{ type: 'hi' }, { expect: { selector: '#name', value: 'hi' } }])), true);
  // an action with nothing checked after it shows only that the page didn't crash
  assert.equal(exercisesPage(ok([{ expect: { text: 'Score' } }, { press: 'Enter' }])), false);
  assert.equal(exercisesPage(ok([{ click: '#a' }])), false);
  assert.equal(exercisesPage(ok([{ type: 'hi' }])), false);
  assert.equal(exercisesPage(ok([{ click: '#a' }, { expect: '#b' }, { press: 'Enter' }])), false);
  // only that an element is there, after an action, says nothing about what the action did
  assert.equal(exercisesPage(ok([{ click: '#go' }, { expect: { selector: 'body' } }])), false);
  assert.equal(exercisesPage(ok([{ click: '#go' }, { waitFor: '#app' }])), false);
  assert.equal(exercisesPage(ok([{ click: '#go' }, { expect: 'canvas' }, { expect: 'ul li' }, { expect: 'div.card' }])), false);
});

test('a plain string to expect is text, or, if it could be a selector, either one', () => {
  for (const text of ['Saved.', 'Game over.', 'Score', '#1 in sales', 'Done!', 'v1.2 is out', '[x Done']) assert.deepEqual(ok([{ expect: text }]), [{ do: 'expect', text, timeoutMs: 2000 }], text);
  // selectors, bare tag names, and words that only look like selectors: the element or the text passes
  for (const selector of ['#board', '.cell.cursor', 'div.card', 'button#go', '[data-ready]', 'input[type=text]', 'canvas', 'table', 'svg', 'ul li', 'ul > li', 'notes.txt', 'Vue.js', 'example.com is up', '#winning', '[x] Done', 'e.g. 5', 'U.S.A.']) {
    assert.deepEqual(ok([{ waitFor: selector }]), [{ do: 'waitFor', selector, orText: true, timeoutMs: 5000 }], selector);
  }
  // a capitalised word is text, even when it is also a tag name
  for (const text of ['Strong', 'Time', 'Progress', 'Output', 'Summary', 'Table', 'A', 'B', 'I']) assert.deepEqual(ok([{ expect: text }]), [{ do: 'expect', text, timeoutMs: 2000 }], text);
  // CSS punctuation lets Chrome decide
  for (const selector of ['div > .card', 'ul > .item', 'button:disabled', 'input:checked', 'li:first-child']) assert.deepEqual(ok([{ expect: selector }]), [{ do: 'expect', selector, orText: true, timeoutMs: 2000 }], selector);
  assert.deepEqual(ok([{ expect: 'Score: 5' }]), [{ do: 'expect', text: 'Score: 5', timeoutMs: 2000 }]);
  assert.equal(describeStep(ok([{ waitFor: '#board' }])[0]), 'Wait for #board');
  assert.equal(describeStep(ok([{ expect: 'canvas' }])[0]), 'Expect canvas on the page');
  // the stored form, shown to the checker again next time, reads back the same
  assert.deepEqual(ok([{ do: 'waitFor', selector: '#board', orText: true, timeoutMs: 3000 }]), [{ do: 'waitFor', selector: '#board', orText: true, timeoutMs: 3000 }]);
  bad([{ expect: { selector: '#a', text: 'b', orText: true } }], /orText/);
});

test('"rendered" mentioning a pressed state or typed code is still looking at the page', () => {
  const base = { code: 'none' as const, pageChecked: true, tried: false };
  for (const how of ['The toggle shows its pressed state.', 'The Bold button has aria-pressed="true" and a pressed style.', 'The board is drawn from a typed array.', 'Strongly typed code, and the grid renders.', 'Typed values are checked by the compiler.', 'The buttons show pressed colors.']) {
    assert.equal(checkClaim({ method: 'rendered', how }, base).verified.method, 'rendered', how);
  }
  for (const how of ['Clicked Start and the timer ran.', 'I typed into the name field.', 'Pressed the arrow keys and the cursor moved.', 'Tapped the menu.', 'The keyboard works.', 'I typed values into the form.', 'Clicked colors in the palette.', 'Clicked colors and the preview changed.']) {
    assert.equal(checkClaim({ method: 'rendered', how }, base).verified.method, 'read', how);
  }
});

test('the planner and the checker are told Orchez can click, type and press keys for them', () => {
  const plan = plannerAbilities({ checksRunCode: 'sandbox', workRunsCode: 'sandbox', pageCheck: true });
  assert.match(plan, /click, type and press keys/);
  assert.doesNotMatch(plan, /Nobody can use a browser or click through a page/);
  const noChrome = plannerAbilities({ checksRunCode: 'sandbox', workRunsCode: 'sandbox', pageCheck: false });
  assert.doesNotMatch(noChrome, /click, type and press keys/);
  const turn = turnAbilities({ code: 'none', pageCheck: 'given', verifying: true });
  assert.match(turn, /"interact"/);
  assert.match(turn, /"press"/);
  assert.match(turn, /"expect"/);
  assert.match(turn, /at most 200 steps/);
  // a wrong expectation sends good work back, so the checker is told how to write sure ones
  assert.match(turn, /start fresh/);
  assert.match(turn, /whose turn it is/);
  // a build turn is not told about it: it can't ask for steps
  assert.doesNotMatch(turnAbilities({ code: 'none', pageCheck: 'none', verifying: false }), /"interact"/);
  // nor a check whose page could not be opened
  assert.doesNotMatch(turnAbilities({ code: 'none', pageCheck: 'failed', verifying: true }), /"interact"/);
});

test('a step that starts after the page broke fails at once, and its call failing later is not left unhandled', async () => {
  const unhandled: unknown[] = [];
  const seen = (err: unknown) => unhandled.push(err);
  process.on('unhandledRejection', seen);
  try {
    const waits = stepWaits();
    waits.broke('the page crashed');
    // Chrome answers the call only later, with an error (the session closing its socket, say)
    const late = new Promise((_, rej) => setTimeout(() => rej(new Error('WebSocket closed')), 20));
    await assert.rejects(waits.within(late, 1000, 'the click'), /the page crashed/);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(unhandled.map(String), []);
  } finally {
    process.off('unhandledRejection', seen);
  }
});

test('the files a page loads are its scripts, styles and media, missing ones too, not the pages it links to', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orchez-pagefiles-'));
  try {
    for (const f of ['app.js', 'style.css', 'about.html', 'favicon.png', 'logo.png', 'lazy.png', 'my file.js', '100%.js', 'clip.mp4']) writeFileSync(join(dir, f), 'x');
    writeFileSync(
      join(dir, 'index.html'),
      '<link rel="icon" href="favicon.png"><link rel="canonical" href="about.html"><link rel="stylesheet" href="style.css"><script src="app.js"></script><script src="my%20file.js"></script><script src="100%25.js"></script><a href="about.html">About</a><img src="logo.png"><img src="missing.png"><img data-src="lazy.png"><video src="clip.mp4"></video>',
    );
    // missing.png is gone, but git knows who deleted it
    assert.deepEqual(pageFiles(dir, 'index.html').sort(), ['100%.js', 'app.js', 'clip.mp4', 'index.html', 'logo.png', 'missing.png', 'my file.js', 'style.css']);
    // code and data first, media apart: a logo is blamed only when no code changed
    const kinds = pageFilesByKind(dir, 'index.html');
    assert.deepEqual(kinds.code.sort(), ['100%.js', 'app.js', 'index.html', 'my file.js', 'style.css']);
    assert.deepEqual(kinds.media.sort(), ['clip.mp4', 'logo.png', 'missing.png']);
    // the page's icons, which Chrome fetches by itself
    assert.deepEqual(pageIcons(dir, 'index.html'), ['favicon.png']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('whether Chrome shows a file of the folder or downloads it, by the type the site server sends', () => {
  for (const path of ['about.html', 'about.htm?x=1#top', 'notes.txt', 'data.json', 'logo.svg', 'photo.png', 'docs/', '', 'readme.md']) assert.equal(opensAsPage(path), true, path);
  for (const path of ['scores.csv', 'data.bin', 'archive.zip', 'font.woff2', 'noextension']) assert.equal(opensAsPage(path), false, path);
});

test('a note that grows keeps the newest finding whole, trimming the oldest words', () => {
  const old = `first finding ${'x'.repeat(3990)}`;
  const note = addNote(old, 'Checker also found: the score is not saved.');
  assert.ok(note.length <= 4000, String(note.length));
  assert.ok(note.endsWith('Checker also found: the score is not saved.'));
  assert.ok(!note.includes('first finding'), 'the oldest words go first');
  assert.equal(addNote(null, 'only'), 'only');
  assert.equal(addNote('a', 'b'), 'a\n\nb');
});
