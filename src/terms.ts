/**
 * The word people see for what the code calls a "hand". Misha has not picked it yet
 * (agents / workers); it is one config pair (`agentNoun`, `agentNounPlural`, default
 * "agent"/"agents") applied where text leaves the spawner: every Matrix post, and the
 * prompts and briefs a hand gets. Code, registry fields, paths and commands keep "hand".
 */
export interface Terms {
  one: string;
  many: string;
}

export const DEFAULT_TERMS: Terms = { one: 'agent', many: 'agents' };

export function termsOf(cfg: { agentNoun?: string; agentNounPlural?: string }): Terms {
  const one = cfg.agentNoun ?? DEFAULT_TERMS.one;
  return { one, many: cfg.agentNounPlural ?? (cfg.agentNoun ? `${one}s` : DEFAULT_TERMS.many) };
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * "hand"/"hands"/"Hand"/"Hands" as words → the configured noun. Not inside identifiers,
 * paths, Matrix ids or commands: never after a letter, digit, `@`, `/`, `.`, `_` or `-`,
 * and never before a letter, digit, `_`, `-`, `:x` (the `hand:` target prefix) or `.x`
 * (`hands.env`).
 */
export function applyTerms(text: string, terms: Terms = DEFAULT_TERMS): string {
  if (terms.one === 'hand' && terms.many === 'hands') return text;
  return text.replace(/(?<![\w@/.\-])([Hh])and(s?)(?![\w\-]|\.\w|:\S)/g, (_m, h: string, s: string) => {
    const word = s ? terms.many : terms.one;
    return h === 'H' ? capital(word) : word;
  });
}
