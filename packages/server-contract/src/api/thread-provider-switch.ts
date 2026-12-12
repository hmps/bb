import { z } from "zod";
import {
  THREAD_PROVIDER_SWITCH_HANDOFF_MAX_CHARS,
  permissionModeSchema,
  reasoningLevelSchema,
  resolvedThreadExecutionOptionsSchema,
} from "@bb/domain";

const switchThreadProviderTargetSchema = z.object({
  providerId: z.string().min(1),
  model: z.string().min(1),
  reasoningLevel: reasoningLevelSchema.optional(),
});

export const checkThreadProviderSwitchRequestSchema =
  switchThreadProviderTargetSchema.strict();
export type CheckThreadProviderSwitchRequest = z.infer<
  typeof checkThreadProviderSwitchRequestSchema
>;

export const switchThreadProviderRequestSchema =
  switchThreadProviderTargetSchema
    .extend({
      /** Idempotency key: a retried request with the same id returns the applied switch. */
      requestId: z.string().min(1).max(200),
      /** `snapshotSequence` from the check the handoff was prepared against. */
      expectedSnapshotSequence: z.number().int().nonnegative(),
      /** Agent-only context for the first turn on the new provider. */
      handoff: z.string().max(THREAD_PROVIDER_SWITCH_HANDOFF_MAX_CHARS),
    })
    .strict();
export type SwitchThreadProviderRequest = z.infer<
  typeof switchThreadProviderRequestSchema
>;

const threadProviderSwitchBlockerCodeValues = [
  "thread_not_writable",
  "thread_busy",
  "awaiting_user_interaction",
  "queued_messages",
  "no_environment",
  "server_placed_provider",
  "same_provider_and_model",
  "provider_unavailable",
  "model_unavailable",
  "model_catalog_unavailable",
  "reasoning_level_unsupported",
  "permission_mode_unsupported",
] as const;
export const threadProviderSwitchBlockerCodeSchema = z.enum(
  threadProviderSwitchBlockerCodeValues,
);
export type ThreadProviderSwitchBlockerCode = z.infer<
  typeof threadProviderSwitchBlockerCodeSchema
>;

export const threadProviderSwitchBlockerSchema = z.object({
  code: threadProviderSwitchBlockerCodeSchema,
  message: z.string(),
});
export type ThreadProviderSwitchBlocker = z.infer<
  typeof threadProviderSwitchBlockerSchema
>;

export const checkThreadProviderSwitchResponseSchema = z.object({
  /** Pass back as `expectedSnapshotSequence`; a later conversation change makes the switch stale. */
  snapshotSequence: z.number().int().nonnegative(),
  /** Event sequence of the latest context clear; history at or before it is not part of the agent context. */
  contextBoundarySequence: z.number().int().nonnegative(),
  source: z.object({
    providerId: z.string(),
    model: z.string().nullable(),
    available: z.boolean(),
  }),
  destination: z.object({
    providerId: z.string(),
    model: z.string(),
    reasoningLevel: reasoningLevelSchema.nullable(),
    permissionMode: permissionModeSchema.nullable(),
  }),
  blockers: z.array(threadProviderSwitchBlockerSchema),
  handoffMaxChars: z.number().int().positive(),
});
export type CheckThreadProviderSwitchResponse = z.infer<
  typeof checkThreadProviderSwitchResponseSchema
>;

export const switchThreadProviderResponseSchema = z.object({
  operationId: z.string(),
  switchSequence: z.number().int().nonnegative(),
  fromProviderId: z.string(),
  fromModel: z.string().nullable(),
  toProviderId: z.string(),
  toModel: z.string(),
  reasoningLevel: reasoningLevelSchema.nullable(),
  /** True when this request id had already been applied; nothing changed. */
  alreadyApplied: z.boolean(),
});
export type SwitchThreadProviderResponse = z.infer<
  typeof switchThreadProviderResponseSchema
>;

export const threadDefaultExecutionOptionsResponseSchema =
  resolvedThreadExecutionOptionsSchema.extend({
    providerId: z.string().min(1),
    providerSwitchSequence: z.number().int().nonnegative(),
  });
export type ThreadDefaultExecutionOptionsResponse = z.infer<
  typeof threadDefaultExecutionOptionsResponseSchema
>;
