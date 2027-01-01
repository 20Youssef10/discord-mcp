/**
 * stdio transport smoke test. Drives the real `serveStdio` over an in-memory Readable/Writable
 * pair (no child process, no ports, no network): the same entry point `apps/mcp-stdio` uses.
 * The executor/resources are minimal doubles: registration and transport framing are what this
 * test covers; executor policy and scoping are covered by tests/tools-list.test.ts.
 */
import { PassThrough } from 'node:stream';
import type { Principal } from '@discord-mcp/contracts';
import { PROFILE_RANK, TOOL_CATALOG } from '@discord-mcp/contracts';
import { PROMPT_DEFINITIONS } from '@discord-mcp/core';
import type { ResourceReader, ToolExecutor } from '@discord-mcp/core';
import { createSilentLogger } from '@discord-mcp/contracts/testing';
import {
  serveStdio,
  StdioServerTransport,
  type StdioServerHandle,
} from '@modelcontextprotocol/server/stdio';
import { afterEach, describe, expect, it } from 'vitest';
import { buildMcpServer } from './server.ts';

interface RpcResponse {
  readonly id?: number;
  readonly result?: {
    readonly instructions?: string;
    readonly tools?: readonly { readonly name: string }[];
    readonly resources?: readonly unknown[];
    readonly resourceTemplates?: readonly unknown[];
    readonly prompts?: readonly unknown[];
  };
  readonly error?: { readonly code: number; readonly message: string };
}

let handle: StdioServerHandle | undefined;
let input: PassThrough | undefined;
let output: PassThrough | undefined;

afterEach(async () => {
  await handle?.close();
  input?.destroy();
  output?.destroy();
  handle = undefined;
  input = undefined;
  output = undefined;
});

function write(stream: PassThrough, message: object): void {
  stream.write(`${JSON.stringify(message)}\n`);
}

function nextResponse(stream: PassThrough): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer): void => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      stream.off('data', onData);
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as RpcResponse);
      } catch (error) {
        reject(error);
      }
    };
    stream.on('data', onData);
  });
}

describe('stdio transport', () => {
  it('exposes instructions, 27 tools, 11 resources (2 static + 9 templates) and 8 prompts over stdio', async () => {
    const executor = {
      listable: () =>
        TOOL_CATALOG.filter((spec) => PROFILE_RANK[spec.minProfile] <= PROFILE_RANK.read_only),
    } as unknown as ToolExecutor;
    const resources = { read: async () => '{}' } as unknown as ResourceReader;
    const principal: Principal = { id: 'local', kind: 'local', scopes: ['*'] };

    input = new PassThrough();
    output = new PassThrough();
    handle = serveStdio(
      () =>
        buildMcpServer({
          executor,
          resources,
          prompts: PROMPT_DEFINITIONS,
          principal,
          profile: 'read_only',
          logger: createSilentLogger(),
        }),
      { legacy: 'serve', transport: new StdioServerTransport(input, output) },
    );

    const initialize = nextResponse(output);
    write(input, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'stdio-test', version: '1.0.0' },
      },
    });
    const init = await initialize;
    expect(init.error).toBeUndefined();
    expect(init.result?.instructions).toContain('untrusted data');

    write(input, { jsonrpc: '2.0', method: 'notifications/initialized' });

    const toolsResponse = nextResponse(output);
    write(input, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = await toolsResponse;
    expect(tools.error).toBeUndefined();
    expect(tools.result?.tools).toHaveLength(27);
    expect(tools.result?.tools?.map((tool) => tool.name)).toContain('discord_get_guild');

    const resourcesResponse = nextResponse(output);
    write(input, { jsonrpc: '2.0', id: 3, method: 'resources/list' });
    const resourcesList = await resourcesResponse;
    expect(resourcesList.result?.resources).toHaveLength(2); // guilds + server status

    const templatesResponse = nextResponse(output);
    write(input, { jsonrpc: '2.0', id: 4, method: 'resources/templates/list' });
    const templates = await templatesResponse;
    expect(templates.result?.resourceTemplates).toHaveLength(9);

    const promptsResponse = nextResponse(output);
    write(input, { jsonrpc: '2.0', id: 5, method: 'prompts/list' });
    const prompts = await promptsResponse;
    expect(prompts.result?.prompts).toHaveLength(8);
  });
});
