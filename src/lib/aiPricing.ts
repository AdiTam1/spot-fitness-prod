/**
 * Estimated cost of Gemini calls from the token/search counters we record.
 *
 * ESTIMATES ONLY. Prices are a snapshot of public list prices (USD per 1M tokens) and several models
 * in geminiClient.ts have no verified price here. Edit RULES, or override per model without a deploy
 * of code through the optional env var AI_PRICING_JSON, for example:
 *   {"gemini-3.8-flash":{"in":0.5,"out":3},"_searchPerQueryUsd":0.014,"_searchPerPromptUsd":0.035,"_embedInPerM":0.15}
 * Free-tier allowances (for example 1,500 grounded prompts/day) are NOT modelled: the dashboard shows
 * the cost "before free allowances".
 */

export interface AiCostInput {
  model: string;
  kind: string;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  toolTokens: number;
  searchQueries: number;
  groundedCalls: number;
}

export interface AiCostBreakdown {
  totalUsd: number;
  tokensUsd: number;
  searchUsd: number;
  /** True when the model has no verified price (default/assumed rule used). */
  assumedPrice: boolean;
}

interface PriceRule {
  match: RegExp;
  inPerM: number;
  outPerM: number;
  /** 'perQuery': billed per web search query (Gemini 3.x); 'perPrompt': per grounded prompt (2.5). */
  search: 'perQuery' | 'perPrompt' | 'none';
  verified: boolean;
}

const RULES: PriceRule[] = [
  { match: /embedding/i, inPerM: 0.15, outPerM: 0, search: 'none', verified: false },
  { match: /^gemini-2\.5-flash-lite/i, inPerM: 0.1, outPerM: 0.4, search: 'perPrompt', verified: true },
  { match: /^gemini-2\.5-flash/i, inPerM: 0.3, outPerM: 2.5, search: 'perPrompt', verified: true },
  { match: /^gemini-3[\d.]*-flash-lite/i, inPerM: 0.1, outPerM: 0.4, search: 'perQuery', verified: false },
  { match: /^gemini-3[\d.]*-flash/i, inPerM: 0.5, outPerM: 3, search: 'perQuery', verified: false },
];
const DEFAULT_RULE: PriceRule = { match: /./, inPerM: 0.5, outPerM: 3, search: 'perQuery', verified: false };

const SEARCH_PER_QUERY_USD = 0.014;
const SEARCH_PER_PROMPT_USD = 0.035;
const EMBED_IN_PER_M = 0.15;

interface Overrides {
  models: Record<string, { in: number; out: number }>;
  searchPerQueryUsd?: number;
  searchPerPromptUsd?: number;
  embedInPerM?: number;
}

function readOverrides(): Overrides {
  const out: Overrides = { models: {} };
  const raw = String(process.env.AI_PRICING_JSON || '').trim();
  if (!raw) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const [k, v] of Object.entries(parsed)) {
      if (k === '_searchPerQueryUsd' && Number.isFinite(Number(v))) out.searchPerQueryUsd = Number(v);
      else if (k === '_searchPerPromptUsd' && Number.isFinite(Number(v))) out.searchPerPromptUsd = Number(v);
      else if (k === '_embedInPerM' && Number.isFinite(Number(v))) out.embedInPerM = Number(v);
      else if (v && typeof v === 'object') {
        const m = v as { in?: unknown; out?: unknown };
        if (Number.isFinite(Number(m.in)) && Number.isFinite(Number(m.out))) {
          out.models[k] = { in: Number(m.in), out: Number(m.out) };
        }
      }
    }
  } catch {
    // a broken override must never break the dashboard: use the built-in prices
  }
  return out;
}

export function estimateAiCostUsd(c: AiCostInput): AiCostBreakdown {
  const ov = readOverrides();
  const rule = RULES.find((r) => r.match.test(c.model)) ?? DEFAULT_RULE;
  const override = ov.models[c.model];
  const isEmbed = c.kind === 'embed' || /embedding/i.test(c.model);

  const inPerM = override ? override.in : isEmbed ? ov.embedInPerM ?? EMBED_IN_PER_M : rule.inPerM;
  const outPerM = override ? override.out : rule.outPerM;

  // Thinking tokens are billed as output; tool (search result) tokens as input.
  const tokensUsd =
    ((c.inputTokens + c.toolTokens) / 1e6) * inPerM + ((c.outputTokens + c.thinkingTokens) / 1e6) * outPerM;

  let searchUsd = 0;
  if (rule.search === 'perQuery') searchUsd = c.searchQueries * (ov.searchPerQueryUsd ?? SEARCH_PER_QUERY_USD);
  else if (rule.search === 'perPrompt') searchUsd = c.groundedCalls * (ov.searchPerPromptUsd ?? SEARCH_PER_PROMPT_USD);

  return {
    totalUsd: tokensUsd + searchUsd,
    tokensUsd,
    searchUsd,
    assumedPrice: !override && !rule.verified,
  };
}

/** Rough token count for text we sent where the API reports no usage (embeddings). Hebrew ~ 1 token / 2.5 chars. */
export function estimateTokensFromChars(chars: number): number {
  return Math.max(1, Math.ceil(chars / 2.5));
}
