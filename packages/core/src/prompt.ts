import type { Agent, AgentBlueprint } from './types.ts';

/**
 * An agent's job card is ONE Markdown document: a short preamble plus a fixed set of
 * `## ` sections. The plain-language view edits sections; the advanced view edits the
 * whole text. Both write the same string, so they can never drift apart.
 */
export const CARD_SECTIONS = [
  { key: 'summary', title: 'In one sentence', list: false },
  { key: 'why', title: 'Why this agent', list: false },
  { key: 'responsibilities', title: 'Responsibilities', list: true },
  { key: 'rules', title: 'Rules', list: true },
  { key: 'handoffs', title: 'Hand-offs', list: true },
  { key: 'doneWhen', title: 'Done when (review criteria)', list: true },
] as const;

export type CardSectionKey = (typeof CARD_SECTIONS)[number]['key'];

export interface PromptSection {
  title: string;
  body: string;
}

export interface ParsedPrompt {
  preamble: string;
  sections: PromptSection[];
}

const HEADING = /^##\s+(.+?)\s*$/;

export function parsePrompt(prompt: string): ParsedPrompt {
  const lines = prompt.replace(/\r\n/g, '\n').split('\n');
  const preamble: string[] = [];
  const sections: PromptSection[] = [];
  let current: { title: string; lines: string[] } | null = null;
  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const m = !inFence ? HEADING.exec(line) : null;
    if (m) {
      if (current) sections.push({ title: current.title, body: current.lines.join('\n').trim() });
      current = { title: m[1], lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) sections.push({ title: current.title, body: current.lines.join('\n').trim() });
  return { preamble: preamble.join('\n').trim(), sections };
}

export function serializePrompt(p: ParsedPrompt): string {
  const parts: string[] = [];
  if (p.preamble) parts.push(p.preamble);
  for (const s of p.sections) parts.push(`## ${s.title}\n${s.body}`.trimEnd());
  return parts.join('\n\n') + '\n';
}

function sectionTitle(key: CardSectionKey): string {
  return CARD_SECTIONS.find((s) => s.key === key)!.title;
}

function matches(title: string, key: CardSectionKey): boolean {
  const want = sectionTitle(key).toLowerCase();
  const got = title.toLowerCase();
  // "Done when (review criteria)" should also match a hand-edited "Done when".
  return got === want || want.startsWith(got) || got.startsWith(want.split(' (')[0]);
}

export function getSection(prompt: string, key: CardSectionKey): string | null {
  const s = parsePrompt(prompt).sections.find((x) => matches(x.title, key));
  return s ? s.body : null;
}

/** Replace one section's body (or append the section if the user deleted it). */
export function setSection(prompt: string, key: CardSectionKey, body: string): string {
  const parsed = parsePrompt(prompt);
  const idx = parsed.sections.findIndex((x) => matches(x.title, key));
  if (idx >= 0) parsed.sections[idx] = { ...parsed.sections[idx], body: body.trim() };
  else parsed.sections.push({ title: sectionTitle(key), body: body.trim() });
  return serializePrompt(parsed);
}

export function bulletsToList(body: string | null): string[] {
  if (!body) return [];
  return body
    .split('\n')
    .map((l) => l.replace(/^\s*(?:[-*]\s+\[[ xX]\]|[-*]|\d+[.)])\s*/, '').trim())
    .filter(Boolean);
}

export function listToBullets(items: string[]): string {
  return items.map((i) => `- ${i}`).join('\n');
}

/** The plain-language view of a job card. */
export type JobCard = Record<CardSectionKey, string> & { extraSections: string[] };

export function toJobCard(prompt: string): JobCard {
  const parsed = parsePrompt(prompt);
  const card = { extraSections: [] as string[] } as JobCard;
  for (const s of CARD_SECTIONS) card[s.key] = '';
  for (const sec of parsed.sections) {
    const def = CARD_SECTIONS.find((d) => matches(sec.title, d.key));
    if (def) card[def.key] = sec.body;
    else card.extraSections.push(sec.title);
  }
  return card;
}

export function renderPrompt(bp: AgentBlueprint, goal: string, teammates: { id: string; name: string; role: string }[]): string {
  const others = teammates.filter((t) => t.id !== bp.id);
  const team = others.length
    ? others.map((t) => `- **${t.name}** (\`${t.id}\`): ${t.role}`).join('\n')
    : '- You are working alone.';
  const preamble = [
    `You are **${bp.name}** (\`${bp.id}\`), one member of a small team of AI agents.`,
    '',
    'The job the team is working on:',
    `> ${goal.trim().replace(/\n/g, '\n> ')}`,
    '',
    'Your teammates:',
    team,
  ].join('\n');
  const sections: PromptSection[] = [
    { title: sectionTitle('summary'), body: bp.role },
    { title: sectionTitle('why'), body: bp.why },
    { title: sectionTitle('responsibilities'), body: listToBullets(bp.responsibilities) },
    { title: sectionTitle('rules'), body: listToBullets(bp.rules) },
    { title: sectionTitle('handoffs'), body: listToBullets(bp.handoffs) },
    { title: sectionTitle('doneWhen'), body: bp.reviewCriteria.map((c) => `- [ ] ${c}`).join('\n') },
  ];
  return serializePrompt({ preamble, sections });
}

// ---------------------------------------------------------------------------
// Job card files: `.team/agents/<id>.md`. Frontmatter is a superset of Claude Code's
// subagent format (name, description, model), so a card can be dropped into
// `.claude/agents/` and still work.

export function toCardFile(agent: Pick<Agent, 'id' | 'name' | 'role' | 'providerId' | 'model' | 'rev' | 'prompt'>): string {
  const fm: [string, string | number][] = [
    ['name', agent.id],
    ['title', agent.name],
    ['description', agent.role],
    ['runtime', agent.providerId ?? 'run-default'],
    ['model', agent.model ?? 'default'],
    ['rev', agent.rev],
  ];
  const yaml = fm.map(([k, v]) => `${k}: ${typeof v === 'number' ? v : JSON.stringify(v)}`).join('\n');
  return `---\n${yaml}\n---\n${agent.prompt.trimEnd()}\n`;
}

export function fromCardFile(text: string): { meta: Record<string, string>; prompt: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!m) return { meta: {}, prompt: text };
  const meta: Record<string, string> = {};
  for (const line of m[1].split('\n')) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (v.startsWith('"')) {
      try {
        v = JSON.parse(v);
      } catch {
        v = v.slice(1, -1);
      }
    }
    meta[kv[1]] = v;
  }
  return { meta, prompt: m[2] };
}

export function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 24) || 'agent'
  );
}

/** Shorten to at most `max` characters at a word boundary, with an ellipsis when anything was cut. */
export function cutAtWord(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 3 ? cut.slice(0, space) : cut).replace(/[,;:.\s-]+$/, '')}…`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceWholeWord(text: string, oldName: string, newName: string): string {
  if (!oldName || oldName === newName) return text;
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(oldName)}(?![\\p{L}\\p{N}_])`, 'gu');
  return text.replace(re, () => newName);
}

function renameHandoffs(prompt: string, oldName: string, newName: string): string {
  if (!oldName || oldName === newName) return prompt;
  const body = getSection(prompt, 'handoffs');
  if (body === null) return prompt;
  const next = replaceWholeWord(body, oldName, newName);
  return next === body ? prompt : setSection(prompt, 'handoffs', next);
}

/** Update the agent's own `You are **Name**` preamble line and whole-word handoff mentions after a rename. */
export function renameSelfInPrompt(prompt: string, id: string, oldName: string, newName: string): string {
  const parsed = parsePrompt(prompt);
  const re = new RegExp(`^(You are \\*\\*)[^\\n]+?(\\*\\* \\(\`${escapeRegExp(id)}\`\\))`, 'm');
  const nextPreamble = parsed.preamble.replace(re, (_, pre, post) => `${pre}${newName}${post}`);
  const withPreamble = nextPreamble === parsed.preamble ? prompt : serializePrompt({ ...parsed, preamble: nextPreamble });
  return renameHandoffs(withPreamble, oldName, newName);
}

/** Update a teammate's `- **Name** (\`id\`): role` line and whole-word handoff mentions in another agent's card. */
export function updateTeammateInPrompt(
  prompt: string,
  id: string,
  oldName: string,
  newName: string,
  newRole?: string,
): string {
  const parsed = parsePrompt(prompt);
  const re = new RegExp(`^(-[ \\t]+\\*\\*)[^\\n]+?(\\*\\*[ \\t]+\\(\`${escapeRegExp(id)}\`\\):[ \\t]*)(.*)$`, 'gm');
  const nextPreamble = parsed.preamble.replace(
    re,
    (_, pre, mid, existingRole) => `${pre}${newName}${mid}${newRole !== undefined ? newRole : existingRole}`,
  );
  const withPreamble = nextPreamble === parsed.preamble ? prompt : serializePrompt({ ...parsed, preamble: nextPreamble });
  return renameHandoffs(withPreamble, oldName, newName);
}
