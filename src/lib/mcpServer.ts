/**
 * MCP proof of concept: server construction (transport-independent, so it is testable
 * without HTTP). The one tool is write-only and returns only fixed text + numbers it
 * computed itself: no user-controlled strings reach the agent (no prompt-injection channel).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  logWaterForTrainee,
  MCP_IDEMPOTENCY_KEY_RE,
  WATER_MAX_ML_PER_CALL,
  WATER_MIN_ML,
  type LogWaterResult,
} from '@/lib/mcpWater';

export interface McpServerDeps {
  /** Revocation pin, see logWaterForTrainee. */
  requiredSessionVersion?: number;
  /** Personal agent token behind this server instance (absent for the stage 0 static token). */
  agentToken?: { id: string; hash: string };
  /** Granted scopes; tools outside them are not registered. Defaults to all (stage 0 static token). */
  scopes?: readonly string[];
  logWater?: typeof logWaterForTrainee;
  /** Called once per tool call (success, rejection or internal failure) for the audit trail. */
  onToolResult?: (event: { tool: 'log_water'; status: 'success' | 'denied' | 'failed'; result?: LogWaterResult }) => void;
  /** Server-side logging of internal failures; the agent only ever sees a generic message. */
  onInternalError?: (error: unknown) => void;
}

export function createMcpServer(traineeId: string, deps: McpServerDeps = {}): McpServer {
  const logWater = deps.logWater ?? logWaterForTrainee;
  const server = new McpServer({ name: 'spot-fitness', version: '0.1.0' });

  // Scope gate: a tool the token may not use is not listed at all (and cannot be called).
  const scopes = deps.scopes;
  if (scopes && !scopes.includes('water:write')) return server;

  server.registerTool(
    'log_water',
    {
      title: 'Log water intake',
      description:
        "Add water to the user's intake for today (Israel time). The amount is ADDED to today's total, not set. Generate a NEW unique idempotency_key for each drink and reuse the same key only when retrying that same call.",
      inputSchema: {
        amount_ml: z
          .number()
          .int()
          .min(WATER_MIN_ML)
          .max(WATER_MAX_ML_PER_CALL)
          .describe('Amount of water in milliliters'),
        idempotency_key: z
          .string()
          .regex(MCP_IDEMPOTENCY_KEY_RE)
          .describe('Required unique id for this drink (8-64 chars: A-Z a-z 0-9 _ -)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ amount_ml, idempotency_key }) => {
      let result: LogWaterResult;
      try {
        result = await logWater(traineeId, amount_ml, idempotency_key, {
          requiredSessionVersion: deps.requiredSessionVersion,
          agentToken: deps.agentToken,
        });
      } catch (error) {
        // Never forward DB/driver error text to the agent: it can contain internals.
        deps.onInternalError?.(error);
        deps.onToolResult?.({ tool: 'log_water', status: 'failed' });
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'TEMPORARILY_UNAVAILABLE: please retry in a moment' }],
        };
      }
      if (!result.ok) {
        deps.onToolResult?.({ tool: 'log_water', status: 'denied', result });
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `${result.code}: ${result.message}` }],
        };
      }
      deps.onToolResult?.({ tool: 'log_water', status: 'success', result });
      const text = result.replayed
        ? `Already recorded. Today's total: ${result.totalMl} ml (goal ${result.goalCups} cups).`
        : `Added ${result.addedMl} ml. Today's total: ${result.totalMl} ml (goal ${result.goalCups} cups).`;
      return {
        content: [{ type: 'text' as const, text }],
        structuredContent: { ...result },
      };
    }
  );
  return server;
}
