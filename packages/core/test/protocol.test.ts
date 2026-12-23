import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askToSay, decide, isNothing, parseFileBlocks, parseLooseJson, parseReport, protocolInstructions, verdictOf } from '../src/protocol.ts';
import { WORDINGS } from './wordings.ts';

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

const BOARD = [
  { id: 'T1', title: 'Build the grid' },
  { id: 'T2', title: 'Final check' },
];
const report = (fields: Record<string, unknown>, status = 'done') => parseReport(`<report>${JSON.stringify({ status, summary: 'Tried it.', ...fields })}</report>`, { tasks: BOARD });

test('every wording of the fifth review comes to the verdict and the decision the rules say, for a check', () => {
  assert.ok(WORDINGS.length >= 188, `${WORDINGS.length} rows`);
  const wrong: string[] = [];
  for (const w of WORDINGS) {
    const r = report(w.report);
    const d = decide(r, 'check', w.tried);
    const to = d.kind === 'finding' ? (d.problems.find((p) => p.task)?.task ?? null) : null;
    const got = { verdict: r.review?.verdict ?? null, decision: d.kind, to, problems: r.sendBack.length, vouches: d.kind === 'clean' && d.vouches };
    const want = { verdict: w.verdict, decision: w.decision, to: w.to, problems: w.problems, vouches: w.vouches };
    if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${w.name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  }
  assert.deepEqual(wrong, []);
});

test('a review decides the same way, except that no verdict at all is unclear', () => {
  for (const w of WORDINGS.filter((x) => !x.report.sendBack)) {
    const d = decide(report(w.report), 'review', w.tried);
    const want = w.verdict === null && w.tried !== 'failed' ? 'unclear' : w.decision;
    assert.equal(d.kind, want, w.name);
  }
});

test('a verdict is one of the verdict words, whatever the case, punctuation, emoji or spaces; anything more is unclear', () => {
  for (const v of ['approve', 'Approved.', 'APPROVED!', ' lgtm 👍', 'LGTM', 'pass', 'Passed ✅', 'ok', 'OK.', '**Approved**', 'accept', 'Accepted', 'Approved — looks good', 'LGTM: no issues found', 'approve - all good']) assert.equal(verdictOf(v), 'approve', v);
  for (const v of ['changes', 'Request changes', 'request_changes', 'Changes requested.', 'reject', 'Rejected', 'fail', 'FAILED', 'needs work', 'Needs-work']) assert.equal(verdictOf(v), 'changes', v);
  for (const v of ['approved?', 'Approve? The timer never stops.', 'Approved. The timer keeps running after game over.', 'Approved, no issues found', 'Approved — but the timer runs on', 'done', 'Works great!', 'partial', 'OK-ish', '✅', '', 'approve with changes']) assert.equal(verdictOf(v), 'unclear', v);
});

test('notes with no verdict are an unclear verdict; an empty review is none', () => {
  assert.deepEqual(report({ review: { notes: 'The timer keeps running.' } }).review, { verdict: 'unclear', text: '', notes: 'The timer keeps running.' });
  assert.equal(report({ review: { verdict: '', notes: '' } }).review, null);
  // a verdict at the top level counts the same
  assert.equal(report({ verdict: 'approve', notes: 'Footer is a bit tight.' }).review?.verdict, 'approve');
  // notes are kept as written, capped
  assert.equal(report({ review: { verdict: 'changes', notes: 'x'.repeat(5000) } }).review!.notes.length, 2000);
});

test('sendBack entries: an object, a string, a map or a list; nothing words are no entry, every other entry is kept whole', () => {
  const sb = (v: unknown) => report({ sendBack: v }).sendBack.map(({ task, notes, unreadable }) => ({ task, notes, ...(unreadable ? { unreadable } : {}) }));
  assert.deepEqual(sb({ task: 'T1', notes: 'Remove the key handler.' }), [{ task: 'T1', notes: 'Remove the key handler.' }]);
  assert.deepEqual(sb('T2'), [{ task: 'T2', notes: '' }]);
  assert.deepEqual(sb({ task: 'T1' }), [{ task: 'T1', notes: '' }]);
  assert.deepEqual(sb('T1: the score is not saved'), [{ task: 'T1', notes: 'the score is not saved' }]);
  assert.deepEqual(sb({ T1: 'Timer keeps running.', T2: 'none' }), [{ task: 'T1', notes: 'Timer keeps running.' }]);
  assert.deepEqual(sb({ T1: { notes: 'Timer keeps running.' } }), [{ task: 'T1', notes: 'Timer keeps running.' }]);
  assert.deepEqual(sb([{ task: 'T1', notes: 'Score.' }, 'T3: Help is wrong.', 'n/a']), [{ task: 'T1', notes: 'Score.' }, { task: 'T3', notes: 'Help is wrong.' }]);
  for (const k of ['issue', 'problem', 'description', 'details', 'finding', 'message', 'reason', 'why']) assert.deepEqual(sb({ task: 'T1', [k]: 'Timer keeps running.' }), [{ task: 'T1', notes: 'Timer keeps running.' }], k);
  assert.deepEqual(sb({ task: 'T1', notes: ['Timer keeps running.', 'Score lost.'] }), [{ task: 'T1', notes: 'Timer keeps running.\nScore lost.' }]);
  // an object with nothing Orchez knows is kept as it is
  assert.deepEqual(sb({ foo: 'bar' }), [{ task: null, notes: '{"foo":"bar"}' }]);
  // a task field that isn't one id is kept, with the notes
  assert.deepEqual(sb({ task: 'T1 or T2', notes: 'Score lost' }), [{ task: null, notes: 'Score lost', unreadable: 'T1 or T2' }]);
  assert.deepEqual(sb({ task: 'T01', notes: 'Score lost' }), [{ task: 'T1', notes: 'Score lost' }]);
  // nothing words, on the whole entry: no entry
  for (const v of ['none', 'N/A', 'no', 'false', false, null, 'null', '-', '', [], {}, { task: 'none' }, { task: 'n/a', notes: '' }, { task: 'T1', notes: 'none' }, { task: 'T1', notes: 'All good ✅' }, { task: 'T1', notes: 'LGTM 👍' }, { task: 'T1', notes: '' }, 'T1 - none', { notes: 'No issues found 🎉' }]) assert.deepEqual(sb(v), [], JSON.stringify(v));
  // the task's own title after its id is its address
  for (const task of ['T1 (Build grid)', 'T1 — Build the grid (index.html)', 'T1: Build the grid', 'T1 Build the keyboard grid']) assert.deepEqual(sb({ task, notes: 'none' }), [], task);
  assert.deepEqual(sb({ task: 'T1 (Build the grid)', notes: 'Broken.' }), [{ task: 'T1', notes: 'Broken.' }]);
  // words that aren't the title, with notes that say nothing, are still kept
  assert.deepEqual(sb({ task: 'T1: The score is not saved after reload.', notes: '' }), [{ task: 'T1', notes: 'The score is not saved after reload.' }]);
  // anything else is an entry, however clean it sounds: what it comes to is the verdict's call
  for (const v of ['Nothing needs fixing.', 'Works without errors.', 'T1 is fine', { task: 'T1', notes: 'No issues found (checked keyboard and mouse).' }]) assert.equal(sb(v).length, 1, JSON.stringify(v));
});

test('the decision: a failed try or "changes" is a finding; "approve" alone is clean; anything else is unclear', () => {
  const d = (fields: Record<string, unknown>, tried: 'passed' | 'failed' | null = 'passed', kind: 'review' | 'check' = 'check', status = 'done') => decide(report(fields, status), kind, tried);
  assert.deepEqual(d({ review: { verdict: 'approve', notes: 'The footer is tight.' } }), { kind: 'clean', remark: 'The footer is tight.', vouches: true });
  // a check that said nothing at all reopens nothing, but doesn't vouch
  assert.deepEqual(d({}), { kind: 'clean', remark: '', vouches: false });
  assert.equal(d({}, null).kind, 'clean');
  assert.equal(d({}, 'passed', 'review').kind, 'unclear');
  assert.equal(d({ review: { verdict: 'approve' } }, 'failed').kind, 'finding');
  assert.equal(d({ review: { verdict: 'changes', notes: 'x' } }).kind, 'finding');
  assert.equal(d({ review: { verdict: 'changes' }, sendBack: { task: 'T1', notes: 'x' } }).kind, 'finding');
  // approved with problems, or not done: unclear, and why
  const both = d({ review: { verdict: 'approve' }, sendBack: { task: 'T9', notes: 'Score lost' } });
  assert.equal(both.kind, 'unclear');
  assert.match(both.kind === 'unclear' ? `${both.why} | ${both.received}` : '', /approved and also listed problems \| verdict "approve"; sendBack "\{\\"task\\":\\"T9\\",\\"notes\\":\\"Score lost\\"\}"/);
  assert.equal(d({ review: { verdict: 'approve' } }, 'passed', 'check', 'in_progress').kind, 'unclear');
  assert.equal(d({ review: { verdict: 'approve' } }, 'passed', 'review', 'blocked').kind, 'unclear');
  // a review's status doesn't matter unless it is blocked
  assert.equal(d({ review: { verdict: 'approve' } }, 'passed', 'review', 'in_progress').kind, 'clean');
  // problems with no verdict: unclear, never a finding by themselves
  assert.equal(d({ sendBack: { task: 'T1', notes: 'Nothing needs fixing.' } }).kind, 'unclear');
});


const plain = (json: string) => parseReport(`<report>${json}</report>`, { tasks: BOARD });

test('only "approve" vouches: a check with no verdict is clean only when it said nothing else, and not after being asked', () => {
  const check = (json: string, asked = false) => decide(plain(json), 'check', 'passed', { asked });
  // nothing said: reopens nothing, uses no round, but doesn't vouch
  assert.deepEqual(check('{"status":"done","summary":"Tried it."}'), { kind: 'clean', remark: '', vouches: false });
  // anything else said is unclear, and asked about
  for (const json of [
    '{"status":"done","summary":"Tested the game.","notes":"Reset button does nothing (T1)."}',
    '{"status":"done","summary":"s","review":"changes"}',
    '{"status":"done","summary":"s","review":"fail"}',
    '{"status":"done","summary":"s","issues":["T1: reset does nothing"]}',
    '{"status":"done","summary":"s","findings":[{"task":"T1","notes":"reset does nothing"}]}',
    '{"status":"done","summary":"s","passed":false}',
    '{"status":"done","summary":"s","review":{"approved":false}}',
    '{"status":"done","summary":"s","review":{"result":"fail"}}',
    '{"status":"done","summary":"s","review":{"decision":"changes"}}',
    '{"status":"done","summary":"s","review":{"status":"changes","comments":"Reset broken"}}',
    '{"status":"done","summary":"s","sendback":[{"task":"T1","notes":"Reset broken"}]}',
  ]) assert.notEqual(check(json).kind, 'clean', json);
  // the verdict in other common shapes
  assert.equal(check('{"status":"done","summary":"s","review":"changes"}').kind, 'finding');
  assert.equal(check('{"status":"done","summary":"s","review":{"decision":"changes"}}').kind, 'finding');
  assert.equal(check('{"status":"done","summary":"s","review":{"result":"fail"}}').kind, 'finding');
  assert.equal(check('{"status":"done","summary":"s","review":"approve"}').kind, 'clean');
  assert.deepEqual(plain('{"status":"done","summary":"s","review":{"status":"changes","comments":"Reset broken"}}').review, { verdict: 'changes', text: 'changes', notes: 'Reset broken' });
  // problems in other lists, and "sendback" in any case
  assert.deepEqual(plain('{"status":"done","summary":"s","review":"changes","SendBack":{"task":"T1","notes":"x"},"issues":["T1: y"],"problems":[{"task":"T1","problem":"z"}],"comments":["w"]}').sendBack.map((p) => [p.task, p.notes]), [['T1', 'x'], ['T1', 'y'], ['T1', 'z'], [null, 'w']]);
  // notes beside an approval, at the top level or as review comments, are a remark
  assert.deepEqual(check('{"status":"done","summary":"s","review":{"verdict":"approve","comments":"Footer is tight."}}'), { kind: 'clean', remark: 'Footer is tight.', vouches: true });
  assert.deepEqual(check('{"status":"done","summary":"s","review":{"verdict":"approve"},"notes":"Footer is tight."}'), { kind: 'clean', remark: 'Footer is tight.', vouches: true });
  // a verdict that is an object is quoted as JSON, not "[object Object]"
  const obj = check('{"status":"done","summary":"s","review":{"verdict":{"ok":true}}}');
  assert.ok(obj.kind === 'unclear' && obj.received.includes('\\"ok\\":true') && !obj.received.includes('[object Object]'), JSON.stringify(obj));
  // the answer to an ask that is still not structured is unclear again, never clean
  const after = check('{"status":"done","summary":"still broken"}', true);
  assert.equal(after.kind, 'unclear');
  assert.match(after.kind === 'unclear' ? after.received : '', /summary "still broken"/);
});

test('a report pieced together from broken JSON is never clean; its problems and multi-word verdicts are read', () => {
  const broken = (rest: string) => parseReport(`<report>{"status":"done","summary":"The "Reset" button does nothing"${rest}}</report>`, { tasks: BOARD });
  const sb = broken(',"sendBack":[{"task":"T1","notes":"Reset does nothing"}]');
  assert.equal(sb.salvaged, true);
  assert.deepEqual(sb.sendBack.map((p) => [p.task, p.notes]), [['T1', 'Reset does nothing']]);
  assert.equal(decide(sb, 'check', 'passed').kind, 'unclear');
  const rc = broken(',"review":{"verdict":"request changes","notes":"fix"},"sendBack":"T1: reset"');
  assert.equal(rc.review?.verdict, 'changes');
  const d = decide(rc, 'check', 'passed');
  assert.equal(d.kind, 'finding');
  assert.equal(d.kind === 'finding' ? d.problems[0]?.task : null, 'T1');
  // an approval read from broken JSON is asked about, not taken
  assert.equal(decide(broken(',"review":{"verdict":"approve"}'), 'check', 'passed').kind, 'unclear');
  assert.equal(decide(broken(',"review":{"verdict":"approve"}'), 'review', 'passed').kind, 'unclear');
  assert.equal(decide(broken(''), 'check', 'passed').kind, 'unclear');
});

test('status: a review’s is ignored unless blocked; a check’s finished, success or missing status with a verdict is done; the ask quotes it and says "status": "done"', () => {
  for (const st of ['done', 'finished', 'approved', 'success', 'complete', 'passed']) assert.equal(plain(`{"status":"${st}","summary":"s"}`).status, 'done', st);
  assert.equal(plain('{"summary":"s","review":{"verdict":"approve"}}').status, 'done');
  assert.equal(plain('{"summary":"s"}').status, 'in_progress');
  assert.equal(decide(plain('{"status":"finished","summary":"s","review":{"verdict":"approve"}}'), 'check', 'passed').kind, 'clean');
  const wip = decide(plain('{"status":"working","summary":"s","review":{"verdict":"approve"}}'), 'check', 'passed');
  assert.equal(wip.kind, 'unclear');
  assert.match(wip.kind === 'unclear' ? `${wip.why} | ${wip.received}` : '', /status was "working" \| status "working"/);
  assert.match(askToSay('check'), /"status": "done"/);
  assert.match(askToSay('review'), /"status": "done"/);
});

test('"nothing" is whole phrases only, joined or not: "No issues — all good" is nothing, "No issues except reset" is not', () => {
  for (const v of ['No issues — all good.', 'N/A - all good', 'Nothing to send back — all checks pass', '0', 'none', 'All good ✅']) assert.equal(isNothing(v), true, v);
  for (const v of ['No issues except reset', 'All good but the timer', 'none of the keys work', 'no']) assert.equal(isNothing(v), v === 'no', v);
});

test('concerns, acceptance ticks and an approach are fields Orchez reads: a clean approval that has them stays clean', () => {
  const top = report({ review: { verdict: 'approve' }, concerns: [{ text: 'Reset is slow', level: 'worth-a-look' }], acceptance: [{ id: 'A1', met: true, evidence: 'clicked it' }], approach: { picked: 'a grid of buttons' } });
  assert.deepEqual(top.other, []);
  assert.equal(top.concerns.length, 1);
  assert.equal(top.acceptance.length, 1);
  assert.equal(top.approach?.picked, 'a grid of buttons');
  assert.equal(decide(top, 'check', 'passed').kind, 'clean');
  const inside = report({ review: { verdict: 'approve', concerns: ['Reset is slow'], acceptance: [{ id: 'A1', met: true, evidence: 'clicked it' }] } });
  assert.equal(inside.review?.verdict, 'approve');
  assert.equal(inside.concerns.length, 1);
  assert.equal(decide(inside, 'review', null).kind, 'clean');
});
