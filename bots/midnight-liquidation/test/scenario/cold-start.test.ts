import { until } from '@repo/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { positionKey, startBot, unhealthy } from './bot';

type Bot = Awaited<ReturnType<typeof startBot>>;

const bots: Bot[] = [];
afterEach(async () => {
  for (const bot of bots.splice(0)) await bot.shutdown();
});

/** A quoted profit of $0.002 in the $1 loan token: {@link PROFIT_WEI} at the native token's $2,000. */
const PROFIT_UNITS = 2n * 10n ** 15n;
const PROFIT_WEI = 10n ** 12n;

const position = unhealthy(0, 1);
const key = positionKey(position.market, position.borrower);
const planOf = (bot: Bot) =>
  Object.values(bot.state().plans).find((plan) => plan.intentId.startsWith(`${key}#`));

describe('the first preparation after a cold start', () => {
  it('sends nothing before its prices load, then sends at once with its fee capped by its profit', async () => {
    const bot = await startBot({
      unpriced: true,
      pricesRefreshMs: 100,
      quote: async (plan) => ({
        kind: 'swap',
        plan: {
          steps: [],
          expectedAmountOut: plan.impliedRepaidUnits + PROFIT_UNITS,
          amountOutMinimum: 1n,
        },
        firmCalls: 1,
      }),
    });
    bots.push(bot);
    await until(() => bot.state().lifecycle.kind === 'running', 'the kernel running');
    const signing = bot.chain.holdSigning();
    bot.alive.set(key, position);
    bot.chain.mine(false);
    await until(() => bot.events('gas.unpriced').length > 0, 'the unpriced preparation');
    const head = bot.state().head!.number;
    expect(bot.world.quotes).toBe(0);
    expect(planOf(bot)).toBeUndefined();
    expect(bot.runner.read(bot.nodes.backoff.state)?.keys[key]).toBeUndefined();

    bot.world.unpriced = false;
    await until(() => planOf(bot) !== undefined, 'the liquidation once its prices load');
    expect(bot.state().head!.number).toBe(head);
    expect(planOf(bot)!.maxSpendWei).toBe(PROFIT_WEI);
    signing.open();
    await until(() => bot.chain.signed.length > 0, 'the liquidation signed');
  });
});
