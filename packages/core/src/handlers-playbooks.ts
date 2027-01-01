/**
 * Multi-step community playbooks: a bounded, ordered sequence of already-gated operations run as
 * one confirmed action, with best-effort rollback of reversible steps if a later step fails.
 */
import type { PermissionName } from '@discord-mcp/contracts';
import {
  DiscordMcpError,
  PERMISSION_BITS,
  hasPermissions,
  runPlaybook,
} from '@discord-mcp/contracts';
import type { PlaybookStep } from '@discord-mcp/contracts';
import { checkMentions } from '@discord-mcp/policy';
import { defineHandler } from './executor.ts';
import type { ToolContext } from './executor.ts';
import { assertBotIdentity } from './permission-preflight.ts';

const stepLabel = (step: PlaybookStep, index: number): string =>
  step.label ?? `${index + 1}:${step.kind}`;

async function requirePermissions(ctx: ToolContext, channelId: string, names: PermissionName[]) {
  assertBotIdentity(ctx.botUserId);
  const have = await ctx.rest.getChannelMemberPermissions(channelId, ctx.botUserId);
  if (!hasPermissions(have, ...names.map((name) => PERMISSION_BITS[name]))) {
    throw new DiscordMcpError(
      'DISCORD_PERMISSION_MISSING',
      `The bot lacks the Discord permission(s) ${names.join(', ')} in this channel.`,
    );
  }
}

const errorMessage = (error: unknown): string =>
  error instanceof DiscordMcpError ? `${error.code}: ${error.message}` : 'unexpected step failure';

export const playbookHandlers = [
  defineHandler(runPlaybook, async (input, ctx) => {
    const channel = ctx.resolvedChannel ?? (await ctx.rest.getChannel(input.channel_id));
    const beforeSlowmode = channel.rate_limit_per_user ?? 0;
    const beforeTopic = channel.topic ?? null;
    const rest = ctx.rest;
    const channelId = input.channel_id;
    interface Rollback {
      label: string;
      undo: () => Promise<void>;
    }
    const rollbacks: Rollback[] = [];
    const results: {
      index: number;
      kind: string;
      label?: string;
      status: 'applied' | 'previewed' | 'failed' | 'rolled_back';
      result?: Record<string, unknown>;
      error?: string;
    }[] = [];

    for (const [index, step] of input.steps.entries()) {
      const label = stepLabel(step, index);
      const resultEntry: (typeof results)[number] = {
        index,
        kind: step.kind,
        ...(step.label ? { label: step.label } : {}),
        status: input.dry_run ? 'previewed' : 'applied',
      };
      try {
        switch (step.kind) {
          case 'slowmode': {
            await requirePermissions(ctx, channelId, ['MANAGE_CHANNELS']);
            if (input.dry_run) {
              resultEntry.result = {
                changes: [
                  { field: 'slowmode_seconds', before: beforeSlowmode, after: step.seconds },
                ],
              };
            } else {
              await rest.editChannel(channelId, { rateLimitPerUser: step.seconds });
              resultEntry.result = { slowmode_seconds: step.seconds };
              rollbacks.push({
                label,
                undo: async () => {
                  await rest.editChannel(channelId, { rateLimitPerUser: beforeSlowmode });
                },
              });
            }
            break;
          }
          case 'edit_channel_topic': {
            await requirePermissions(ctx, channelId, ['MANAGE_CHANNELS']);
            if (input.dry_run) {
              resultEntry.result = {
                changes: [{ field: 'topic', before: beforeTopic, after: step.topic }],
              };
            } else {
              await rest.editChannel(channelId, { topic: step.topic });
              resultEntry.result = { topic: step.topic };
              rollbacks.push({
                label,
                undo: async () => {
                  await rest.editChannel(channelId, { topic: beforeTopic });
                },
              });
            }
            break;
          }
          case 'send_message': {
            await requirePermissions(ctx, channelId, ['SEND_MESSAGES']);
            const verdict = checkMentions(
              {
                content: step.content,
                embeds: step.embeds,
                allowedMentions: { parse: ['users'] },
              },
              ctx.policy.massMentionMode,
            );
            if (!verdict.ok) throw new DiscordMcpError('MASS_MENTION_DENIED', verdict.message);
            if (input.dry_run) {
              resultEntry.result = {
                changes: [
                  { field: 'content', before: null, after: (step.content ?? '').slice(0, 200) },
                ],
              };
            } else {
              const message = await rest.sendMessage({
                channelId,
                content: step.content,
                embeds: step.embeds,
                allowedMentions: verdict.allowedMentions,
              });
              resultEntry.result = { message_id: message.id };
              rollbacks.push({
                label,
                undo: async () => {
                  await rest.deleteMessage(channelId, message.id);
                },
              });
            }
            break;
          }
          case 'create_thread': {
            await requirePermissions(ctx, channelId, ['CREATE_PUBLIC_THREADS']);
            if (input.dry_run) {
              resultEntry.result = {
                changes: [{ field: 'thread_name', before: null, after: step.name }],
              };
            } else {
              const thread = await rest.createThread({
                channelId,
                name: step.name,
                autoArchiveDuration: step.auto_archive_minutes,
              });
              resultEntry.result = { thread_id: thread.id, name: thread.name ?? step.name };
              rollbacks.push({
                label,
                undo: async () => {
                  await rest.deleteChannel(thread.id);
                },
              });
            }
            break;
          }
          case 'pin_message': {
            await requirePermissions(ctx, channelId, ['PIN_MESSAGES']);
            if (input.dry_run) {
              resultEntry.result = {
                changes: [{ field: 'pinned_message_id', before: null, after: step.message_id }],
              };
            } else {
              await rest.pinMessage(channelId, step.message_id);
              resultEntry.result = { message_id: step.message_id, pinned: true };
              rollbacks.push({
                label,
                undo: async () => {
                  await rest.unpinMessage(channelId, step.message_id);
                },
              });
            }
            break;
          }
        }
        results.push(resultEntry);
      } catch (error) {
        resultEntry.status = 'failed';
        resultEntry.error = errorMessage(error);
        results.push(resultEntry);
        const rolledBack: string[] = [];
        for (const rollback of [...rollbacks].reverse()) {
          try {
            await rollback.undo();
            rolledBack.push(rollback.label);
            const prior = results.find((entry) => entry.label === rollback.label);
            if (prior) prior.status = 'rolled_back';
          } catch (undoError) {
            ctx.logger.warn('playbook rollback failed', {
              step: rollback.label,
              error: undoError instanceof Error ? undoError.message : String(undoError),
            });
          }
        }
        return {
          guild_id: input.guild_id,
          channel_id: channelId,
          dry_run: input.dry_run,
          completed: false,
          applied_count: rollbacks.length - rolledBack.length,
          steps: results,
          rolled_back: rolledBack,
          error: resultEntry.error,
        };
      }
    }
    return {
      guild_id: input.guild_id,
      channel_id: channelId,
      dry_run: input.dry_run,
      completed: true,
      applied_count: rollbacks.length,
      steps: results,
      rolled_back: [],
    };
  }),
];
