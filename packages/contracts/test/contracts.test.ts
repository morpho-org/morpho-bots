import { describe, expect, it } from 'vitest';

import { CrossedBooksResolver, Executor } from '../dist/index.js';

/** The Midnight singleton `midnight-crossed-books` bakes into its resolver by default. */
const MIDNIGHT = '0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A';

// Any init-code change can move the CREATE2 singleton. Before merging a pin change, deploy
// the new address on every consuming chain with `deploy:executor` or
// `deploy:crossed-books-resolver`; bots refuse to start against empty code.
describe('deterministic singleton addresses', () => {
  it('derives the deployed Executor', () => {
    expect(Executor.with().address).toBe('0x844124693a429CB9eD04472a23d6aEBFd1395dFe');
  });

  it('derives the deployed CrossedBooksResolver', () => {
    expect(CrossedBooksResolver.with(MIDNIGHT).address).toBe(
      '0xc7FB5fB4967944336F866849043fc4d3cD163b81',
    );
  });
});
