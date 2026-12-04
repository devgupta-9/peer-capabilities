import * as z from 'zod/v4';
import type { Availability } from './contracts.js';

/** Replacement after an availability failure only; never approval shopping. */
export const reviewPolicySchema = z.object({ maxAttempts: z.number().int().min(1).max(4) }).strict();
export type ReviewPolicy = z.infer<typeof reviewPolicySchema>;
export const reviewOutcomeSchema = z.object({ outcome: z.enum(['APPROVE', 'REQUEST_CHANGES', 'BLOCKED']),
  findings: z.array(z.string().min(1)),
}).strict();
export function retryableReviewFailure(value: Availability): boolean {
  return ['QUOTA_EXHAUSTED', 'RATE_LIMITED', 'AUTH_REQUIRED', 'MODEL_UNAVAILABLE',
    'SERVICE_UNAVAILABLE', 'CLI_UNAVAILABLE'].includes(value);
}
export function quotaReviewFailure(value: Availability): boolean {
  return value === 'QUOTA_EXHAUSTED' || value === 'RATE_LIMITED';
}
