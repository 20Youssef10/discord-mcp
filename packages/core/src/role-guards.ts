/**
 * Reusable Discord role-hierarchy guards. Role assignment/removal and role deletion must enforcethe same rules Discord itself applies: @everyone and managed roles are protected, and the bot may
 * only affect roles below its own highest role (guild owners are exempt).
 */
import { DiscordMcpError } from '@discord-mcp/contracts';
import type { DiscordRole } from '@discord-mcp/contracts';
import type { ToolContext } from './executor.ts';
import { assertBotIdentity } from './permission-preflight.ts';

export interface RoleContext {
  readonly isOwner: boolean;
  readonly botTop: number;
  readonly positions: ReadonlyMap<string, number>;
  readonly roles: readonly DiscordRole[];
}

/** Role hierarchy as Discord sees it: positions of every role, the bot's highest, and ownership. */
export async function roleContext(ctx: ToolContext, guildId: string): Promise<RoleContext> {
  const botId = ctx.botUserId ?? '';
  const [guild, me, roles] = await Promise.all([
    ctx.rest.getGuild(guildId),
    ctx.rest.getGuildMember(guildId, botId),
    ctx.rest.listGuildRoles(guildId),
  ]);
  const positions = new Map(roles.map((role) => [role.id, role.position ?? 0]));
  const top = (ids: readonly string[]) =>
    ids.reduce((best, id) => Math.max(best, positions.get(id) ?? -1), -1);
  return {
    isOwner: guild.owner_id === botId,
    botTop: top(me.roles ?? []),
    positions,
    roles,
  };
}

/** Rejects a role that sits at or above the bot's top role, unless the bot owns the guild. */
export function assertBotAbove(context: RoleContext | null, position: number, what: string): void {
  if (!context || context.isOwner) return;
  if (position >= context.botTop) {
    throw new DiscordMcpError(
      'DISCORD_PERMISSION_MISSING',
      `The bot's highest role is not above ${what}; Discord would reject the change.`,
    );
  }
}

/** Guards assign_role / remove_role: the role and the target member must both be below the bot. */
export async function memberRoleGuard(
  ctx: ToolContext,
  guildId: string,
  userId: string,
  roleId: string,
): Promise<void> {
  assertBotIdentity(ctx.botUserId);
  const context = await roleContext(ctx, guildId);
  const positions = context.positions;
  if (!positions.has(roleId))
    throw new DiscordMcpError('NOT_FOUND', 'No role with this ID exists in this guild.');
  if (roleId === guildId) {
    throw new DiscordMcpError('FORBIDDEN', 'The @everyone role cannot be assigned or removed.');
  }
  const role = context.roles.find((candidate) => candidate.id === roleId);
  if (role?.managed) {
    throw new DiscordMcpError(
      'FORBIDDEN',
      'This role is managed by an integration and cannot be changed by hand.',
    );
  }
  if (context.isOwner) return;
  assertBotAbove(context, positions.get(roleId) ?? -1, 'this role');
  const member = await ctx.rest.getGuildMember(guildId, userId);
  const memberTop = (member.roles ?? []).reduce(
    (best, id) => Math.max(best, positions.get(id) ?? -1),
    -1,
  );
  if (memberTop >= context.botTop) {
    throw new DiscordMcpError(
      'DISCORD_PERMISSION_MISSING',
      'The member is not below the bot in the role hierarchy; Discord would reject the change.',
    );
  }
}
