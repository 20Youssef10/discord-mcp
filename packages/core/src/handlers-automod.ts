/** AutoMod CRUD handlers: Discord-native rules, zero message-content persistence. */
import {
  DiscordMcpError,
  PERMISSION_BITS,
  createAutomodRule,
  deleteAutomodRule,
  editAutomodRule,
  hasPermissions,
  listAutomodRules,
} from '@discord-mcp/contracts';
import { defineHandler } from './executor.ts';
import type { ToolContext } from './executor.ts';

const EVENT_NAMES: Record<number, 'message_send' | 'message_edit'> = {
  1: 'message_send',
  2: 'message_edit',
};
const TRIGGER_NAMES: Record<
  number,
  'keyword' | 'harmful_link' | 'spam' | 'mention_spam' | 'preset' | 'keyword_preset'
> = {
  1: 'keyword',
  2: 'harmful_link',
  3: 'spam',
  4: 'mention_spam',
  6: 'preset',
  7: 'keyword_preset',
};
const ACTION_NAMES: Record<number, 'block_message' | 'send_alert_message' | 'timeout'> = {
  1: 'block_message',
  2: 'send_alert_message',
  3: 'timeout',
};
const PRESET_NAMES: Record<number, 'profanity' | 'sexual_content' | 'slurs'> = {
  1: 'profanity',
  2: 'sexual_content',
  3: 'slurs',
};

function automodView(raw: Record<string, unknown>) {
  const metadata = (raw.trigger_metadata ?? {}) as Record<string, unknown>;
  const preset =
    typeof metadata.preset_type === 'number' ? PRESET_NAMES[metadata.preset_type] : undefined;
  return {
    id: String(raw.id ?? ''),
    guild_id: String(raw.guild_id ?? ''),
    name: String(raw.name ?? ''),
    event_type: EVENT_NAMES[Number(raw.event_type)] ?? 'message_send',
    trigger_type: TRIGGER_NAMES[Number(raw.trigger_type)] ?? 'keyword',
    trigger_metadata: {
      ...(Array.isArray(metadata.keyword_filter)
        ? { keyword_filter: metadata.keyword_filter.map(String) }
        : {}),
      ...(Array.isArray(metadata.regex_patterns)
        ? { regex_patterns: metadata.regex_patterns.map(String) }
        : {}),
      ...(Array.isArray(metadata.allow_list)
        ? { allow_list: metadata.allow_list.map(String) }
        : {}),
      ...(preset ? { preset_type: preset } : {}),
      ...(typeof metadata.mention_limit === 'number'
        ? { mention_limit: metadata.mention_limit }
        : {}),
      ...(typeof metadata.mention_raid_protection_enabled === 'boolean'
        ? { mention_raid_protection: metadata.mention_raid_protection_enabled }
        : {}),
    },
    actions: ((raw.actions ?? []) as Record<string, unknown>[]).map((action) => ({
      type: ACTION_NAMES[Number(action.type)] ?? 'block_message',
      ...(typeof action.channel_id === 'string' ? { channel_id: action.channel_id } : {}),
      ...(typeof action.duration_seconds === 'number'
        ? { duration_seconds: action.duration_seconds }
        : {}),
      ...(typeof action.custom_message === 'string'
        ? { custom_message: action.custom_message }
        : {}),
    })),
    enabled: Boolean(raw.enabled),
    exempt_roles: ((raw.exempt_roles ?? []) as unknown[]).map(String),
    exempt_channels: ((raw.exempt_channels ?? []) as unknown[]).map(String),
    ...(typeof raw.creator_id === 'string' ? { creator_id: raw.creator_id } : {}),
  };
}

async function requireManageGuild(ctx: ToolContext, guildId: string): Promise<void> {
  // Read tools may run before the bot identity is known; Discord still enforces the permission.
  if (!ctx.botUserId) return;
  const have = await ctx.rest.getGuildMemberPermissions(guildId, ctx.botUserId);
  if (!hasPermissions(have, PERMISSION_BITS.MANAGE_GUILD)) {
    throw new DiscordMcpError(
      'DISCORD_PERMISSION_MISSING',
      'The bot lacks the Manage Guild permission needed for AutoMod rules.',
    );
  }
}

export const automodHandlers = [
  defineHandler(listAutomodRules, async (input, ctx) => {
    await requireManageGuild(ctx, input.guild_id);
    const rules = await ctx.rest.listAutomodRules(input.guild_id);
    return {
      guild_id: input.guild_id,
      rules: rules.map((raw) =>
        input.compact
          ? {
              id: String(raw.id ?? ''),
              name: String(raw.name ?? ''),
              enabled: Boolean(raw.enabled),
            }
          : automodView(raw),
      ),
      count: rules.length,
    };
  }),

  defineHandler(createAutomodRule, async (input, ctx) => {
    await requireManageGuild(ctx, input.guild_id);
    const body = {
      name: input.name,
      event_type: input.event_type === 'message_edit' ? 2 : 1,
      trigger_type: {
        keyword: 1,
        harmful_link: 2,
        spam: 3,
        mention_spam: 4,
        preset: 6,
        keyword_preset: 7,
      }[input.trigger_type],
      trigger_metadata: {
        ...(input.trigger_metadata?.keyword_filter
          ? { keyword_filter: input.trigger_metadata.keyword_filter }
          : {}),
        ...(input.trigger_metadata?.regex_patterns
          ? { regex_patterns: input.trigger_metadata.regex_patterns }
          : {}),
        ...(input.trigger_metadata?.allow_list
          ? { allow_list: input.trigger_metadata.allow_list }
          : {}),
        ...(input.trigger_metadata?.preset_type
          ? {
              preset_type: {
                profanity: 1,
                sexual_content: 2,
                slurs: 3,
              }[input.trigger_metadata.preset_type],
            }
          : {}),
        ...(input.trigger_metadata?.mention_limit !== undefined
          ? { mention_limit: input.trigger_metadata.mention_limit }
          : {}),
        ...(input.trigger_metadata?.mention_raid_protection !== undefined
          ? { mention_raid_protection_enabled: input.trigger_metadata.mention_raid_protection }
          : {}),
      },
      actions: input.actions.map((action) => ({
        type: { block_message: 1, send_alert_message: 2, timeout: 3 }[action.type],
        ...(action.channel_id ? { channel_id: action.channel_id } : {}),
        ...(action.duration_seconds !== undefined
          ? { duration_seconds: action.duration_seconds }
          : {}),
        ...(action.custom_message ? { custom_message: action.custom_message } : {}),
      })),
      enabled: input.enabled,
      ...(input.exempt_roles ? { exempt_roles: input.exempt_roles } : {}),
      ...(input.exempt_channels ? { exempt_channels: input.exempt_channels } : {}),
    };
    const rule = await ctx.rest.createAutomodRule(input.guild_id, body, input.reason);
    return { rule: automodView(rule) };
  }),

  defineHandler(editAutomodRule, async (input, ctx) => {
    await requireManageGuild(ctx, input.guild_id);
    const changed = (
      [
        'name',
        'event_type',
        'trigger_metadata',
        'actions',
        'enabled',
        'exempt_roles',
        'exempt_channels',
      ] as const
    ).filter((key) => input[key] !== undefined);
    const body: Record<string, unknown> = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.event_type !== undefined)
      body.event_type = input.event_type === 'message_edit' ? 2 : 1;
    if (input.trigger_metadata !== undefined) {
      const m = input.trigger_metadata;
      body.trigger_metadata = {
        ...(m.keyword_filter ? { keyword_filter: m.keyword_filter } : {}),
        ...(m.regex_patterns ? { regex_patterns: m.regex_patterns } : {}),
        ...(m.allow_list ? { allow_list: m.allow_list } : {}),
        ...(m.preset_type
          ? { preset_type: { profanity: 1, sexual_content: 2, slurs: 3 }[m.preset_type] }
          : {}),
        ...(m.mention_limit !== undefined ? { mention_limit: m.mention_limit } : {}),
        ...(m.mention_raid_protection !== undefined
          ? { mention_raid_protection_enabled: m.mention_raid_protection }
          : {}),
      };
    }
    if (input.actions !== undefined)
      body.actions = input.actions.map((action) => ({
        type: { block_message: 1, send_alert_message: 2, timeout: 3 }[action.type],
        ...(action.channel_id ? { channel_id: action.channel_id } : {}),
        ...(action.duration_seconds !== undefined
          ? { duration_seconds: action.duration_seconds }
          : {}),
        ...(action.custom_message ? { custom_message: action.custom_message } : {}),
      }));
    if (input.enabled !== undefined) body.enabled = input.enabled;
    if (input.exempt_roles !== undefined) body.exempt_roles = input.exempt_roles;
    if (input.exempt_channels !== undefined) body.exempt_channels = input.exempt_channels;
    const rule = await ctx.rest.editAutomodRule(input.guild_id, input.rule_id, body, input.reason);
    return { rule: automodView(rule), changed: [...changed] };
  }),

  defineHandler(deleteAutomodRule, async (input, ctx) => {
    await requireManageGuild(ctx, input.guild_id);
    await ctx.rest.deleteAutomodRule(input.guild_id, input.rule_id, input.reason);
    return { guild_id: input.guild_id, rule_id: input.rule_id, deleted: true };
  }),
];
