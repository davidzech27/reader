/**
 * Reading history over MCP on stdio, for clients that launch a command (Claude Desktop, Claude Code):
 *   bun /path/to/reader/mcp.ts
 * Reads the same database as the app; the app does not need to be running.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './server/history/mcp.ts';

await createMcpServer().connect(new StdioServerTransport());
