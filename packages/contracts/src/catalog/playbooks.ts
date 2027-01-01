import { z } from 'zod/v4';
import {
  ChannelId,
  ConfirmationToken,
  EmbedsInput,
  GuildId,
  MessageContentInput,
  embedTotalCharacters,
  MAX_EMBED_TOTAL_CHARS,
  defineTool,
} from './common.ts';

const StepBase = { label: z.string().max(120).optional() };

export const PlaybookStep = z.discriminatedUnion('kind', [
  z.object({
    ...StepBase,
    kind: z.literal('slowmode'),
    seconds: z.number().int().min(0).max(21600).describe('New slowmode in seconds (0 disables)'),
  }),
  z.object({
    ...StepBase,
    kind: z.literal('send_message'),
    content: MessageContentInput.optional(),
    embeds: EmbedsInput.optional(),
  }),
  z.object({
    ...StepBase,
    kind: z.literal('create_thread'),
    name: z.string().min(1).max(100),
    auto_archive_minutes: z
      .union([z.literal(60), z.literal(1440), z.literal(4320), z.literal(10080)])
      .optional(),
  }),
  z.object({
    ...StepBase,
    kind: z.literal('pin_message'),
    message_id: z.string().regex(/^[0-9]{1,20}$/),
  }),
  z.object({
    ...StepBase,
    kind: z.literal('edit_channel_topic'),
    topic: z.string().max(1024).nullable().describe('null clears the topic'),
  }),
]);

export type PlaybookStep = z.infer<typeof PlaybookStep>;

export const runPlaybook = defineTool({
  name: 'discord_run_playbook',
  title: 'Run community playbook',
  description:
    'Runs a short, ordered sequence (2-5 steps) of community operations in one channel as a single ' +
    'confirmed action: set slowmode, post a notice, open a follow-up thread, pin a message or edit the ' +
    'channel topic. Every step goes through the same mention policy and bot-permission checks. If a step ' +
    'fails, previously applied reversible steps are rolled back in reverse order and the result reports ' +
    'each step plus the rollback. Pass dry_run: true to preview the plan (including before/after changes) ' +
    'without mutating Discord or needing a confirmation token. Requires a confirmation token otherwise: ' +
    'call once without one to receive the challenge, then repeat unchanged with it.',
  risk: 'elevated',
  scopes: ['discord.automation.write'],
  minProfile: 'community_ops',
  requiresConfirmation: true,
  featureFlag: null,
  input: z
    .object({
      guild_id: GuildId,
      channel_id: ChannelId,
      steps: z.array(PlaybookStep).min(2).max(5).describe('Ordered steps to execute (2-5)'),
      dry_run: z
        .boolean()
        .default(false)
        .describe('Preview the steps and rollback plan without acting'),
      confirmation_token: ConfirmationToken,
    })
    .refine(
      (value) =>
        value.steps.every(
          (step) => step.kind !== 'send_message' || Boolean(step.content || step.embeds?.length),
        ),
      { message: 'each send_message step needs content, embeds or both' },
    )
    .refine(
      (value) =>
        value.steps.every(
          (step) =>
            step.kind !== 'send_message' ||
            embedTotalCharacters(step.embeds ?? []) <= MAX_EMBED_TOTAL_CHARS,
        ),
      { message: `send_message embeds exceed ${MAX_EMBED_TOTAL_CHARS} characters in total` },
    ),
  output: z.object({
    guild_id: GuildId,
    channel_id: ChannelId,
    dry_run: z.boolean(),
    completed: z.boolean().describe('True when every step succeeded (or was previewed)'),
    applied_count: z.number().int(),
    steps: z.array(
      z.object({
        index: z.number().int(),
        kind: z.string(),
        label: z.string().optional(),
        status: z.enum(['applied', 'previewed', 'failed', 'rolled_back']),
        result: z.record(z.string(), z.unknown()).optional(),
        error: z.string().optional(),
      }),
    ),
    rolled_back: z.array(z.string()).describe('Steps that were undone after a failure'),
    error: z.string().optional(),
  }),
});

export type RunPlaybookInput = z.infer<typeof runPlaybook.input>;
export type RunPlaybookOutput = z.infer<typeof runPlaybook.output>;
