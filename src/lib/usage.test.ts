import { describe, expect, it } from 'vitest';
import { responseCost, tokenCost } from './usage';

describe('tokenCost', () => {
  it('prices input and output per million tokens', () => {
    expect(tokenCost('claude-opus-5-5', { input_tokens: 1_000_000, output_tokens: 100_000 })).toBeCloseTo(6);
    expect(tokenCost('claude-sonnet-5-5', { input_tokens: 10_000, output_tokens: 1_000 })).toBeCloseTo(0.03);
  });

  it('uses the long-prompt rate for Haiku beyond 100K tokens', () => {
    expect(tokenCost('claude-haiku-5-5', { input_tokens: 200_000, output_tokens: 0 })).toBeCloseTo(0.1);
  });
});

describe('responseCost', () => {
  it('prices each attempt of a fallback on its own model', () => {
    const cost = responseCost('claude-opus-5-5', {
      model: 'claude-opus-5',
      usage: {
        input_tokens: 2_000_000,
        output_tokens: 0,
        iterations: [
          { type: 'message', input_tokens: 1_000_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
          { type: 'fallback_message', model: 'claude-opus-5', input_tokens: 1_000_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: null },
        ],
      } as never,
    });
    expect(cost).toBeCloseTo(9);
  });
});
