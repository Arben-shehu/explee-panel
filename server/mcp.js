/**
 * MCP over Streamable HTTP, stateless: every POST /mcp is one JSON-RPC message
 * (or a batch) answered with plain JSON. Enough for Claude Code:
 *   claude mcp add --transport http explee https://<host>/mcp --header "Authorization: Bearer <PANEL_MCP_TOKEN>"
 */
import { callTool, toolList } from './tools.js';

const SERVER_INFO = { name: 'lead-marketing', version: '0.1.0' };
const PROTOCOL = '2025-06-18';

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const err = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

async function handleOne(ctx, msg) {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return err(msg?.id, -32600, 'Invalid Request');
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case 'initialize':
      return ok(msg.id, { protocolVersion: msg.params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER_INFO,
        instructions: 'Lead Marketing: paneli i llogarive Explee. Fillo me list_accounts dhe list_campaigns. explee_request jep akses te plote ne API.' });
    case 'ping':
      return ok(msg.id, {});
    case 'tools/list':
      return ok(msg.id, { tools: toolList() });
    case 'tools/call':
      try {
        const out = await callTool(ctx, msg.params?.name, msg.params?.arguments ?? {});
        return ok(msg.id, { content: [{ type: 'text', text: JSON.stringify(out ?? null, null, 1) }] });
      } catch (error) {
        return ok(msg.id, { content: [{ type: 'text', text: error.message }], isError: true });
      }
    default:
      return isNotification ? null : err(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

/** Returns the JSON-RPC reply body, or null when only notifications came (HTTP 202). */
export async function handleMcp(ctx, body) {
  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((m) => handleOne(ctx, m)))).filter(Boolean);
    return replies.length > 0 ? replies : null;
  }
  return handleOne(ctx, body);
}
