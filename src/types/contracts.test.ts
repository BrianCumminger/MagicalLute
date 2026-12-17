import { describe, expect, it } from 'vitest';
import { CHANNELS } from './index.ts';

describe('shared contracts', () => {
  it('defines the three FF1 music channels in hardware order', () => {
    expect(CHANNELS).toEqual(['sq1', 'sq2', 'tri']);
  });
});
