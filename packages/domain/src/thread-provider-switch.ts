import { z } from "zod";
import { reasoningLevelSchema } from "./shared-types.js";

/**
 * A completed `system/operation` event with this operation marks a provider
 * switch. It is a provider-session boundary (like a context clear) but keeps
 * the visible timeline, and it carries the agent-only handoff context for the
 * first turn after the switch.
 */
export const THREAD_PROVIDER_SWITCH_OPERATION = "provider_switch";

/** Hard server-side cap on the caller-supplied handoff text. */
export const THREAD_PROVIDER_SWITCH_HANDOFF_MAX_CHARS = 120_000;
/** The stored handoff adds the server's fixed switch notice around it. */
const STORED_HANDOFF_MAX_CHARS =
  THREAD_PROVIDER_SWITCH_HANDOFF_MAX_CHARS + 4_000;

export const threadProviderSwitchMetadataSchema = z.object({
  requestId: z.string().min(1),
  fromProviderId: z.string(),
  fromModel: z.string().nullable(),
  toProviderId: z.string(),
  toModel: z.string(),
  reasoningLevel: reasoningLevelSchema.nullable(),
  snapshotSequence: z.number().int().nonnegative(),
  handoff: z.string().max(STORED_HANDOFF_MAX_CHARS),
});
export type ThreadProviderSwitchMetadata = z.infer<
  typeof threadProviderSwitchMetadataSchema
>;
