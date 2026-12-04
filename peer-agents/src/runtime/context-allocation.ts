import * as z from 'zod/v4';
import type { Choice, Mode } from './contracts.js';

const units = z.int().nonnegative();
const positive = z.int().positive();
const preset = z.object({
  targetPercent: z.int().min(1).max(100).optional(), maxInput: positive.optional(),
}).strict();
const modelProfile = z.object({
  provider: z.string().min(1), model: z.string().min(1), maxInput: positive.optional(),
  hostReserve: units.optional(), outputReserve: units.optional(), toolReserve: units.optional(), safetyMargin: units.optional(),
}).strict();
export const contextPolicySchema = z.object({
  version: z.literal(1), taskInputBudget: positive.optional(),
  presets: z.object({ FAST: preset.optional(), STANDARD: preset.optional() }).strict().optional(),
  models: z.array(modelProfile).refine(profiles =>
    new Set(profiles.map(p => JSON.stringify([p.provider, p.model]))).size === profiles.length,
  'Duplicate provider/model allocation profile').optional(),
}).strict();
export type ContextPolicy = z.infer<typeof contextPolicySchema>;
type DispatchRole = 'lead' | 'reviewer';
type Complexity = 'low' | 'medium' | 'high';
export const estimateMethod = 'utf8-bytes-conservative-v1' as const;

const allocationSchema = z.object({
  version: z.literal(1), mode: z.enum(['FAST', 'STANDARD']), role: z.enum(['lead', 'reviewer']),
  complexity: z.enum(['low', 'medium', 'high']), agent: z.string().min(1), provider: z.string().min(1),
  model: z.string().min(1), effort: z.string().min(1), capacitySource: z.enum(['ADAPTER_PROFILE', 'RESOURCE_BOUND_PROFILE']),
  window: positive, occupied: units, host: units, output: units, tools: units, margin: units, adapterOverhead: units,
  targetPercent: z.int().min(1).max(100), target: units, ceiling: units, remaining: units, taskInputBudget: positive.optional(),
}).strict();
export type AdaptiveAllocation = z.infer<typeof allocationSchema>;
export type Allocation = Pick<AdaptiveAllocation, 'window' | 'occupied' | 'host' | 'output' | 'tools' | 'margin' | 'ceiling' | 'remaining'>;
export function allocationLimits(a: Allocation & { adapterOverhead?: number }) {
  const usable = Math.max(0, a.window - a.occupied - a.host - a.output - a.tools - a.margin - (a.adapterOverhead ?? 0));
  return { usable, limit: Math.min(usable, a.ceiling, a.remaining) };
}
export const recordedAllocationSchema = allocationSchema.extend({
  estimated: z.literal(true), estimator: z.literal(estimateMethod), usable: units, limit: units,
}).refine(a => {
  const { usable, limit } = allocationLimits(a);
  return a.usable === usable && a.limit === limit && a.target === Math.min(limit, Math.floor(a.window * (a.targetPercent / 100))) &&
    a.ceiling <= a.window && (a.taskInputBudget === undefined ? a.remaining === a.window : a.remaining <= a.taskInputBudget);
}, 'Invalid recorded context allocation');

export class InsufficientContext extends Error {
  constructor() { super('INSUFFICIENT_CONTEXT: split the consultation, retrieve iteratively or increase the applicable budget; mandatory evidence retained'); }
}

// Only verified session occupancy affects a returning recipient's available window.
export function allocateContext(choice: Choice, role: DispatchRole, mode: Mode, complexity: Complexity,
  policy: ContextPolicy | undefined, remaining: number | undefined, adapterOverhead: number, occupied = 0): AdaptiveAllocation {
  const window = positive.parse(choice.contextWindow);
  const profile = policy?.models?.find(p => p.provider === choice.provider && p.model === choice.model);
  const preference = policy?.presets?.[mode];
  const basePercent = mode === 'FAST' ? 35 : 55;
  const complexityAdjustment = { low: -10, medium: 0, high: 10 }[complexity];
  const targetPercent = preference?.targetPercent ?? basePercent + complexityAdjustment - (role === 'reviewer' ? 5 : 0);
  const capacity = {
    window, occupied: units.parse(occupied), host: profile?.hostReserve ?? Math.ceil(window * .05),
    output: profile?.outputReserve ?? Math.ceil(window * (role === 'lead' ? .12 : .08)),
    tools: profile?.toolReserve ?? Math.ceil(window * (role === 'lead' ? .15 : .08)),
    margin: profile?.safetyMargin ?? Math.ceil(window * .05), adapterOverhead: units.parse(adapterOverhead),
    ceiling: Math.min(window, preference?.maxInput ?? window, profile?.maxInput ?? window), remaining: remaining ?? window,
  };
  const target = Math.min(allocationLimits(capacity).limit, Math.floor(window * (targetPercent / 100)));
  return { ...capacity, version: 1, mode, role, complexity, targetPercent, target,
    agent: choice.agent, provider: choice.provider, model: choice.model, effort: choice.effort,
    capacitySource: choice.resource ? 'RESOURCE_BOUND_PROFILE' : 'ADAPTER_PROFILE',
    ...(policy?.taskInputBudget !== undefined ? { taskInputBudget: policy.taskInputBudget } : {}) };
}
