import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import FISH_BANK, {
  BankEngine,
  CurrencyRegistry,
  registerCurrencyAdapter,
  unregisterCurrencyAdapter,
} from '../src/index.js';
import { BANK_DEFAULTS, normalizeConfig } from '../src/config.js';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'fish-bank-test-'));
}

function makeMemoryAdapter({ id, name, unit, precision = 0, unitPerCny = 1, balance = 0, dailyOutLimitCny = 0, dailyInLimitCny = 0, failOnCredit = false }) {
  let bal = balance;
  return {
    id,
    name,
    unit,
    precision,
    builtin: true,
    isBase: id === 'life',
    driver: 'memory',
    enabled: true,
    unitPerCny,
    dailyOutLimitCny,
    dailyInLimitCny,
    async getBalance() {
      return { available: true, balance: bal };
    },
    async adjust(delta) {
      if (delta > 0 && failOnCredit) throw new Error('模拟目标入账故障');
      const next = Math.round((bal + delta) * 100) / 100;
      if (next < 0) throw new Error(`${name}余额不足`);
      bal = next;
      return { ok: true, settled: true, balanceAfter: bal };
    },
  };
}

test('exchange: farm <-> life with 100:1 rate, 2% fee, and no daily limit', async () => {
  const dir = makeTempDir();
  try {
    const cfg = normalizeConfig({ ...BANK_DEFAULTS, enabled: true });
    const life = makeMemoryAdapter({ id: 'life', name: '模拟鱼生', unit: '元', precision: 2, unitPerCny: 1, balance: 100 });
    const farm = makeMemoryAdapter({ id: 'farm', name: '自定义农场', unit: '金币', precision: 0, unitPerCny: 100, balance: 150000 });
    const registry = new CurrencyRegistry({ dataDir: dir, api: {}, getConfig: () => cfg, customAdapters: [life, farm] });
    let clock = Date.parse('2026-12-09T04:00:00Z');
    const engine = new BankEngine({ dataDir: dir, registry, getConfig: () => cfg, now: () => clock });

    // 10,000 coins -> 100 gross CNY - 2% fee = 98 CNY
    const res1 = await engine.executeExchange({ from: 'farm', to: 'life', amount: 10000 });
    assert.equal(res1.quote.toAmount, 98);
    assert.equal(res1.quote.feeCny, 2);
    assert.equal((await farm.getBalance()).balance, 140000);
    assert.equal((await life.getBalance()).balance, 198);

    // Large same-day exchange (100,000 coins = 1000 CNY gross -> 980 CNY net) succeeds with no daily cap
    const resLarge = await engine.executeExchange({ from: 'farm', to: 'life', amount: 100000 });
    assert.equal(resLarge.quote.toAmount, 980);
    assert.equal((await farm.getBalance()).balance, 40000);
    assert.equal((await life.getBalance()).balance, 1178);

    // Reverse: life -> farm (50 CNY -> 4900 coins after 2% fee)
    const res2 = await engine.executeExchange({ from: 'life', to: 'farm', amount: 50 });
    assert.equal(res2.quote.toAmount, 4900);
    assert.equal((await life.getBalance()).balance, 1128);
    assert.equal((await farm.getBalance()).balance, 44900);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exchange rollback: refunds source automatically if destination fails', async () => {
  const dir = makeTempDir();
  try {
    const cfg = normalizeConfig({ ...BANK_DEFAULTS, enabled: true });
    const life = makeMemoryAdapter({ id: 'life', name: '模拟鱼生', unit: '元', precision: 2, unitPerCny: 1, balance: 0, failOnCredit: true });
    const farm = makeMemoryAdapter({ id: 'farm', name: '自定义农场', unit: '金币', precision: 0, unitPerCny: 100, balance: 20000, dailyOutLimitCny: 300, dailyInLimitCny: 500 });
    const registry = new CurrencyRegistry({ dataDir: dir, api: {}, getConfig: () => cfg, customAdapters: [life, farm] });
    const engine = new BankEngine({ dataDir: dir, registry, getConfig: () => cfg });

    await assert.rejects(
      () => engine.executeExchange({ from: 'farm', to: 'life', amount: 5000 }),
      /已原路退回/,
    );
    // Farm balance must be untouched!
    assert.equal((await farm.getBalance()).balance, 20000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('savings: demand daily compounding, cap, CD maturity, and early withdrawal penalty', async () => {
  const dir = makeTempDir();
  try {
    const cfg = normalizeConfig({ ...BANK_DEFAULTS, enabled: true });
    const life = makeMemoryAdapter({ id: 'life', name: '模拟鱼生', unit: '元', precision: 2, unitPerCny: 1, balance: 5000 });
    const registry = new CurrencyRegistry({ dataDir: dir, api: {}, getConfig: () => cfg, customAdapters: [life] });
    const DAY = 24 * 60 * 60 * 1000;
    let clock = Date.parse('2026-12-01T04:00:00Z');
    const engine = new BankEngine({ dataDir: dir, registry, getConfig: () => cfg, now: () => clock });

    // Deposit 1000 into demand
    await engine.deposit({ amount: 1000, term: 'demand', source: 'life' });
    assert.equal(engine.state.demandBalance, 1000);
    assert.equal((await life.getBalance()).balance, 4000);

    // Open a 7d CD of 1000 from life
    const cdRes = await engine.deposit({ amount: 1000, term: '7d', source: 'life' });
    assert.equal(cdRes.cd.expectedInterest, 5.6); // 1000 * 0.08% * 7 = 5.60

    // Open a 30d CD of 500 from demand
    const cd30Res = await engine.deposit({ amount: 500, term: '30d', source: 'demand' });
    assert.equal(engine.state.demandBalance, 500);
    assert.equal(cd30Res.cd.expectedInterest, 22.5); // 500 * 0.15% * 30 = 22.50

    // Advance 3 days -> demand earns 3 days of 0.03%/day on 500 (~0.45)
    clock += 3 * DAY;
    const acc1 = engine.accrue(clock);
    assert.equal(acc1.missedDays, 3);
    assert.equal(acc1.demandInterestTotal, 0.45);
    assert.equal(engine.state.demandBalance, 500.45);

    // Break 30d CD early after 3 days: half demand rate (0.015%/day * 3 * 500 = 0.23), penalty 1% = 5.00
    const brk = await engine.withdrawCd({ cdId: cd30Res.cd.id, toLife: false });
    assert.equal(brk.earlyInterest, 0.23);
    assert.equal(brk.penalty, 5);
    assert.equal(brk.payout, 495.23);

    // Advance 4 more days (total 7 days) -> 7d CD matures (+1005.60 into demand)
    clock += 4 * DAY;
    const acc2 = engine.accrue(clock);
    assert.equal(acc2.maturedEvents.length, 1);
    assert.equal(acc2.maturedEvents[0].payout, 1005.6);
    assert.ok(engine.state.demandBalance > 2000);

    // Withdraw 200 back to life
    await engine.withdrawDemand({ amount: 200 });
    assert.equal((await life.getBalance()).balance, 3200);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extensible adapters: json-file declarative adapter + runtime registerCurrencyAdapter + cross-currency A -> B', async () => {
  const dir = makeTempDir();
  try {
    const cfg = normalizeConfig({ ...BANK_DEFAULTS, enabled: true });
    // Create a mock third-party plugin state file
    mkdirSync(join(dir, 'pixel-shop'), { recursive: true });
    writeFileSync(join(dir, 'pixel-shop', 'state.json'), JSON.stringify({ economy: { shells: 500 } }));

    const farm = makeMemoryAdapter({ id: 'farm', name: '自定义农场', unit: '金币', precision: 0, unitPerCny: 100, balance: 10000, dailyOutLimitCny: 300, dailyInLimitCny: 500 });
    const registry = new CurrencyRegistry({ dataDir: dir, api: {}, getConfig: () => cfg, customAdapters: [farm] });

    // Register declarative json-file currency
    registry.upsertCustomCurrency({
      id: 'pixel-shop',
      name: '像素贝壳店',
      unit: '贝壳',
      precision: 0,
      unitPerCny: 10,
      dailyOutLimitCny: 200,
      dailyInLimitCny: 200,
      driver: 'json-file',
      file: 'pixel-shop/state.json',
      balancePath: 'economy.shells',
      enabled: true,
    });

    const engine = new BankEngine({ dataDir: dir, registry, getConfig: () => cfg });

    // Cross-exchange: farm (100/CNY) -> pixel-shop (10/CNY)
    // 1000 coins = 10 CNY gross -> 9.8 CNY net -> 98 shells
    const ex = await engine.executeExchange({ from: 'farm', to: 'pixel-shop', amount: 1000 });
    assert.equal(ex.quote.toAmount, 98);
    const saved = JSON.parse(readFileSync(join(dir, 'pixel-shop', 'state.json'), 'utf8'));
    assert.equal(saved.economy.shells, 598);

    // Runtime programmatic adapter registration
    let gemBal = 40;
    registerCurrencyAdapter({
      id: 'sky-gems',
      name: '星光宝石',
      unit: '颗',
      unitPerCny: 2,
      async getBalance() { return { available: true, balance: gemBal }; },
      async adjust(delta) { gemBal += delta; return { ok: true, settled: true, balanceAfter: gemBal }; },
    });
    assert.ok(registry.get('sky-gems'));
    const ex2 = await engine.executeExchange({ from: 'sky-gems', to: 'pixel-shop', amount: 10 });
    // 10 gems = 5 CNY gross -> 4.9 CNY net -> 49 shells
    assert.equal(ex2.quote.toAmount, 49);
    assert.equal(gemBal, 30);
    unregisterCurrencyAdapter('sky-gems');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Cortico WorldDefinition v6 shape check', () => {
  assert.equal(FISH_BANK.id, 'fish-bank');
  assert.equal(typeof FISH_BANK.label, 'string');
  assert.equal(typeof FISH_BANK.defaults, 'function');
  assert.equal(typeof FISH_BANK.create, 'function');
  assert.equal(FISH_BANK.describe.tools.length, 5);
  assert.equal(FISH_BANK.describe.events.length, 1);
});
