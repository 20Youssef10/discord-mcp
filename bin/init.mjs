#!/usr/bin/env node
/**
 * Interactive onboarding wizard for `@shinzero/discord-mcp` (`discord-mcp init`).
 *
 * Validates the bot token against Discord's `/users/@me`, optionally lists the guilds the bot
 * belongs to so the operator can pick `DISCORD_ALLOWED_GUILD_IDS`, writes a `.env` file with
 * 0600 permissions and prints ready-to-paste MCP client configs. The token is never printed and
 * generated client configs reference the environment rather than embedding secrets.
 *
 * Supports non-interactive flags for scripting and tests:
 *   node bin/init.mjs --token <bot-token> --profile read_only --guilds 123,456 \
 *     --out /path/to/.env --no-network [--client claude-desktop]
 */
import { chmodSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

const USAGE = `Usage: discord-mcp init [options]

Options:
  --token <value>        Discord bot token (default: DISCORD_BOT_TOKEN from the environment)
  --profile <name>       read_only | community_ops | admin (default: read_only)
  --guilds <ids>         Comma-separated guild IDs (omit to allow none / pick interactively)
  --channels <ids>       Optional comma-separated channel allowlist
  --out <path>           Where to write the .env file (default: .env)
  --client <name>        Print one client config: claude-desktop | claude-code | cursor | vscode
  --no-network          Skip Discord token/guild verification (for offline setup)
  --help                Show this help

Generated client configs reference DISCORD_BOT_TOKEN from the environment; the token is never
embedded in a config file or printed to stdout.
`;

const PROFILES = ['read_only', 'community_ops', 'admin'];
const SNOWFLAKE = /^[0-9]{1,20}$/;

function parseArgs(argv) {
  const args = argv[0] === 'init' ? argv.slice(1) : argv;
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === '--help' || flag === '-h') return { help: true };
    if (flag === '--no-network') {
      options.noNetwork = true;
      continue;
    }
    const value = args[i + 1];
    const key = {
      '--token': 'token',
      '--profile': 'profile',
      '--guilds': 'guilds',
      '--channels': 'channels',
      '--out': 'out',
      '--client': 'client',
    }[flag];
    if (!key || !value || value.startsWith('--')) {
      throw new Error(`Unknown or incomplete option: ${flag}`);
    }
    options[key] = value;
    i += 1;
  }
  return options;
}

function validateIds(raw, label) {
  const ids = (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!SNOWFLAKE.test(id)) throw new Error(`${label} contains an invalid snowflake: ${id}`);
  }
  return ids;
}

async function ask(rl, question, fallback = '') {
  const answer = await rl.question(`${question}${fallback ? ` [${fallback}]` : ''}: `);
  return answer.trim() || fallback;
}

async function verifyToken(token) {
  const response = await fetch('https://discord.com/api/v10/users/@me', {
    headers: { Authorization: `Bot ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) {
    throw new Error(
      response.status === 401
        ? 'Discord rejected the bot token (401). Check the token in the developer portal.'
        : `Discord identity check failed with HTTP ${response.status}.`,
    );
  }
  const user = await response.json();
  const guildsResponse = await fetch('https://discord.com/api/v10/users/@me/guilds?limit=200', {
    headers: { Authorization: `Bot ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
  });
  const guilds = guildsResponse.ok ? await guildsResponse.json() : [];
  return { user, guilds: Array.isArray(guilds) ? guilds : [] };
}

function clientConfig(client, outPath) {
  const env = {
    DISCORD_BOT_TOKEN: '${DISCORD_BOT_TOKEN}',
    DISCORD_ALLOWED_GUILD_IDS: '${DISCORD_ALLOWED_GUILD_IDS}',
    DISCORD_DEFAULT_PROFILE: '${DISCORD_DEFAULT_PROFILE}',
  };
  const server = {
    command: 'npx',
    args: ['-y', '@shinzero/discord-mcp'],
    env,
  };
  const configs = {
    'claude-desktop': { mcpServers: { discord: server } },
    'claude-code': { mcpServers: { discord: server } },
    cursor: { mcpServers: { discord: server } },
    vscode: { servers: { discord: { type: 'stdio', command: server.command, args: server.args } } },
  };
  if (!configs[client]) throw new Error(`Unknown client: ${client}`);
  return JSON.stringify({ file: outPath, config: configs[client] }, null, 2);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    output.write(USAGE);
    return;
  }
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = interactive ? createInterface({ input, output }) : null;
  try {
    let token = options.token ?? process.env.DISCORD_BOT_TOKEN ?? '';
    if (!token && rl) token = await ask(rl, 'Discord bot token (hidden in generated files)');
    if (!token) throw new Error('A Discord bot token is required (--token or DISCORD_BOT_TOKEN)');

    let profile = options.profile ?? '';
    if (!profile && rl) profile = await ask(rl, 'Profile ceiling', 'read_only');
    profile ||= 'read_only';
    if (!PROFILES.includes(profile)) throw new Error(`Unknown profile: ${profile}`);

    let verified = null;
    if (!options.noNetwork) {
      try {
        verified = await verifyToken(token);
        output.write(`Verified bot identity: ${verified.user.username} (${verified.user.id})\n`);
      } catch (error) {
        if (options.token) throw error;
        output.write(`Warning: ${error.message}\n`);
      }
    }

    let guilds = validateIds(options.guilds, 'guilds');
    if (verified && options.guilds === undefined && rl && verified.guilds.length > 0) {
      output.write('Guilds this bot belongs to:\n');
      for (const [index, guild] of verified.guilds.entries())
        output.write(`  ${index + 1}. ${guild.name} (${guild.id})\n`);
      const choice = await ask(rl, 'Guild numbers to allow (comma separated, blank = none)');
      guilds = choice
        .split(',')
        .map((item) => Number(item.trim()) - 1)
        .filter((index) => Number.isInteger(index) && verified.guilds[index])
        .map((index) => verified.guilds[index].id);
    }
    const channels = validateIds(options.channels, 'channels');
    const envPath = options.out ?? '.env';
    const lines = [
      '# Generated by `discord-mcp init`. Keep this file secret; never commit it.',
      `DISCORD_BOT_TOKEN=${token}`,
      `DISCORD_DEFAULT_PROFILE=${profile}`,
      `DISCORD_ALLOWED_GUILD_IDS=${guilds.join(',')}`,
      `DISCORD_ALLOWED_CHANNEL_IDS=${channels.join(',')}`,
      'DISCORD_ENFORCE_GUILD_ALLOWLIST=true',
      'STORAGE_PATH=./.discord-mcp/state.sqlite',
      '',
    ];
    writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
    chmodSync(envPath, 0o600);
    output.write(`Wrote ${envPath} (mode 0600). Start with: npx -y @shinzero/discord-mcp\n`);
    const clients = options.client
      ? [options.client]
      : ['claude-desktop', 'claude-code', 'cursor', 'vscode'];
    for (const client of clients) {
      output.write(`\n--- ${client} ---\n${clientConfig(client, envPath)}\n`);
    }
  } finally {
    rl?.close();
  }
}

main().catch((error) => {
  output.write(`init failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
