/**
 * The authorization chain every tool call goes through, in this order:
 * authenticated caller -> MCP scopes -> guild/channel allowlist -> profile -> feature flag ->
 * per-principal policy -> confirmation (handled by the executor).
 * Nothing here widens what the credential allows: stored policy rows can only narrow.
 */
import type {
  Clock,
  ErrorCode,
  FeatureFlag,
  GuildConfig,
  GuildConfigStore,
  Logger,
  Principal,
  PrincipalPolicyStore,
  Profile,
  ToolSpec,
} from '@discord-mcp/contracts';
import { PROFILE_RANK } from '@discord-mcp/contracts';
import { hasScope } from './scopes.ts';

export type MassMentionMode = 'deny' | 'allow';

export interface PolicyConfig {
  readonly defaultProfile: Profile;
  /** False only when the operator explicitly disabled the allowlist. */
  readonly enforceGuildAllowlist: boolean;
  readonly allowedGuildIds: ReadonlySet<string>;
  /** When non-empty, channel-scoped tools only work for these channels. */
  readonly allowedChannelIds: ReadonlySet<string>;
  readonly featureFlags: Readonly<Record<FeatureFlag, boolean>>;
  readonly massMentionMode: MassMentionMode;
}

export interface PolicyDeps {
  readonly config: PolicyConfig;
  readonly guildConfig: GuildConfigStore;
  readonly principalPolicy: PrincipalPolicyStore;
  readonly logger: Logger;
  /** Injectable clock for policy expiry checks; defaults to the system clock. */
  readonly clock?: Clock;
}

export interface PolicyRequest {
  readonly principal: Principal;
  readonly tool: ToolSpec;
  /** Null for tools that are not about one guild (list_guilds). */
  readonly guildId: string | null;
  readonly channelId: string | null;
}

export type PolicyOutcome =
  | { readonly ok: true; readonly profile: Profile; readonly guildConfig: GuildConfig | null }
  | {
      readonly ok: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly details?: Record<string, unknown>;
    };

export class PolicyEngine {
  private readonly config: PolicyConfig;
  private readonly guildConfig: GuildConfigStore;
  private readonly principalPolicy: PrincipalPolicyStore;
  private readonly logger: Logger;
  private readonly clock: Clock;

  constructor(deps: PolicyDeps) {
    this.config = deps.config;
    this.guildConfig = deps.guildConfig;
    this.principalPolicy = deps.principalPolicy;
    this.logger = deps.logger;
    this.clock = deps.clock ?? { now: () => new Date(), nowIso: () => new Date().toISOString() };
  }

  get enforceGuildAllowlist(): boolean {
    return this.config.enforceGuildAllowlist;
  }

  get massMentionMode(): MassMentionMode {
    return this.config.massMentionMode;
  }

  /** Channel allowlist check for listing tools: both the environment and the guild row must allow it. */
  isChannelAllowed(channelId: string, guildConfig: GuildConfig | null): boolean {
    const rowChannels = guildConfig?.allowedChannelIds ?? [];
    if (this.config.allowedChannelIds.size > 0 && !this.config.allowedChannelIds.has(channelId)) {
      return false;
    }
    return rowChannels.length === 0 || rowChannels.includes(channelId);
  }

  /** Guilds a call may touch: the environment allowlist plus enabled rows from storage. */
  async resolveAllowedGuilds(): Promise<ReadonlySet<string>> {
    const set = new Set(this.config.allowedGuildIds);
    for (const row of await this.guildConfig.list()) {
      if (row.enabled) set.add(row.guildId);
      else set.delete(row.guildId);
    }
    return set;
  }

  /** Effective profile: the deployment default is a ceiling; a stored row can only narrow it. */
  private effectiveProfile(row: GuildConfig | null): Profile {
    if (!row) return this.config.defaultProfile;
    return PROFILE_RANK[row.profile] < PROFILE_RANK[this.config.defaultProfile]
      ? row.profile
      : this.config.defaultProfile;
  }

  /** Profile in force for one guild: the lower of the deployment default and a stored row. */
  async resolveProfile(guildId: string | null): Promise<Profile> {
    if (guildId === null) return this.config.defaultProfile;
    const row = await this.guildConfig.get(guildId);
    return this.effectiveProfile(row);
  }

  async evaluate(request: PolicyRequest): Promise<PolicyOutcome> {
    const { principal, tool } = request;
    const deny = (
      code: ErrorCode,
      message: string,
      details?: Record<string, unknown>,
    ): PolicyOutcome => ({
      ok: false,
      code,
      message,
      details,
    });

    // 1. MCP scopes granted to the caller. `*` is honoured for local and static credentials only.
    if (principal.scopes.length === 0) {
      return deny('SCOPE_MISSING', 'The caller holds no MCP scopes.', { required: tool.scopes });
    }
    if (!hasScope(principal.scopes, tool.scopes, { allowWildcard: principal.kind !== 'oidc' })) {
      return deny(
        'SCOPE_MISSING',
        `This call needs ${tool.scopes.length > 1 ? 'scopes' : 'scope'} ${tool.scopes.join(', ')}.`,
        { required: tool.scopes },
      );
    }

    // 2. Guild and channel allowlists (fail closed when empty). The guild row is loaded even
    // when the deployment allowlist is disabled, so its profile and enabled flag still apply.
    let row: GuildConfig | null = null;
    if (this.config.enforceGuildAllowlist && request.guildId !== null) {
      const allowed = await this.resolveAllowedGuilds();
      if (allowed.size === 0) {
        return deny(
          'GUILD_NOT_ALLOWED',
          'The guild allowlist is empty, so no guild-scoped call is allowed. Add guild IDs to DISCORD_ALLOWED_GUILD_IDS.',
        );
      }
      if (!allowed.has(request.guildId)) {
        return deny('GUILD_NOT_ALLOWED', 'This guild is not on the allowlist of this server.', {
          guild_id: request.guildId,
        });
      }
    }
    if (request.guildId !== null) {
      row = await this.guildConfig.get(request.guildId);
      if (row && !row.enabled) {
        return deny('GUILD_NOT_ALLOWED', 'This guild is disabled for this server.', {
          guild_id: request.guildId,
        });
      }
    }

    // 3. Profile ceiling.
    const profile = this.effectiveProfile(row);
    if (PROFILE_RANK[profile] < PROFILE_RANK[tool.minProfile]) {
      return deny(
        'TOOL_DISABLED',
        `${tool.name} needs the ${tool.minProfile} profile; this guild runs ${profile}.`,
        { required_profile: tool.minProfile, active_profile: profile },
      );
    }

    // 4. Operator switches. messageContent only changes what Discord returns, so it does not gate here.
    if (
      tool.featureFlag &&
      tool.featureFlag !== 'messageContent' &&
      !this.config.featureFlags[tool.featureFlag]
    ) {
      return deny(
        'FEATURE_DISABLED',
        `${tool.name} is switched off by the operator (needs ${tool.featureFlag}).`,
      );
    }

    // 5. Channel allowlist.
    if (this.config.enforceGuildAllowlist && request.channelId !== null) {
      const rowChannels = row?.allowedChannelIds ?? [];
      if (
        (this.config.allowedChannelIds.size > 0 &&
          !this.config.allowedChannelIds.has(request.channelId)) ||
        (rowChannels.length > 0 && !rowChannels.includes(request.channelId))
      ) {
        return deny('CHANNEL_NOT_ALLOWED', 'This channel is not on the allowlist of this server.', {
          channel_id: request.channelId,
        });
      }
    }

    // 6. Per-principal rows: narrowing only.
    const now = this.clock.now().getTime();
    for (const policy of await this.principalPolicy.listForPrincipal(principal.id)) {
      if (policy.expiresAt && Date.parse(policy.expiresAt) <= now) continue;
      if (policy.guildId !== '*' && policy.guildId !== request.guildId) continue;
      if (policy.deniedTools.includes(tool.name)) {
        return deny('TOOL_DISABLED', `${tool.name} is denied to this caller by policy.`);
      }
      // Stored per-principal rows are narrowing-only: a wildcard here must never widen a
      // caller's granted scopes, so wildcards are disabled for this check.
      if (
        policy.scopes.length > 0 &&
        !hasScope(policy.scopes, tool.scopes, { allowWildcard: false })
      ) {
        return deny(
          'SCOPE_MISSING',
          `This caller is limited by policy and may not use ${tool.name}.`,
        );
      }
    }

    this.logger.debug('policy allowed', { tool: tool.name, profile, guild_id: request.guildId });
    return { ok: true, profile, guildConfig: row };
  }
}
