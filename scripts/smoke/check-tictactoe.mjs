// Plays the generated game in a real DOM and checks every rule the job asked for.

import { readFileSync } from 'node:fs';

// Needs jsdom, which is not a project dependency: npm i --no-save jsdom
const { JSDOM } = await import('jsdom');

const html = readFileSync(process.argv[2], 'utf8');
const results = [];
const check = (name, ok, detail = '') => results.push({ name, ok, detail });

function fresh() {
  const dom = new JSDOM(html, { runScripts: 'dangerously' });
  const d = dom.window.document;
  const cells = [...d.querySelectorAll('.cell')];
  const status = () => d.getElementById('status').textContent.trim();
  const click = (i) => cells[i].click();
  const restart = () => d.getElementById('restart').click();
  return { d, cells, status, click, restart };
}

let g = fresh();
check('9 cells', g.cells.length === 9);
check('starts with X to move', /X/.test(g.status()) && /turn/i.test(g.status()), g.status());
g.click(4);
check('X placed in clicked cell', g.cells[4].textContent === 'X');
check('turn passes to O', /O/.test(g.status()), g.status());
g.click(4);
check('taken square is ignored', g.cells[4].textContent === 'X' && /O/.test(g.status()), g.status());

// every winning line, for both players. Loser moves are chosen so they can never form a line.
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];
const winsIn = (cells, p) => LINES.some((l) => l.every((i) => cells[i] === p));
function combos(arr, k) {
  if (k === 0) return [[]];
  return arr.flatMap((x, i) => combos(arr.slice(i + 1), k - 1).map((c) => [x, ...c]));
}
for (const line of LINES) {
  for (const winner of ['X', 'O']) {
    g = fresh();
    const others = [...Array(9).keys()].filter((i) => !line.includes(i));
    const need = winner === 'X' ? 2 : 3;
    const loserMoves = combos(others, need).find((c) => !LINES.some((l) => l.every((i) => c.includes(i))));
    const seq = winner === 'X'
      ? [line[0], loserMoves[0], line[1], loserMoves[1], line[2]]
      : [loserMoves[0], line[0], loserMoves[1], line[1], loserMoves[2], line[2]];
    seq.forEach(g.click);
    const ok = new RegExp(`${winner}.*win`, 'i').test(g.status());
    const highlighted = line.every((i) => g.cells[i].classList.contains('win'));
    const empty = g.cells.findIndex((c) => !c.textContent);
    if (empty >= 0) g.click(empty);
    const frozen = (empty < 0 || g.cells[empty].textContent === '') && new RegExp(`${winner}.*win`, 'i').test(g.status());
    check(`${winner} wins on ${line}`, ok && highlighted && frozen, `${g.status()} highlighted=${highlighted} frozen=${frozen}`);
  }
}

// draw: X O X / X O O / O X X
g = fresh();
[0,1,2,4,3,5,7,6,8].forEach(g.click);
check('draw detected', /draw/i.test(g.status()), g.status());

// A full board where X's 9th move completes a line must be a win, not a draw.
function findNinthMoveWin() {
  const perm = (a) => a.length <= 1 ? [a] : a.flatMap((x, i) => perm([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p]));
  for (const order of perm([0,1,2,3,4,5,6,7,8])) {
    const b = Array(9).fill('');
    let early = false;
    for (let m = 0; m < 9; m++) {
      b[order[m]] = m % 2 ? 'O' : 'X';
      if (m < 8 && (winsIn(b, 'X') || winsIn(b, 'O'))) { early = true; break; }
    }
    if (!early && winsIn(b, 'X')) return order;
  }
}
const ninth = findNinthMoveWin();
g = fresh();
ninth.forEach(g.click);
check('a win on the 9th move is a win, not a draw', /X.*win/i.test(g.status()), `${ninth} -> ${g.status()}`);

// restart mid-game and after a win
g = fresh();
[0,3,1,4,2].forEach(g.click);
g.restart();
check('restart clears the board', g.cells.every((c) => c.textContent === '' && !c.disabled && !c.classList.contains('win')));
check('restart gives X the turn', /X/.test(g.status()) && /turn/i.test(g.status()), g.status());
g.click(0);
check('board is playable after restart', g.cells[0].textContent === 'X');

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `  (${r.detail})` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
