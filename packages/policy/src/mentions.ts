import type { AllowedMentions, EmbedInput } from '@discord-mcp/contracts';
import { containsMassMention, countUserMentions, MAX_USER_MENTIONS } from '@discord-mcp/contracts';
import type { MassMentionMode } from './policy-engine.ts';

export interface MentionCheckInput {
  readonly content?: string;
  readonly embeds?: readonly EmbedInput[];
  readonly allowedMentions?: {
    readonly parse?: readonly ('users' | 'everyone' | 'roles')[];
    readonly users?: readonly string[];
    readonly roles?: readonly string[];
    readonly repliedUser?: boolean;
  };
}

export type MentionVerdict =
  | { readonly ok: true; readonly allowedMentions: AllowedMentions }
  | { readonly ok: false; readonly message: string };

/**
 * `parse` and explicit `users`/`roles` targets are mutually exclusive in Discord's
 * `allowed_mentions`: sending both (e.g. `{parse:['users'],users:['1234']}`) is rejected.
 * The transport normalizes this object, so we only ever emit one of the two forms.
 */
type OutgoingMentions = Omit<AllowedMentions, 'parse'> & {
  parse?: AllowedMentions['parse'];
};

/**
 * Applies the mass-mention policy and returns the `allowed_mentions` object to send to Discord.
 * In `deny` mode (the default) @everyone, @here and role mentions are refused and Discord is told
 * to ping at most the listed users.
 */
export function checkMentions(input: MentionCheckInput, mode: MassMentionMode): MentionVerdict {
  const requested = input.allowedMentions;
  if (mode === 'allow') {
    const hasExplicitTargets =
      (requested?.users?.length ?? 0) > 0 || (requested?.roles?.length ?? 0) > 0;
    const allowedMentions: OutgoingMentions = { repliedUser: requested?.repliedUser ?? false };
    // Explicit targets and `parse` cannot coexist in a Discord payload.
    if (!hasExplicitTargets) {
      allowedMentions.parse = requested?.parse?.length ? [...requested.parse] : ['users'];
    }
    if (requested?.users?.length) allowedMentions.users = [...requested.users];
    if (requested?.roles?.length) allowedMentions.roles = [...requested.roles];
    return { ok: true, allowedMentions: allowedMentions as AllowedMentions };
  }

  const content = input.content ?? '';
  if (containsMassMention(content)) {
    return {
      ok: false,
      message:
        'Mass mentions (@everyone, @here, role mentions) are not allowed on this server. ' +
        'Mention individual users instead (<@id>), at most 10 per message.',
    };
  }
  const embedText = (input.embeds ?? [])
    .map((embed) =>
      [
        embed.title,
        embed.description,
        embed.footer?.text,
        embed.author?.name,
        ...(embed.fields ?? []).flatMap((field) => [field.name, field.value]),
      ].join(' '),
    )
    .join(' ');
  if (containsMassMention(embedText)) {
    return {
      ok: false,
      message: 'Mass mention tokens inside embeds are not allowed on this server.',
    };
  }
  if (countUserMentions(content) > MAX_USER_MENTIONS) {
    return {
      ok: false,
      message: `The message mentions more than ${MAX_USER_MENTIONS} users. Split it into several messages.`,
    };
  }
  if (requested?.parse?.includes('everyone') || requested?.parse?.includes('roles')) {
    return {
      ok: false,
      message: 'allowed_mentions.parse may only contain "users" on this server.',
    };
  }
  if (requested?.roles && requested.roles.length > 0) {
    return { ok: false, message: 'allowed_mentions.roles must be empty on this server.' };
  }
  if (requested?.users && requested.users.length > 0) {
    // Keep the caller's narrower explicit allow-list instead of widening it to every user.
    return {
      ok: true,
      allowedMentions: { users: [...requested.users], repliedUser: false },
    };
  }
  return {
    ok: true,
    allowedMentions: { parse: ['users'], repliedUser: false },
  };
}
