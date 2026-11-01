import type Anthropic from '@anthropic-ai/sdk';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';

/** Dollars per million tokens (Anthropic API list prices). */
interface Price {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

const PRICES: Record<string, Price> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheWrite: 5, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheWrite: 0.125, cacheRead: 0.01 },
  'claude-opus-5': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheWrite: 2.5, cacheRead: 0.2 },
};

/** Claude Haiku 5.5 costs more beyond 100K input tokens. */
const HAIKU_LONG: Price = { input: 0.5, output: 2.5, cacheWrite: 0.625, cacheRead: 0.05 };

export interface TokenCounts {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

function priceFor(model: string, promptTokens: number): Price {
  const id = Object.keys(PRICES).find((k) => model === k || model.startsWith(`${k}-`)) ?? model;
  if (id === 'claude-haiku-5-5' && promptTokens > 100_000) return HAIKU_LONG;
  // Unknown model: count it at the most expensive listed rate rather than for free.
  return PRICES[id] ?? PRICES['claude-opus-5'];
}

/** Cost in dollars of one model call. */
export function tokenCost(model: string, u: TokenCounts): number {
  const write = u.cache_creation_input_tokens ?? 0;
  const read = u.cache_read_input_tokens ?? 0;
  const p = priceFor(model, u.input_tokens + write + read);
  return (u.input_tokens * p.input + u.output_tokens * p.output + write * p.cacheWrite + read * p.cacheRead) / 1e6;
}

/**
 * Cost in dollars of a whole response. With a server-side fallback, each attempt
 * is listed in usage.iterations: declined attempts ran on the requested model, the
 * one that answered names its model.
 */
export function responseCost(requestedModel: string, response: Pick<Anthropic.Beta.BetaMessage, 'model' | 'usage'>): number {
  const iterations = response.usage.iterations ?? [];
  const priced = iterations.flatMap((it) => {
    if (it.type === 'fallback_message') return [tokenCost(it.model, it)];
    if (it.type === 'message') return [tokenCost(requestedModel, it)];
    return [];
  });
  if (priced.length) return priced.reduce((a, b) => a + b, 0);
  return tokenCost(response.model || requestedModel, response.usage);
}

export interface MonthUsage {
  /** Dollars. */
  cost: number;
  requests: number;
  inputTokens: number;
  outputTokens: number;
}

export type UsageByMonth = Record<string, MonthUsage>;

const KEY = 'aiUsage';

/** 'YYYY-MM' in local time. */
export function monthKey(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export async function recordUsage(cost: number, usage: TokenCounts) {
  await db.transaction('rw', db.settings, async () => {
    const all = ((await db.settings.get(KEY))?.value as UsageByMonth | undefined) ?? {};
    const key = monthKey();
    const m = all[key] ?? { cost: 0, requests: 0, inputTokens: 0, outputTokens: 0 };
    all[key] = {
      cost: m.cost + cost,
      requests: m.requests + 1,
      inputTokens: m.inputTokens + usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
      outputTokens: m.outputTokens + usage.output_tokens,
    };
    await db.settings.put({ key: KEY, value: all });
  });
}

/** Live usage per month, newest first. */
export function useUsage(): [string, MonthUsage][] {
  const all = useLiveQuery(async () => ((await db.settings.get(KEY))?.value as UsageByMonth | undefined) ?? {}, []);
  return Object.entries(all ?? {}).sort(([a], [b]) => b.localeCompare(a));
}

export function formatDollars(cost: number): string {
  const digits = cost > 0 && cost < 0.1 ? 3 : 2;
  return new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'USD', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(cost);
}

export function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number);
  const label = new Date(y, m - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
  return label.charAt(0).toUpperCase() + label.slice(1);
}
