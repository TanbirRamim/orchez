import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bulletsToList, fromCardFile, getSection, parsePrompt, renderPrompt, setSection, toCardFile, toJobCard } from '../src/prompt.ts';

const bp = {
  id: 'engine',
  name: 'Engine',
  role: 'Builds the game loop.',
  why: 'Nothing moves without it.',
  responsibilities: ['Game loop', 'Collision'],
  rules: ["Don't touch styling"],
  handoffs: ['To ui when start() exists'],
  reviewCriteria: ['Runs at 60 fps'],
};

test('rendered prompt has every job-card section', () => {
  const p = renderPrompt(bp, 'make a 2D platformer', [{ id: 'ui', name: 'UI', role: 'Menus' }, { id: 'engine', name: 'Engine', role: 'x' }]);
  const card = toJobCard(p);
  assert.equal(card.summary, 'Builds the game loop.');
  assert.equal(card.why, 'Nothing moves without it.');
  assert.deepEqual(bulletsToList(card.responsibilities), ['Game loop', 'Collision']);
  assert.deepEqual(bulletsToList(card.doneWhen), ['Runs at 60 fps']);
  assert.match(p, /\*\*UI\*\* \(`ui`\)/);
  assert.doesNotMatch(p.split('Your teammates:')[1].split('##')[0], /Engine/);
});

test('summary edits and full-text edits write the same document', () => {
  const p = renderPrompt(bp, 'job', []);
  const edited = setSection(p, 'rules', '- Never use canvas filters\n- Keep files small');
  assert.deepEqual(bulletsToList(getSection(edited, 'rules')), ['Never use canvas filters', 'Keep files small']);
  // other sections untouched
  assert.equal(getSection(edited, 'summary'), 'Builds the game loop.');
  assert.equal(parsePrompt(edited).preamble, parsePrompt(p).preamble);
  // a deleted section is re-added at the end
  const without = p.replace(/## Why this agent\n[^#]*/, '');
  assert.equal(getSection(without, 'why'), null);
  assert.equal(getSection(setSection(without, 'why', 'Because.'), 'why'), 'Because.');
});

test('hand-written prompts keep unknown sections and code fences', () => {
  const p = 'Intro\n\n## Rules\n- a\n\n## Style notes\n```md\n## not a heading\n```\n';
  const card = toJobCard(p);
  assert.deepEqual(card.extraSections, ['Style notes']);
  assert.match(setSection(p, 'rules', '- b'), /## not a heading/);
});

test('"Done when" matches the long title', () => {
  assert.equal(getSection('## Done when\n- x\n', 'doneWhen'), '- x');
});

test('job card files round-trip and look like Claude Code agent files', () => {
  const text = toCardFile({ id: 'engine', name: 'Engine', role: 'Builds: "the loop"', providerId: null, model: null, rev: 3, prompt: 'Body\n' });
  assert.match(text, /^---\nname: "engine"\ntitle: "Engine"\ndescription: /);
  const { meta, prompt } = fromCardFile(text);
  assert.equal(meta.name, 'engine');
  assert.equal(meta.description, 'Builds: "the loop"');
  assert.equal(meta.rev, '3');
  assert.equal(prompt.trim(), 'Body');
});
