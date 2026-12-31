#!/usr/bin/env node
/**
 * Operator CLI for the stored guild and principal policy rows, without hand-writing SQL.
 *
 * Usage: node scripts/policy-cli.mjs <path/to/db.sqlite> <command> [args] [options]
 *   list-guilds                                   every guild_config row
 *   get-guild <guildId>                           one guild_config row
 *   set-guild <guildId> [options]                 create or update a guild_config row
 *       --profile <read_only|community_ops|admin>   profile ceiling (default: read_only)
 *       --enable | --disable                        whether tools may act in this guild
 *       --allow-channels <id1,id2,...>              replace the channel allowlist
 *       --clear-channels                            remove every allowed channel
 *   list-principals [principalId]                 principal_policy rows (optionally one caller)
 *   set-principal <principalId> <guildId|*> [options]
 *       --scopes <scope1,scope2|*>                  granted MCP scopes (required to create)
 *       --deny-tools <tool1,tool2,...>              tools this caller may never run
 *       --expires <ISO 8601 | never>                expiry (default: never)
 *   delete-principal <principalId> <guildId|*>    remove a principal_policy row
 *
 * The same rules as the running server apply: a guild row can only lower the deployment's profile
 * ceiling, and principal rows can only narrow what a credential may do.
 */
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createSqliteStorage } = await import(
  pathToFileURL(path.join(root, 'packages', 'storage', 'src', 'index.ts')).href
);
const { MCP_SCOPES, PROFILES, TOOL_NAMES } = await import(
  pathToFileURL(path.join(root, 'packages', 'contracts', 'src', 'index.ts')).href
);

const usage = (message) => {
  if (message) console.error(`error: ${message}`);
  console.error('Run without arguments to see the full help.');
  process.exit(message ? 2 : 0);
};

const help = () => {
  const lines = [
    'Usage: node scripts/policy-cli.mjs <path/to/db.sqlite> <command> [args] [options]',
    '',
    'Commands:',
    '  list-guilds',
    '  get-guild <guildId>',
    '  set-guild <guildId> [--profile P] [--enable|--disable] [--allow-channels ids] [--clear-channels]',
    '  list-principals [principalId]',
    '  set-principal <principalId> <guildId|*> --scopes s1,s2 [--deny-tools t1,t2] [--expires ISO|never]',
    '  delete-principal <principalId> <guildId|*>',
    '',
    'Profiles: ' + PROFILES.join(', '),
    '',
    'Examples:',
    '  node scripts/policy-cli.mjs ./data.sqlite set-guild 123456789012345678 --profile admin --enable',
    '  node scripts/policy-cli.mjs ./data.sqlite set-guild 123456789012345678 --allow-channels 234,567',
    '  node scripts/policy-cli.mjs ./data.sqlite set-principal static:team-bot 123456789012345678 --scopes discord.guilds.read,discord.messages.read',
    '  node scripts/policy-cli.mjs ./data.sqlite set-principal oidc:user-1 \\* --deny-tools discord_prune_members,discord_ban_member',
    '  node scripts/policy-cli.mjs ./data.sqlite delete-principal oidc:user-1 \\*',
  ];
  console.log(lines.join('\n'));
};

const [, , dbArg, command, ...rest] = process.argv;
if (!dbArg && !command) {
  help();
  process.exit(0);
}
if (!dbArg || dbArg.startsWith('-')) usage('first argument must be the SQLite database path');
if (dbArg === ':memory:') usage('in-memory storage cannot be administered from the CLI');
if (!command || command.startsWith('-')) usage('a command is required');

const args = [];
const options = {};
for (let i = 0; i < rest.length; i += 1) {
  const token = rest[i];
  if (token.startsWith('--')) {
    const key = token.slice(2);
    const next = rest[i + 1];
    const flagOnly = key === 'enable' || key === 'disable' || key === 'clear-channels';
    if (flagOnly) {
      options[key] = true;
      continue;
    }
    if (next === undefined || next.startsWith('--')) usage(`option --${key} needs a value`);
    options[key] = next;
    i += 1;
  } else {
    args.push(token);
  }
}

const SNOWFLAKE = /^\d{1,20}$/;
const splitList = (value) =>
  value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

const requireGuildId = (value, label) => {
  if (!value || !SNOWFLAKE.test(value)) {
    usage(`${label} must be a Discord snowflake ID (1-20 digits), got "${value ?? ''}"`);
  }
  return value;
};

const parseScopes = (raw) => {
  const scopes = splitList(raw ?? '');
  if (scopes.length === 0) return [];
  if (scopes.includes('*')) return ['*'];
  const known = MCP_SCOPES;
  const unknown = scopes.filter((scope) => !known.includes(scope));
  if (unknown.length > 0) {
    usage(`unknown scope(s): ${unknown.join(', ')}. Valid: ${known.join(', ')}`);
  }
  return scopes;
};

const parseDenyTools = (raw) => {
  const tools = splitList(raw ?? '');
  const unknown = tools.filter((tool) => !TOOL_NAMES.includes(tool));
  if (unknown.length > 0) {
    usage(`unknown tool name(s): ${unknown.join(', ')} (see the README tool catalog)`);
  }
  return tools;
};

const parseProfile = (raw) => {
  if (raw === undefined) return undefined;
  if (!PROFILES.includes(raw)) {
    usage(`--profile must be one of ${PROFILES.join(', ')}, got "${raw}"`);
  }
  return raw;
};

const storage = await createSqliteStorage(path.resolve(dbArg));
const nowIso = new Date().toISOString();

try {
  switch (command) {
    case 'list-guilds': {
      const rows = await storage.guildConfig.list();
      if (rows.length === 0) {
        console.log('no guild_config rows (every guild uses the deployment defaults)');
        break;
      }
      for (const row of rows) {
        console.log(
          [
            row.guildId,
            `profile=${row.profile}`,
            row.enabled ? 'enabled' : 'disabled',
            `channels=${row.allowedChannelIds.length}`,
            `updated=${row.updatedAt}`,
          ].join('  '),
        );
      }
      break;
    }
    case 'get-guild': {
      const guildId = requireGuildId(args[0], 'guildId');
      const row = await storage.guildConfig.get(guildId);
      if (!row) {
        console.log(`no guild_config row for ${guildId} (deployment defaults apply)`);
        break;
      }
      console.log(JSON.stringify(row, null, 2));
      break;
    }
    case 'set-guild': {
      const guildId = requireGuildId(args[0], 'guildId');
      const existing = await storage.guildConfig.get(guildId);
      const profile = parseProfile(options['profile']) ?? existing?.profile ?? 'read_only';
      const enabled =
        options.enable === true
          ? true
          : options.disable === true
            ? false
            : (existing?.enabled ?? true);
      let allowedChannelIds = existing?.allowedChannelIds ?? [];
      if (options['clear-channels'] === true && options['allow-channels'] !== undefined) {
        usage('pass either --allow-channels or --clear-channels, not both');
      }
      if (options['clear-channels'] === true) allowedChannelIds = [];
      if (options['allow-channels'] !== undefined) {
        allowedChannelIds = splitList(options['allow-channels']);
        const invalid = allowedChannelIds.filter((id) => !SNOWFLAKE.test(id));
        if (invalid.length > 0) usage(`invalid channel ID(s): ${invalid.join(', ')}`);
      }
      const settings = existing?.settings ?? {};
      await storage.guildConfig.upsert({
        guildId,
        enabled,
        profile,
        allowedChannelIds,
        settings,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
      });
      console.log(
        `guild ${guildId}: profile=${profile} ${enabled ? 'enabled' : 'disabled'} channels=${allowedChannelIds.length}`,
      );
      break;
    }
    case 'list-principals': {
      const principalId = args[0];
      // The store only lists per principal; when no principal is given, enumerate the distinct
      // principals from every row through a get-by-principal sweep of the known namespace is not
      // possible, so require an exact principal or list nothing.
      if (!principalId) {
        console.log(
          'pass a principal ID to list its rows (the store keeps no global index), e.g. list-principals local:operator',
        );
        break;
      }
      const rows = await storage.principalPolicy.listForPrincipal(principalId);
      if (rows.length === 0) {
        console.log(`no principal_policy rows for ${principalId}`);
        break;
      }
      for (const row of rows) {
        console.log(
          [
            row.principalId,
            `guild=${row.guildId}`,
            `scopes=${row.scopes.join(',') || 'none'}`,
            `denied=${row.deniedTools.join(',') || 'none'}`,
            row.expiresAt ? `expires=${row.expiresAt}` : 'expires=never',
            `updated=${row.createdAt}`,
          ].join('  '),
        );
      }
      break;
    }
    case 'set-principal': {
      const principalId = args[0];
      const guildId = args[1];
      if (!principalId || principalId.startsWith('-')) usage('a principal ID is required');
      if (!guildId || guildId.startsWith('-')) {
        usage('a guild ID or * (every guild) is required');
      }
      if (guildId !== '*' && !SNOWFLAKE.test(guildId)) {
        usage(`guildId must be a snowflake or *, got "${guildId}"`);
      }
      const scopes = parseScopes(options.scopes);
      const deniedTools = parseDenyTools(options['deny-tools']);
      const existing = await storage.principalPolicy.listForPrincipal(principalId);
      const current = existing.find((row) => row.guildId === guildId);
      if (scopes.length === 0 && !current) {
        usage('--scopes is required when creating a principal policy row');
      }
      const expiresRaw = options.expires;
      let expiresAt = current?.expiresAt ?? null;
      if (expiresRaw === 'never') expiresAt = null;
      else if (expiresRaw !== undefined) {
        const parsed = Date.parse(expiresRaw);
        if (!Number.isFinite(parsed))
          usage(`--expires must be an ISO 8601 date, got "${expiresRaw}"`);
        expiresAt = new Date(parsed).toISOString();
      }
      await storage.principalPolicy.upsert({
        principalId,
        guildId,
        scopes: scopes.length > 0 ? scopes : (current?.scopes ?? []),
        deniedTools:
          deniedTools.length > 0 || options['deny-tools'] !== undefined
            ? deniedTools
            : (current?.deniedTools ?? []),
        createdAt: current?.createdAt ?? nowIso,
        expiresAt,
      });
      console.log(
        `principal ${principalId} guild ${guildId}: scopes=${scopes.length} denied=${deniedTools.length} expires=${expiresAt ?? 'never'}`,
      );
      break;
    }
    case 'delete-principal': {
      const principalId = args[0];
      const guildId = args[1];
      if (!principalId || !guildId) usage('a principal ID and a guild ID (or *) are required');
      await storage.principalPolicy.delete(principalId, guildId);
      console.log(`deleted principal_policy row for ${principalId} @ ${guildId} (if it existed)`);
      break;
    }
    default:
      usage(`unknown command "${command}"`);
  }
} finally {
  await storage.close();
}
