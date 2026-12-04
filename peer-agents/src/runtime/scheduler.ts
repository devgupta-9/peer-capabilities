import type { Choice, Role } from './contracts.js';

type SelectionRequest = {
  role: Role; competence: number; complexity: 'low' | 'medium' | 'high'; requiredContext?: number;
  excluded?: string[]; exact?: { agent: string; model: string; effort: string };
  excludedQuotaPools?: { provider: string; quotaPool: string }[];
};
export function rankAgents(choices: Choice[], request: SelectionRequest): Choice[] {
  const eligible = choices.filter(c =>
    c.roles.includes(request.role) && c.competence >= request.competence &&
    Number.isSafeInteger(c.contextWindow) && c.contextWindow >= (request.requiredContext ?? 1) && c.efforts.includes(c.effort) &&
    ['AUTHENTICATED', 'NOT_REQUIRED'].includes(c.authentication) &&
    ['AVAILABLE', 'AVAILABLE_LIMITED', 'QUOTA_LOW'].includes(c.availability) &&
    (!c.resource || c.resource.scope.role === request.role && c.resource.scope.effort === c.effort &&
      (!request.exact || c.resource.scope.effort === request.exact.effort) &&
      Date.parse(c.resource.expiresAt) > Date.now()) &&
    !request.excluded?.includes(c.agent) &&
    !request.excludedQuotaPools?.some(pool => pool.provider === c.provider && pool.quotaPool === c.quotaPool) &&
    (!request.exact || c.agent === request.exact.agent && c.model === request.exact.model && c.efforts.includes(request.exact.effort)));
  eligible.sort((a, b) => {
    const rank = request.role === 'lead' && request.complexity === 'high'
      ? b.competence - a.competence || a.cost - b.cost : a.cost - b.cost || b.competence - a.competence;
    return rank || a.latency - b.latency || a.agent.localeCompare(b.agent, 'en') ||
      a.model.localeCompare(b.model, 'en') || a.effort.localeCompare(b.effort, 'en');
  });
  return eligible.map(choice => ({ ...choice, effort: request.exact?.effort ?? choice.effort }));
}
export function selectAgent(choices: Choice[], request: SelectionRequest): Choice {
  const selected = rankAgents(choices, request)[0];
  if (!selected) throw new Error('No eligible agent/model/effort; no implicit fallback');
  return selected;
}
