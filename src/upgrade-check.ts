import { AgentApiError, type AgentEvent, type AgentRequest, type Runner } from './agent.js';

export const SELF_CHECK_TOOLS = ['mcp__workspace__clock', 'mcp__workspace__validate_bill'];
export interface SelfCheckResult {
  /** true: the agent ran both workspace tools; false: the agent run itself failed (the only case that may roll back);
   * undefined: not verified (API error, timeout, or the probe could not be prepared). */
  agentPassed?: boolean;
  /** Why the self-check is unverified (acceptance, backup, API or timeout problems). Never a reason to roll back. */
  unverified?: string;
  tools: Set<string>;
  speed?: string;
}

/** R2-9: post-update self-check. agentPassed comes only from the agent run; acceptance or backup failures and
 * Claude API errors (or a timeout) make the result "unverified" instead of triggering an automatic rollback. */
export async function upgradeSelfCheck(o: {
  acceptance: () => Promise<void>;
  backup?: () => Promise<unknown>;
  /** Runs through the key pool (ResilientRunner) in production, so the probe uses the selected key. */
  runner: Runner;
  request: () => Promise<AgentRequest>;
  onEvent?: (event: AgentEvent) => void | Promise<void>;
  timeoutMs?: number;
}): Promise<SelfCheckResult> {
  const tools = new Set<string>(), problems: string[] = [];
  let speed: string | undefined, agentPassed: boolean | undefined;
  try { await o.acceptance(); } catch { problems.push('the acceptance check failed'); }
  if (o.backup) { try { await o.backup(); } catch { problems.push('the backup export failed'); } }
  let request: AgentRequest | undefined;
  try { request = await o.request(); } catch { problems.push('the agent probe could not be prepared'); }
  if (request) {
    const probe = new AbortController();
    const timer = setTimeout(() => probe.abort(), o.timeoutMs ?? 90_000);
    try {
      await o.runner.run(request, async event => {
        if (event.type === 'effect' && event.tool) tools.add(event.tool);
        if (event.type === 'step' && typeof event.usage.speed === 'string') speed = event.usage.speed;
        await o.onEvent?.(event);
      }, probe);
      agentPassed = SELF_CHECK_TOOLS.every(t => tools.has(t));
    } catch (error) {
      if (SELF_CHECK_TOOLS.every(t => tools.has(t))) agentPassed = true;
      else if (error instanceof AgentApiError) problems.push(`the Claude API failed (${error.kind.replace(/_/g, ' ')})`);
      else if (probe.signal.aborted) problems.push('the agent test timed out');
      else agentPassed = false;
    } finally { clearTimeout(timer); }
  }
  return { agentPassed, unverified: agentPassed !== false && problems.length ? problems.join('; ') : undefined, tools, speed };
}

/** What reportUpdate gets after /update: true only for a clean pass, false (automatic rollback) only for a failed agent
 * run, otherwise undefined plus the reason it is unverified (the owner decides; /de_update stays available). */
export function updateVerdict(check: Pick<SelfCheckResult, 'agentPassed' | 'unverified'>): { agentPassed?: boolean; unverified?: string } {
  if (check.agentPassed === false) return { agentPassed: false };
  return check.agentPassed === true && !check.unverified ? { agentPassed: true } : { agentPassed: undefined, unverified: check.unverified ?? 'the agent test did not run' };
}
