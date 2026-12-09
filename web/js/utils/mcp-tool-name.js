//     ▄▄ ▄▄ ▄▄  ▄▄▄▄  ▄▄▄▄ ▄▄    ▄▄▄▄▄ ▄▄▄▄
//     ██ ██ ██ ██ ▄▄ ██ ▄▄ ██    ██▄▄  ██▄█▄   Copyright (c) 2026 Julian Storer
//   ▄▄█▀ ▀███▀ ▀███▀ ▀███▀ ██▄▄▄ ██▄▄▄ ██ ██   AGPL-3.0-or-later - see LICENSE

/**
 * The parts of an MCP tool's LLM-facing name. A leaf with no imports, so a page
 * that loads no tool registry (the machine server's sessions page reaches the
 * guidance catalogue) can still tell an MCP tool from a built-in.
 * @module utils/mcp-tool-name
 */

/**
 * Split `mcp__<server>__<tool>` into its parts, mirroring how the MCP bridge
 * composes the name. Returns null for anything else, which is every built-in
 * tool.
 * @param {string} name - LLM-facing tool name.
 * @returns {{server: string, tool: string}|null} Parts, or null when not an MCP tool.
 */
export function parseMcpToolName(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const sep = rest.indexOf('__');
  if (sep <= 0 || sep + 2 >= rest.length) return null;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
}
