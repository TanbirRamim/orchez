/**
 * When the job itself says how to do it ("this can be removed by moving the imports into
 * TYPE_CHECKING blocks"), the team weighs that as one option instead of following it. In the
 * quality benchmark every team run followed rich's issue literally, which broke
 * `typing.get_type_hints`, while a solo agent with a good prompt picked a bound TypeVar.
 *
 * This is one short section in the briefing, not another agent: the maker lists the
 * alternatives and their pitfalls, probes the one it picks and records why; the reviewer sees
 * that record and probes the side effects itself.
 */

/** How the maker weighed the job's suggested approach, from its report. */
export interface ApproachRecord {
  picked: string;
  alternatives: string[];
  probe: string;
  why: string;
}

/**
 * Wording that proposes a way to do the job, rather than describing the problem or the result.
 * Kept to phrases that name a means ("by moving", "should be replaced with", "Becomes:").
 */
const SUGGESTS = [
  /\bcan be (?:removed|fixed|solved|done|avoided|replaced|achieved|implemented|resolved) by\b/i,
  /\bby (?:moving|replacing|wrapping|adding|removing|changing|switching|using|importing|putting)\b/i,
  /\b(?:I|we) (?:suggest|propose|would suggest|recommend)\b/i,
  /\b(?:suggested|proposed) (?:fix|solution|approach|change)\b/i,
  /\b(?:should|could|can) (?:just |simply )?be replaced (?:with|by)\b/i,
  /\b(?:you|we|one) (?:can|could) (?:just |simply |also )?(?:avoid|move|replace|use|wrap|add|switch)\b/i,
  /\bthe (?:simplest |easiest |obvious )?(?:fix|solution) (?:is|would be) to\b/i,
  /\bhow about\b/i,
  /^\s*becomes:?\s*$/im,
];

/** The sentence of the job that suggests how to do it, or null when it doesn't. */
export function suggestedApproach(goal: string): string | null {
  for (const re of SUGGESTS) {
    const m = re.exec(goal);
    if (!m) continue;
    const at = m.index;
    const start = Math.max(goal.lastIndexOf('.', at - 1) + 1, goal.lastIndexOf('\n\n', at) + 1, 0);
    const ends = ['.\n', '. ', '\n\n'].map((c) => goal.indexOf(c, at + m[0].length)).filter((i) => i >= 0);
    const end = ends.length ? Math.min(...ends) + 1 : goal.length;
    const text = goal.slice(start, end).replace(/\s+/g, ' ').trim();
    // "It can be reproduced by adding --verbose" says how to see the bug, not how to fix it.
    if (/\b(reproduc\w*|hit this|triggers?|triggered|happens|occurs|to see (?:it|the))\b/i.test(text)) continue;
    // "Becomes:" alone says nothing: quote what comes before it instead.
    if (text.length < 12) continue;
    return text.length > 300 ? `${text.slice(0, 299)}…` : text;
  }
  return null;
}

/** Pitfalls worth a probe whatever the language: what worked before and may not after. */
const PITFALLS =
  'what worked before and might not after: code that inspects things at run time (Python\'s typing.get_type_hints, isinstance, dataclasses, pickling), public names others import, the oldest version the project supports, and what happens when a value is missing';

/** The section for a maker's turn, a review or a check. */
export function approachBriefing(suggestion: string, role: 'make' | 'review' | 'check', record: ApproachRecord | null): string {
  const lines = ['## The job suggests how to do it', `"${suggestion}"`];
  if (role === 'make') {
    lines.push(
      'Treat that as one option, not an order. Before you follow it:',
      `- name one or two alternatives and the known pitfalls of each, above all ${PITFALLS};`,
      '- probe the one you pick with a quick run that would show such a side effect;',
      '- pick the one with no side effect the job didn\'t ask for, even if it isn\'t the suggested one.',
      'Record it in your report: "approach": {"picked": "...", "alternatives": ["..."], "probe": "what you ran and what you saw", "why": "..."}.',
    );
    return lines.join('\n');
  }
  if (record) {
    lines.push(
      `The maker picked: ${record.picked}${record.alternatives.length ? ` (over: ${record.alternatives.join('; ')})` : ''}.`,
      ...(record.probe ? [`It probed: ${record.probe}`] : []),
      ...(record.why ? [`Why: ${record.why}`] : []),
    );
  } else {
    lines.push('The maker did not record how it weighed this approach against others.');
  }
  lines.push(
    `Probe the chosen approach's side effects yourself: ${PITFALLS}. Something that worked before and doesn't now is a regression even when the job suggested that approach. If you find one, ${role === 'review' ? 'ask for changes, naming a better option; don\'t approve it with a concern.' : 'fix it if that is small; otherwise report it as a blocking concern and add a task for its owner.'}`,
  );
  return lines.join('\n');
}

/** `{"picked": ..., "alternatives": [...], "probe": ..., "why": ...}`, or a plain sentence. Null when absent. */
export function parseApproach(v: unknown): ApproachRecord | null {
  const s = (x: unknown, max: number) => (typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  if (typeof v === 'string') return s(v, 600) ? { picked: s(v, 600), alternatives: [], probe: '', why: '' } : null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const picked = s(o.picked ?? o.chosen ?? o.choice ?? o.approach, 400);
  if (!picked) return null;
  const alts = Array.isArray(o.alternatives) ? o.alternatives : typeof o.alternatives === 'string' ? [o.alternatives] : [];
  return {
    picked,
    alternatives: alts.map((a) => s(a, 300)).filter(Boolean).slice(0, 4),
    probe: s(o.probe ?? o.probed ?? o.evidence, 500),
    why: s(o.why ?? o.reason, 500),
  };
}
