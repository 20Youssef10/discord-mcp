import { z } from 'zod/v4';
import { GuildId, IsoDateTime, defineTool } from './common.ts';

/**
 * Self-service view over the MCP server's own audit trail (not the Discord audit log — that is
 * `discord_get_audit_log`). Rows are structural by design: they never contain message content,
 * embeds or tokens, so exposing them through a tool is safe.
 */
export const queryMcpAudit = defineTool({
  name: 'discord_query_mcp_audit',
  title: 'Query MCP audit trail',
  description:
    'Searches this MCP server\u2019s own audit trail: which principal ran which tool, when, with what decision and ' +
    'outcome. Use it to answer questions like "what tools did the agent run today?" without opening SQLite. ' +
    'This is the MCP server audit trail, not the Discord audit log (use discord_get_audit_log for that). ' +
    'Sensitive: available only with the admin profile and the discord.audit.read scope.',
  risk: 'read',
  scopes: ['discord.audit.read'],
  minProfile: 'admin',
  requiresConfirmation: false,
  featureFlag: null,
  input: z.object({
    guild_id: GuildId.optional().describe('Only events for this guild'),
    principal_id: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Only events by this caller, e.g. local:operator or static:team-bot'),
    tool_name: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe('Only events for this tool, e.g. discord_ban_member'),
    since: IsoDateTime.optional().describe('Only events at or after this time'),
    limit: z.number().int().min(1).max(200).default(50).describe('Events to return (1-200)'),
  }),
  output: z.object({
    events: z.array(
      z.object({
        occurred_at: IsoDateTime,
        principal_id: z.string(),
        tool_name: z.string(),
        guild_id: GuildId.nullable(),
        resource_id: z.string().nullable(),
        risk_level: z.string(),
        decision: z.string(),
        result: z.string(),
        discord_status: z.number().int().nullable(),
        correlation_id: z.string(),
        metadata: z
          .record(z.string(), z.unknown())
          .describe('Sanitized event metadata (profile, error code, duration); never content'),
      }),
    ),
    count: z.number().int(),
    filter: z.record(z.string(), z.unknown()).describe('The filter that was applied'),
  }),
});

export type QueryMcpAuditOutput = z.infer<typeof queryMcpAudit.output>;
