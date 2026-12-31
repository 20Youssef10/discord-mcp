/** Scope helpers shared by the policy engine and the transports. */
export const WILDCARD_SCOPE = '*';

export interface ScopeOptions {
  /** Honour the `*` wildcard. Off for externally authenticated (OIDC) callers. */
  readonly allowWildcard?: boolean;
}

export function hasScope(
  granted: readonly string[],
  required: string | readonly string[],
  options: ScopeOptions = {},
): boolean {
  const list = typeof required === 'string' ? [required] : required;
  const allowWildcard = options.allowWildcard !== false;
  return list.every(
    (scope) => granted.includes(scope) || (allowWildcard && granted.includes(WILDCARD_SCOPE)),
  );
}

/** Every required scope the caller lacks; empty when the caller holds all of them. */
export function missingScopes(
  granted: readonly string[],
  required: readonly string[],
  options: ScopeOptions = {},
): string[] {
  return required.filter((scope) => !hasScope(granted, scope, options));
}
