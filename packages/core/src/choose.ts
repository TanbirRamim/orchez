/**
 * Which AI a new job uses when the person doesn't pick one: the first ready provider that is
 * a real AI and not experimental, else the first ready real one. The New job screen shows
 * this choice before anything runs; the CLI takes it only when it isn't experimental, and
 * otherwise asks for --provider. The demo (mock) is never
 * a default; it runs only when asked for by name. Browser-safe.
 */
export interface ProviderChoice {
  id: string;
  billing: string;
  experimental?: boolean;
  availability: { ok: boolean };
}

export function preferredProvider<T extends ProviderChoice>(providers: T[]): T | null {
  const real = providers.filter((p) => p.availability.ok && p.billing !== 'none');
  return real.find((p) => !p.experimental) ?? real[0] ?? null;
}

/** The demo provider: it makes stand-in files and uses no AI. */
export const isDemo = (p: { billing: string }) => p.billing === 'none';
