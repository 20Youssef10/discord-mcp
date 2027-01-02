#!/usr/bin/env node
/**
 * Opt-in live read-only smoke test against the real Discord API.
 *
 * Sends a handful of safe GET requests with a bot token to verify bot identity, guild
 * allowlist reachability, response latency and rate-limit headers. Nothing is written to
 * Discord; no guild state is changed and no message content is read or printed.
 *
 * Usage: DISCORD_BOT_TOKEN=... node scripts/smoke-live.mjs [--guild <id> ...] [--timeout <ms>]
 *
 * The token is read from DISCORD_BOT_TOKEN (or --token) and is never printed. Exit code 0
 * means every check passed; 1 means at least one check failed.
 */
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    'Usage: DISCORD_BOT_TOKEN=... node scripts/smoke-live.mjs [--guild <id> ...] [--timeout <ms>]',
  );
  process.exit(0);
}

const tokenIndex = args.indexOf('--token');
const token = tokenIndex !== -1 ? args[tokenIndex + 1] : process.env.DISCORD_BOT_TOKEN;
if (!token) {
  console.error('error: set DISCORD_BOT_TOKEN (or pass --token) — this script calls the live API');
  process.exit(2);
}
const guildArgs = args.includes('--guild')
  ? args.slice(args.indexOf('--guild') + 1).filter((value) => !value.startsWith('--'))
  : [];
const timeoutArg = args.includes('--timeout')
  ? Number(args[args.indexOf('--timeout') + 1])
  : 10_000;
const timeoutMs = Number.isFinite(timeoutArg) && timeoutArg > 0 ? timeoutArg : 10_000;
const API = 'https://discord.com/api/v10';

const results = [];
const check = async (name, request) => {
  const started = Date.now();
  try {
    const outcome = await request();
    const latency = Date.now() - started;
    results.push({ name, ok: true, latency_ms: latency, detail: outcome });
    return outcome;
  } catch (error) {
    results.push({
      name,
      ok: false,
      latency_ms: Date.now() - started,
      detail: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
};

const api = async (path) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bot ${token}` },
      signal: controller.signal,
    });
    const remaining = response.headers.get('x-ratelimit-remaining');
    const bucket = response.headers.get('x-ratelimit-bucket');
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText || ''}`.trim());
    }
    const body = await response.json();
    return { body, rateLimit: { remaining, bucket } };
  } finally {
    clearTimeout(timer);
  }
};

const identity = await check('bot identity (GET /users/@me)', async () => {
  const { body } = await api('/users/@me');
  return {
    id: body.id,
    username: body.username,
    bot: body.bot === true,
    verified: body.verified ?? null,
  };
});
if (!identity || !identity.ok) {
  console.error('smoke failed: could not verify the bot token; nothing else was attempted');
  for (const result of results) console.error(`  ${result.name}: ${result.detail}`);
  process.exit(1);
}

const guilds = await check('guild membership (GET /users/@me/guilds)', async () => {
  const { body } = await api('/users/@me/guilds?with_counts=true');
  return { count: body.length, guilds: body.slice(0, 25).map((g) => `${g.id} ${g.name}`) };
});

// Allowlist reachability: every configured guild must be reachable with the bot token.
const allowlist = (process.env.DISCORD_ALLOWED_GUILD_IDS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean);
const targets = guildArgs.length > 0 ? guildArgs : allowlist;
if (guilds?.ok && targets.length > 0) {
  const memberIds = new Set(guilds.detail.guilds.map((line) => line.split(' ')[0]));
  for (const id of targets) {
    if (!memberIds.has(id)) {
      results.push({
        name: `allowlist guild ${id} reachable`,
        ok: false,
        latency_ms: 0,
        detail: 'bot is not a member of this guild',
      });
      continue;
    }
    await check(`allowlist guild ${id} reachable (GET /guilds/${id})`, async () => {
      const { body, rateLimit } = await api(`/guilds/${id}`);
      return {
        name: body.name,
        approximate_member_count: body.approximate_member_count ?? null,
        rate_limit_remaining: rateLimit.remaining,
        rate_limit_bucket: rateLimit.bucket,
      };
    });
  }
} else if (targets.length > 0) {
  results.push({
    name: 'allowlist reachability',
    ok: false,
    latency_ms: 0,
    detail: 'skipped because the guild membership check failed',
  });
}

const failed = results.filter((result) => !result.ok);
for (const result of results) {
  const mark = result.ok ? 'PASS' : 'FAIL';
  const detail =
    typeof result.detail === 'object' && result.detail !== null
      ? JSON.stringify(result.detail)
      : String(result.detail ?? '');
  console.log(`${mark}  ${result.name}  (${result.latency_ms}ms)  ${detail.slice(0, 200)}`);
}
console.log(
  `\n${results.length - failed.length}/${results.length} checks passed (read-only calls)`,
);
process.exit(failed.length === 0 ? 0 : 1);
