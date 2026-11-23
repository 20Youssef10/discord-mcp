// Development entry: runs the stdio server straight from TypeScript sources (Node type stripping).
// eslint-disable-next-line no-restricted-syntax -- dev entry: no build step on purpose
await import('../apps/mcp-stdio/src/index.ts');
