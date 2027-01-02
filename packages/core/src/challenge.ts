/**
 * Enriched confirmation challenges: decode the requested action into human-readable change
 * summaries and risk warnings so models and users approve exact changes instead of raw snowflakes.
 *
 * Pure and argument-only by design: no Discord reads happen here, so issuing a challenge never
 * costs a rate-limit request and stays deterministic. Dry runs (see the executor and write
 * handlers) carry the full before/after diff instead, because they may read current state.
 */
import type { DiscordChannel } from '@discord-mcp/contracts';
import { PERMISSION_BITS, PERMISSION_NAMES, parsePermissionBits } from '@discord-mcp/contracts';
import type { DiffEntry } from '@discord-mcp/contracts';
import { snowflakeToIso } from './views.ts';

export interface ChallengeDetail {
  readonly changes?: readonly { field: string; after: string }[];
  readonly warnings?: readonly string[];
}

const describeBits = (bitfield: string): string => {
  const bits = parsePermissionBits(bitfield);
  if (bits === 0n) return 'none';
  return PERMISSION_NAMES.filter((name) => (bits & PERMISSION_BITS[name]) !== 0n).join(', ');
};

const describeValue = (value: unknown): string => {
  if (value === null) return 'clear';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length === 0
      ? '""'
      : trimmed.length > 80
        ? `${trimmed.slice(0, 77)}...`
        : trimmed;
  }
  return String(value);
};

/** Discord rejects bulk deletes containing messages older than 14 days. */
export const BULK_DELETE_MAX_AGE_MS = 14 * 86_400_000;

/** IDs in `messageIds` older than the bulk-delete age limit, computed from snowflake timestamps. */
export function tooOldForBulkDelete(messageIds: readonly string[], nowMs: number): string[] {
  return messageIds.filter((id) => {
    const createdAt = Date.parse(snowflakeToIso(id));
    return nowMs - createdAt > BULK_DELETE_MAX_AGE_MS;
  });
}

const formatDuration = (minutes: number): string => {
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)} day(s)`;
  if (minutes % 60 === 0) return `${minutes / 60} hour(s)`;
  return `${minutes} minute(s)`;
};

const channelLabel = (channel: DiscordChannel | null): string =>
  channel && channel.name ? `"${channel.name}"` : '';

/**
 * Decodes a destructive/write tool call into challenge `changes` and `warnings`.
 * Everything here comes from the arguments (plus an already-resolved channel, when the executor
 * has one); no Discord state is read.
 */
export function challengeDetail(
  toolName: string,
  args: Record<string, unknown>,
  resolvedChannel: DiscordChannel | null,
  nowMs: number,
): ChallengeDetail {
  const changes: { field: string; after: string }[] = [];
  const warnings: string[] = [];
  const change = (field: string, value: unknown): void => {
    changes.push({ field, after: describeValue(value) });
  };

  switch (toolName) {
    case 'discord_edit_role': {
      if (Array.isArray(args.permissions)) {
        change('permissions', args.permissions.map(describeValue).join(', '));
      }
      if (args.name !== undefined) change('name', args.name);
      if (args.color !== undefined) change('color', args.color);
      if (args.hoist !== undefined) change('hoist', args.hoist);
      if (args.mentionable !== undefined) change('mentionable', args.mentionable);
      break;
    }
    case 'discord_edit_channel': {
      for (const field of [
        'name',
        'topic',
        'parent_id',
        'position',
        'slowmode_seconds',
        'nsfw',
        'user_limit',
        'bitrate_kbps',
        'archived',
        'locked',
      ]) {
        if (args[field] !== undefined) change(field, args[field]);
      }
      break;
    }
    case 'discord_bulk_delete_messages': {
      const ids = Array.isArray(args.message_ids) ? (args.message_ids as string[]) : [];
      const tooOld = tooOldForBulkDelete(ids, nowMs);
      warnings.push(
        `This permanently deletes ${ids.length} message(s) in ${channelLabel(resolvedChannel) || 'the channel'}. It cannot be undone.`,
      );
      if (tooOld.length > 0) {
        warnings.push(
          `${tooOld.length} of these message(s) are older than 14 days (e.g. ${tooOld.slice(0, 5).join(', ')}); Discord rejects the whole request while they are included.`,
        );
      }
      break;
    }
    case 'discord_prune_members': {
      const roles = Array.isArray(args.include_roles) ? (args.include_roles as string[]) : [];
      warnings.push(
        `This kicks every member inactive for ${args.days ?? 7} day(s) ${
          roles.length > 0
            ? `who holds one of the ${roles.length} given role(s)`
            : 'and has no role'
        }. Members do not come back automatically. Run discord_prune_preview first to see the exact count.`,
      );
      break;
    }
    case 'discord_ban_member': {
      const seconds =
        typeof args.delete_message_seconds === 'number' ? args.delete_message_seconds : 0;
      warnings.push(
        `This bans user ${args.user_id ?? '?'} from the guild${
          seconds > 0
            ? ` and deletes their messages from the last ${
                seconds % 86_400 === 0 ? `${seconds / 86_400} day(s)` : `${seconds} second(s)`
              }`
            : ''
        }.`,
      );
      break;
    }
    case 'discord_timeout_member': {
      warnings.push(
        `This times out user ${args.user_id ?? '?'} for ${formatDuration(
          typeof args.duration_minutes === 'number' ? args.duration_minutes : 0,
        )}: they cannot send messages or speak until it expires.`,
      );
      break;
    }
    case 'discord_kick_member': {
      warnings.push(
        `This removes member ${args.user_id ?? '?'} from the guild. They can rejoin via an invite.`,
      );
      break;
    }
    case 'discord_delete_channel': {
      if (resolvedChannel) {
        warnings.push(
          `This permanently deletes "${resolvedChannel.name ?? resolvedChannel.id}" and every message in it. This cannot be undone.`,
        );
      } else {
        warnings.push('This permanently deletes the channel. This cannot be undone.');
      }
      break;
    }
    case 'discord_delete_role': {
      warnings.push(
        'Members immediately lose this role and its per-channel permission overrides; recreating an identical role does not restore them.',
      );
      break;
    }
    case 'discord_leave_guild': {
      warnings.push(
        'The bot leaves this guild and loses every capability in it until someone with Manage Server re-invites it.',
      );
      break;
    }
    case 'discord_delete_channel_permission': {
      warnings.push(
        `This removes the permission overwrite for target ${args.target_id ?? '?'} on ${channelLabel(resolvedChannel) || 'the channel'}; the target falls back to inherited permissions.`,
      );
      break;
    }
    case 'discord_delete_invite': {
      warnings.push(
        `This revokes invite "${args.code ?? '?'}" immediately; anyone holding the link loses access.`,
      );
      break;
    }
    case 'discord_delete_automod_rule': {
      warnings.push(
        `This deletes AutoModeration rule ${args.rule_id ?? '?'}; matching content will no longer be blocked or alerted on until a replacement rule exists.`,
      );
      break;
    }
    case 'discord_delete_webhook': {
      warnings.push(
        `This permanently deletes webhook ${args.webhook_id ?? '?'}; every integration or automation using its URL stops working immediately.`,
      );
      break;
    }
    case 'discord_unban_member': {
      changes.push({ field: 'user_id', after: describeValue(args.user_id) });
      break;
    }
    case 'discord_run_playbook': {
      const steps = Array.isArray(args.steps) ? (args.steps as Record<string, unknown>[]) : [];
      for (const [index, step] of steps.entries()) {
        const kind = typeof step?.kind === 'string' ? step.kind : '?';
        const detail = describeValue(
          step?.content ?? step?.name ?? step?.topic ?? step?.seconds ?? step?.message_id,
        );
        changes.push({ field: `step_${index + 1}.${kind}`, after: detail });
      }
      warnings.push(
        `This executes ${steps.length} ordered steps as one action. If a step fails, previously applied reversible steps are rolled back in reverse order, but Discord may not undo side effects that are already visible (for example a posted message being briefly seen).`,
      );
      break;
    }
    default:
      break;
  }
  return {
    ...(changes.length > 0 ? { changes } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** Dry-run diff for `discord_edit_role`-style calls; permission bitfields decode to names. */
export function roleDiffEntry(field: string, before: unknown, after: unknown): DiffEntry | null {
  if (field === 'permissions') {
    const format = (value: unknown): string =>
      typeof value === 'string' && /^\d+$/.test(value) ? describeBits(value) : describeValue(value);
    return { field, before: format(before), after: format(after) };
  }
  if (before === after) return null;
  return {
    field,
    ...(before !== undefined ? { before: describeValue(before) } : {}),
    ...(after !== undefined ? { after: describeValue(after) } : {}),
  };
}
