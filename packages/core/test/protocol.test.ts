import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFileBlocks, parseLooseJson, parseReport, protocolInstructions } from '../src/protocol.ts';

test('parses a normal report', () => {
  const r = parseReport('did stuff\n<report>\n{"status":"done","summary":"ok","messages":[{"to":"ui","body":"ready"}]}\n</report>');
  assert.equal(r.status, 'done');
  assert.equal(r.wellFormed, true);
  assert.deepEqual(r.messages, [{ to: 'ui', body: 'ready' }]);
});

test('uses the last report, tolerates fences and trailing commas', () => {
  const r = parseReport('<report>{"status":"blocked"}</report> later <report>\n```json\n{"status":"completed","summary":"x",}\n```\n</report>');
  assert.equal(r.status, 'done');
});

test('review verdicts are normalised', () => {
  assert.equal(parseReport('<report>{"status":"done","review":{"verdict":"Approved"}}</report>').review?.verdict, 'approve');
  assert.equal(parseReport('<report>{"status":"done","review":{"verdict":"needs work","notes":"n"}}</report>').review?.verdict, 'changes');
});

test('missing report becomes an unfinished turn, not a crash', () => {
  const r = parseReport('I wrote the file.\n<file path="a.txt">x</file>');
  assert.equal(r.wellFormed, false);
  assert.equal(r.status, 'in_progress');
  assert.equal(r.summary, 'I wrote the file.');
});

test('bare JSON status at the end is accepted', () => {
  assert.equal(parseReport('done. {"status": "done", "summary": "s"}').status, 'done');
});

test('file blocks, with and without inner fences', () => {
  const files = parseFileBlocks('<file path="index.html">\n<h1>x</h1>\n</file>\n<file path="src/a.js">\n```js\nconst a = 1;\n```\n</file>');
  assert.deepEqual(files, [
    { path: 'index.html', content: '<h1>x</h1>\n' },
    { path: 'src/a.js', content: 'const a = 1;\n' },
  ]);
});

test('loose JSON ignores prose around the object', () => {
  assert.deepEqual(parseLooseJson('Sure! {"a": [1, 2,], "b": "}"} hope that helps {'), { a: [1, 2], b: '}' });
});

test('salvages a report with unescaped quotes in the summary (seen in a real run)', () => {
  const text = 'T2 layout is fine.\n\n<report>\n{"status":"done","summary":"The status line "Player X\'s turn" is there.","review":{"verdict":"approve","notes":"Looks "good"."}}\n</report>';
  const r = parseReport(text);
  assert.equal(r.wellFormed, true);
  assert.equal(r.status, 'done');
  assert.equal(r.review?.verdict, 'approve');
  assert.equal(r.summary, 'The status line "Player X\'s turn" is there.');
  assert.equal(r.review?.notes, 'Looks "good".');
});

test('a check can approve and still name concerns for the person', () => {
  const r = parseReport('<report>{"status":"done","summary":"ok","review":{"verdict":"approve","notes":""},"concerns":["At width 1 a wide character becomes a space.", "  ", 3]}</report>');
  // Plain strings are worth a look: only a concern the check calls "info" is folded away.
  assert.deepEqual(r.concerns, [
    { text: 'At width 1 a wide character becomes a space.', level: 'worth-a-look' },
    { text: '3', level: 'worth-a-look' },
  ]);
  assert.deepEqual(parseReport('<report>{"status":"done","summary":"ok","concerns":"Only one"}</report>').concerns, [{ text: 'Only one', level: 'worth-a-look' }]);
  assert.deepEqual(parseReport('<report>{"status":"done","summary":"ok"}</report>').concerns, []);
  assert.match(protocolInstructions('agentic', { verifying: true }), /"concerns": \[\{"text": "\.\.\.", "level": "blocking" \| "worth-a-look" \| "info"\}\]/);
  assert.doesNotMatch(protocolInstructions('agentic', {}), /"concerns"/);
});
