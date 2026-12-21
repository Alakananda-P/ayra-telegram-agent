import { AYRA_MODELS, EFFORTS, type Effort } from './settings.js';

function route(model: string) {
  const selected = AYRA_MODELS.find(m => m.id === model);
  if (!selected) throw new Error('Unsupported AYRA model.');
  return selected;
}

// Local prompt budgeting heuristics, not provider context window sizes.
const budgets = {
  full: { contextChars: 64000, skillChars: 24000, memoryChars: 12000 },
  compact: { contextChars: 32000, skillChars: 8000, memoryChars: 4000 },
  small: { contextChars: 20000, skillChars: 4000, memoryChars: 2000 },
};

export function ayraProfile(model: string) {
  const { profile } = route(model);
  const steps = profile === 'full' ? '' : 'Split complex tasks into short steps. Work on one small batch at a time, verify it, then continue. Read only relevant excerpts; ask for missing evidence rather than guessing. ';
  return { ...budgets[profile], instructions: steps + 'Output contract: follow the requested format. Report verified results, evidence or file paths, and unresolved items separately.' };
}

export function ayraEffort(model: string, effort: Effort) {
  const { maxEffort } = route(model);
  if (!maxEffort) return undefined;
  return EFFORTS.indexOf(effort) > EFFORTS.indexOf(maxEffort) ? maxEffort : effort;
}
