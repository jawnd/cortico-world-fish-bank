/**
 * 鱼鱼银行核心账务与计息引擎 (BankEngine)
 *
 * 负责：
 *   1. 活期储蓄与每日复利计息（含子分位累积，离线多日按日精准补算）；
 *   2. 7天 / 30天定期存单开立、到期自动结清转活期、提前支取违约金核算；
 *   3. 任意已启用货币之间的两两换汇（经由 CNY 锚定清算、手续费、日限额、失败自动回滚）；
 *   4. 状态原子落盘 (`data/fish-bank/state.json`) 与只追加流水账 (`data/fish-bank/ledger.jsonl`)。
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { round2, roundPrecision, writeJsonAtomicSync } from './adapters.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export function dateKeyInTz(ms, timeZone = 'Asia/Shanghai') {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return fmt.format(new Date(ms)); // YYYY-MM-DD
}

export function diffDaysBetweenKeys(fromKey, toKey) {
  if (!fromKey || !toKey || fromKey >= toKey) return 0;
  const a = Date.parse(`${fromKey}T00:00:00Z`);
  const b = Date.parse(`${toKey}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 0;
  return Math.round((b - a) / DAY_MS);
}

function addDaysToKey(key, days) {
  const t = Date.parse(`${key}T00:00:00Z`);
  return new Date(t + days * DAY_MS).toISOString().slice(0, 10);
}

function makeTxId(prefix = 'tx') {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

export function createInitialBankState(todayKey) {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    demandBalance: 0,
    /** 不足 0.01 元的活期利息零头累积，避免小额存款白白吃亏 */
    demandAccruedFrac: 0,
    totalInterestEarned: 0,
    totalFeePaidCny: 0,
    lastAccrualDate: todayKey,
    cds: [],
    /** 按自然日记录各币种转入/转出额度使用量：{ "2026-12-09": { farm: { outCny, inCny } } } */
    dailyUsage: {},
  };
}

export class BankEngine {
  constructor({ dataDir, registry, getConfig, timeZone = 'Asia/Shanghai', now = () => Date.now() }) {
    this.dataDir = dataDir;
    this.registry = registry;
    this.getConfig = getConfig;
    this.timeZone = timeZone;
    this.now = now;
    this.stateFile = join(dataDir, 'fish-bank', 'state.json');
    this.ledgerFile = join(dataDir, 'fish-bank', 'ledger.jsonl');
    this.state = this.loadState();
    this._lock = Promise.resolve();
  }

  /** 串行化所有写账操作，杜绝并发竞态。 */
  serialized(fn) {
    const next = this._lock.then(fn, fn);
    this._lock = next.then(() => undefined, () => undefined);
    return next;
  }

  loadState() {
    const today = dateKeyInTz(this.now(), this.timeZone);
    try {
      if (existsSync(this.stateFile)) {
        const raw = JSON.parse(readFileSync(this.stateFile, 'utf8').replace(/^\uFEFF/, ''));
        if (raw && typeof raw === 'object') {
          return {
            ...createInitialBankState(today),
            ...raw,
            demandBalance: Math.max(0, round2(raw.demandBalance ?? 0)),
            demandAccruedFrac: Math.max(0, Number(raw.demandAccruedFrac ?? 0) || 0),
            totalInterestEarned: Math.max(0, round2(raw.totalInterestEarned ?? 0)),
            totalFeePaidCny: Math.max(0, round2(raw.totalFeePaidCny ?? 0)),
            lastAccrualDate: typeof raw.lastAccrualDate === 'string' && raw.lastAccrualDate ? raw.lastAccrualDate : today,
            cds: Array.isArray(raw.cds) ? raw.cds : [],
            dailyUsage: raw.dailyUsage && typeof raw.dailyUsage === 'object' ? raw.dailyUsage : {},
          };
        }
      }
    } catch { /* fallback to fresh state */ }
    const fresh = createInitialBankState(today);
    writeJsonAtomicSync(this.stateFile, fresh);
    return fresh;
  }

  saveState() {
    this.state.updatedAt = new Date(this.now()).toISOString();
    // 清理 14 天前的每日额度记录
    const today = dateKeyInTz(this.now(), this.timeZone);
    const keepAfter = addDaysToKey(today, -14);
    for (const k of Object.keys(this.state.dailyUsage)) {
      if (k < keepAfter) delete this.state.dailyUsage[k];
    }
    writeJsonAtomicSync(this.stateFile, this.state);
  }

  appendLedger(entry) {
    mkdirSync(dirname(this.ledgerFile), { recursive: true });
    const rec = {
      id: entry.id || makeTxId('lg'),
      ts: entry.ts || new Date(this.now()).toISOString(),
      ...entry,
    };
    appendFileSync(this.ledgerFile, `${JSON.stringify(rec)}\n`, 'utf8');
    return rec;
  }

  readLedger(limit = 50, kind = '') {
    try {
      if (!existsSync(this.ledgerFile)) return [];
      const lines = readFileSync(this.ledgerFile, 'utf8').split(/\r?\n/).filter(Boolean);
      const out = [];
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        try {
          const item = JSON.parse(lines[i]);
          if (kind && item.kind !== kind) continue;
          out.push(item);
        } catch { /* skip malformed line */ }
      }
      return out;
    } catch {
      return [];
    }
  }

  getDailyUsage(currencyId, dateKey = dateKeyInTz(this.now(), this.timeZone)) {
    const day = this.state.dailyUsage[dateKey] ?? {};
    const entry = day[currencyId] ?? { outCny: 0, inCny: 0 };
    return {
      outCny: round2(entry.outCny ?? 0),
      inCny: round2(entry.inCny ?? 0),
    };
  }

  addDailyUsage(currencyId, { outCny = 0, inCny = 0 }, dateKey = dateKeyInTz(this.now(), this.timeZone)) {
    this.state.dailyUsage[dateKey] ??= {};
    const cur = this.state.dailyUsage[dateKey][currencyId] ?? { outCny: 0, inCny: 0 };
    this.state.dailyUsage[dateKey][currencyId] = {
      outCny: round2((cur.outCny ?? 0) + outCny),
      inCny: round2((cur.inCny ?? 0) + inCny),
    };
  }

  /* ------------------------------------------------------------------------ */
  /* 1. 活期按日复利计息 + 定期存单到期自动结清                                 */
  /* ------------------------------------------------------------------------ */

  accrue(nowMs = this.now()) {
    const cfg = this.getConfig();
    const today = dateKeyInTz(nowMs, this.timeZone);
    const maturedEvents = [];
    let demandInterestTotal = 0;
    let changed = false;

    // 1) 先结算已到期的定期存单（到期日早于今天时先转活期）
    for (const cd of this.state.cds) {
      if (cd.status !== 'active') continue;
      if (nowMs >= Number(cd.maturesAtMs)) {
        const interest = round2(cd.expectedInterest);
        const payout = round2(cd.principal + interest);
        this.state.demandBalance = round2(this.state.demandBalance + payout);
        this.state.totalInterestEarned = round2(this.state.totalInterestEarned + interest);
        cd.status = 'matured';
        cd.settledAt = new Date(nowMs).toISOString();
        cd.actualInterest = interest;
        cd.payout = payout;
        changed = true;
        this.appendLedger({
          kind: 'cd_mature',
          cdId: cd.id,
          termDays: cd.termDays,
          principal: cd.principal,
          interest,
          payout,
          demandAfter: this.state.demandBalance,
          note: `${cd.termDays}天定期存单到期结清，本息 ${payout} 元（含息 ${interest} 元）已自动转入活期`,
        });
        maturedEvents.push({ ...cd });
      }
    }

    // 2) 活期按日复利结算（支持离线多日补算，单次最多补算 365 天防止时钟跳变）
    const missedDays = Math.min(365, diffDaysBetweenKeys(this.state.lastAccrualDate, today));
    if (missedDays > 0) {
      const rate = Math.max(0, cfg.demandDailyRatePct) / 100;
      const cap = Math.max(0, cfg.demandInterestCapCny);
      for (let i = 0; i < missedDays; i++) {
        if (this.state.demandBalance > 0 && rate > 0) {
          const effectivePrincipal = Math.min(this.state.demandBalance, cap);
          const rawInterest = effectivePrincipal * rate + this.state.demandAccruedFrac;
          const credited = Math.floor(rawInterest * 100) / 100;
          this.state.demandAccruedFrac = Math.max(0, rawInterest - credited);
          if (credited >= 0.01) {
            this.state.demandBalance = round2(this.state.demandBalance + credited);
            this.state.totalInterestEarned = round2(this.state.totalInterestEarned + credited);
            demandInterestTotal = round2(demandInterestTotal + credited);
          }
        }
      }
      this.state.lastAccrualDate = today;
      changed = true;
      if (demandInterestTotal >= 0.01) {
        this.appendLedger({
          kind: 'interest',
          days: missedDays,
          amount: demandInterestTotal,
          demandAfter: this.state.demandBalance,
          note: `活期复利结息（${missedDays} 天，日利率 ${cfg.demandDailyRatePct}%）+${demandInterestTotal} 元`,
        });
      }
    }

    if (changed) this.saveState();
    return { changed, missedDays, demandInterestTotal, maturedEvents };
  }

  /* ------------------------------------------------------------------------ */
  /* 2. 多货币汇率试算与双向换汇                                                */
  /* ------------------------------------------------------------------------ */

  quoteExchange({ from, to, amount }) {
    const cfg = this.getConfig();
    const fromAdapter = this.registry.get(from);
    const toAdapter = this.registry.get(to);
    if (!fromAdapter) throw new Error(`未知来源币种：${from}`);
    if (!toAdapter) throw new Error(`未知目标币种：${to}`);
    if (!fromAdapter.enabled) throw new Error(`币种「${fromAdapter.name} (${fromAdapter.id})」当前未启用。`);
    if (!toAdapter.enabled) throw new Error(`币种「${toAdapter.name} (${toAdapter.id})」当前未启用。`);
    if (fromAdapter.id === toAdapter.id) throw new Error('来源币种与目标币种不能相同。');

    const rawAmt = Number(amount);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      throw new Error('换汇金额必须是大于 0 的数字。');
    }
    const fromAmount = roundPrecision(rawAmt, fromAdapter.precision);
    if (fromAmount <= 0) {
      throw new Error(`换汇金额过小（${fromAdapter.name}最小精度为 ${fromAdapter.precision} 位小数）。`);
    }

    const grossCny = fromAmount / fromAdapter.unitPerCny;
    const feePct = cfg.exchangeFeePct;
    const feeCny = grossCny * (feePct / 100);
    const netCny = Math.max(0, grossCny - feeCny);
    const toAmount = roundPrecision(netCny * toAdapter.unitPerCny, toAdapter.precision);

    if (toAmount <= 0) {
      const minFrom = roundPrecision((1 / (10 ** toAdapter.precision)) / (toAdapter.unitPerCny * (1 - feePct / 100)) * fromAdapter.unitPerCny, fromAdapter.precision);
      throw new Error(`换汇金额太小，扣除 ${feePct}% 手续费后到账不足最小单位（建议至少换 ${Math.max(1, minFrom)} ${fromAdapter.unit}）。`);
    }

    // 不设每日换汇额度限制，只收双向换汇手续费
    return {
      from: { id: fromAdapter.id, name: fromAdapter.name, unit: fromAdapter.unit, unitPerCny: fromAdapter.unitPerCny },
      to: { id: toAdapter.id, name: toAdapter.name, unit: toAdapter.unit, unitPerCny: toAdapter.unitPerCny },
      fromAmount,
      toAmount,
      grossCny: round2(grossCny),
      feePct,
      feeCny: round2(feeCny),
      netCny: round2(netCny),
      effectiveRate: roundPrecision(toAmount / fromAmount, 6),
    };
  }

  async executeExchange({ from, to, amount, note = '' }) {
    return this.serialized(async () => {
      this.accrue();
      const quote = this.quoteExchange({ from, to, amount });

      const fromAdapter = this.registry.get(quote.from.id);
      const toAdapter = this.registry.get(quote.to.id);

      const fromBal = await fromAdapter.getBalance();
      if (!fromBal.available) {
        throw new Error(`无法读取「${fromAdapter.name}」当前余额：${fromBal.note || '未就绪'}`);
      }
      if (fromBal.balance + 1e-6 < quote.fromAmount) {
        throw new Error(`「${fromAdapter.name}」余额不足：需要 ${quote.fromAmount} ${fromAdapter.unit}，当前仅有 ${fromBal.balance} ${fromAdapter.unit}。`);
      }

      const txId = makeTxId('ex');
      const desc = note
        ? String(note).slice(0, 48)
        : `${fromAdapter.name} ${quote.fromAmount}${fromAdapter.unit} → ${toAdapter.name} ${quote.toAmount}${toAdapter.unit}`;

      // 第一阶段：先从来源账户扣款
      const debitRes = await fromAdapter.adjust(-quote.fromAmount, {
        txId: `${txId}-out`,
        kind: 'bank_exchange_out',
        note: `鱼鱼银行换汇转出：${desc}`,
      });

      // 第二阶段：向目标账户入账；若失败则立即自动回滚来源扣款
      let creditRes;
      try {
        creditRes = await toAdapter.adjust(quote.toAmount, {
          txId: `${txId}-in`,
          kind: 'bank_exchange_in',
          note: `鱼鱼银行换汇到账：${desc}`,
        });
      } catch (creditErr) {
        try {
          await fromAdapter.adjust(quote.fromAmount, {
            txId: `${txId}-rb`,
            kind: 'bank_exchange_rollback',
            note: `鱼鱼银行换汇失败原路退回`,
          });
        } catch (rbErr) {
          throw new Error(
            `目标账户入账失败（${creditErr instanceof Error ? creditErr.message : String(creditErr)}），且回滚失败（${rbErr instanceof Error ? rbErr.message : String(rbErr)}），交易号 ${txId}，请手动核对。`,
          );
        }
        throw new Error(`目标账户入账失败（已原路退回来源款项）：${creditErr instanceof Error ? creditErr.message : String(creditErr)}`);
      }

      const today = dateKeyInTz(this.now(), this.timeZone);
      this.addDailyUsage(fromAdapter.id, { outCny: quote.grossCny }, today);
      this.addDailyUsage(toAdapter.id, { inCny: quote.netCny }, today);
      this.state.totalFeePaidCny = round2(this.state.totalFeePaidCny + quote.feeCny);
      this.saveState();

      const record = this.appendLedger({
        id: txId,
        kind: 'exchange',
        from: fromAdapter.id,
        fromName: fromAdapter.name,
        fromAmount: quote.fromAmount,
        fromUnit: fromAdapter.unit,
        to: toAdapter.id,
        toName: toAdapter.name,
        toAmount: quote.toAmount,
        toUnit: toAdapter.unit,
        grossCny: quote.grossCny,
        feeCny: quote.feeCny,
        feePct: quote.feePct,
        netCny: quote.netCny,
        fromBalanceAfter: debitRes.balanceAfter,
        toBalanceAfter: creditRes.balanceAfter,
        note: desc,
      });

      return { ok: true, quote, record, debitRes, creditRes };
    });
  }

  /* ------------------------------------------------------------------------ */
  /* 3. 存款（活期 / 7天定期 / 30天定期）与取款（活期提现 / 定期提前支取）       */
  /* ------------------------------------------------------------------------ */

  async deposit({ amount, term = 'demand', source = 'life', note = '' }) {
    return this.serialized(async () => {
      this.accrue();
      const cfg = this.getConfig();
      const amt = round2(Number(amount));
      if (!Number.isFinite(amt) || amt < 1) {
        throw new Error('存款金额至少为 1 元。');
      }
      if (!['demand', '7d', '30d'].includes(term)) {
        throw new Error('存款类型仅支持 demand（活期）、7d（7天定期）或 30d（30天定期）。');
      }
      if (!['life', 'demand'].includes(source)) {
        throw new Error('存款资金来源仅支持 life（模拟鱼生自有资金）或 demand（活期账户转存定期）。');
      }
      if (source === 'demand' && term === 'demand') {
        throw new Error('资金已在活期账户中，无需重复转入活期。');
      }

      const activeCds = this.state.cds.filter((c) => c.status === 'active');
      if (term !== 'demand') {
        if (activeCds.length >= cfg.cdMaxCount) {
          throw new Error(`同时持有的定期存单已达上限（${cfg.cdMaxCount} 张），请等待到期后再开新单。`);
        }
        if (amt < cfg.cdMinAmountCny) {
          throw new Error(`定期存单起存金额为 ${cfg.cdMinAmountCny} 元。`);
        }
        if (amt > cfg.cdMaxAmountCny) {
          throw new Error(`单笔定期存单最高 ${cfg.cdMaxAmountCny} 元。`);
        }
      }

      const txId = makeTxId('dep');
      if (source === 'life') {
        const life = this.registry.get('life');
        if (!life) throw new Error('未找到模拟鱼生账户适配器。');
        await life.adjust(-amt, {
          txId,
          kind: 'bank_deposit',
          note: term === 'demand' ? `存入鱼鱼银行活期 ${amt} 元` : `开立鱼鱼银行${term === '7d' ? '7天' : '30天'}定期 ${amt} 元`,
        });
      } else {
        if (this.state.demandBalance + 1e-6 < amt) {
          throw new Error(`活期余额不足：需要 ${amt} 元，当前活期仅有 ${this.state.demandBalance} 元。`);
        }
        this.state.demandBalance = round2(this.state.demandBalance - amt);
      }

      if (term === 'demand') {
        this.state.demandBalance = round2(this.state.demandBalance + amt);
        this.saveState();
        const record = this.appendLedger({
          id: txId,
          kind: 'deposit_demand',
          source,
          amount: amt,
          demandAfter: this.state.demandBalance,
          note: note ? String(note).slice(0, 60) : `从模拟鱼生存入活期 ${amt} 元`,
        });
        return { ok: true, kind: 'demand', amount: amt, demandBalance: this.state.demandBalance, record };
      }

      const termDays = term === '7d' ? 7 : 30;
      const dailyRatePct = term === '7d' ? cfg.cd7DailyRatePct : cfg.cd30DailyRatePct;
      const nowMs = this.now();
      const maturesAtMs = nowMs + termDays * DAY_MS;
      const expectedInterest = round2(amt * (dailyRatePct / 100) * termDays);
      const cd = {
        id: makeTxId(`cd${termDays}`),
        term,
        termDays,
        principal: amt,
        dailyRatePct,
        expectedInterest,
        openedAt: new Date(nowMs).toISOString(),
        openedAtMs: nowMs,
        maturesAt: new Date(maturesAtMs).toISOString(),
        maturesAtMs,
        status: 'active',
      };
      this.state.cds.push(cd);
      this.saveState();
      const record = this.appendLedger({
        id: txId,
        kind: 'deposit_cd',
        source,
        cdId: cd.id,
        termDays,
        amount: amt,
        dailyRatePct,
        expectedInterest,
        maturesAt: cd.maturesAt,
        demandAfter: this.state.demandBalance,
        note: note ? String(note).slice(0, 60) : `开立${termDays}天定期存单 ${amt} 元（预期利息 +${expectedInterest} 元）`,
      });
      return { ok: true, kind: 'cd', cd, demandBalance: this.state.demandBalance, record };
    });
  }

  async withdrawDemand({ amount, note = '' }) {
    return this.serialized(async () => {
      this.accrue();
      const amt = round2(Number(amount));
      if (!Number.isFinite(amt) || amt < 1) {
        throw new Error('提现金额至少为 1 元。');
      }
      if (this.state.demandBalance + 1e-6 < amt) {
        throw new Error(`活期余额不足：想提现 ${amt} 元，当前活期仅有 ${this.state.demandBalance} 元。`);
      }
      const life = this.registry.get('life');
      if (!life) throw new Error('未找到模拟鱼生账户适配器。');

      const txId = makeTxId('wdr');
      await life.adjust(amt, {
        txId,
        kind: 'bank_withdraw',
        note: note ? String(note).slice(0, 60) : `鱼鱼银行活期提现 ${amt} 元`,
      });
      this.state.demandBalance = round2(this.state.demandBalance - amt);
      this.saveState();

      const record = this.appendLedger({
        id: txId,
        kind: 'withdraw_demand',
        amount: amt,
        demandAfter: this.state.demandBalance,
        note: note ? String(note).slice(0, 60) : `从活期提现 ${amt} 元到模拟鱼生`,
      });
      return { ok: true, amount: amt, demandBalance: this.state.demandBalance, record };
    });
  }

  async withdrawCd({ cdId, toLife = false }) {
    return this.serialized(async () => {
      this.accrue();
      const cfg = this.getConfig();
      const cd = this.state.cds.find((c) => c.id === cdId);
      if (!cd) throw new Error(`找不到存单编号：${cdId}`);
      if (cd.status !== 'active') {
        throw new Error(`存单 ${cdId} 已处于「${cd.status}」状态，无法重复支取。`);
      }

      const nowMs = this.now();
      const elapsedDays = Math.max(0, Math.floor((nowMs - Number(cd.openedAtMs)) / DAY_MS));
      const earlyRate = (cfg.demandDailyRatePct / 100) * 0.5;
      const earlyInterest = round2(cd.principal * earlyRate * elapsedDays);
      const penalty = cfg.cdEarlyPenaltyPct > 0
        ? round2(Math.max(1, cd.principal * (cfg.cdEarlyPenaltyPct / 100)))
        : 0;
      const payout = round2(Math.max(0, cd.principal + earlyInterest - penalty));
      const txId = makeTxId('brk');

      if (toLife) {
        const life = this.registry.get('life');
        if (!life) throw new Error('未找到模拟鱼生账户适配器。');
        await life.adjust(payout, {
          txId,
          kind: 'bank_cd_break',
          note: `提前支取定期存单 ${cd.id} 到账 ${payout} 元`,
        });
      } else {
        this.state.demandBalance = round2(this.state.demandBalance + payout);
      }

      cd.status = 'broken';
      cd.settledAt = new Date(nowMs).toISOString();
      cd.actualInterest = earlyInterest;
      cd.penalty = penalty;
      cd.payout = payout;
      this.state.totalInterestEarned = round2(this.state.totalInterestEarned + earlyInterest);
      this.saveState();

      const record = this.appendLedger({
        id: txId,
        kind: 'cd_break',
        cdId: cd.id,
        principal: cd.principal,
        elapsedDays,
        interest: earlyInterest,
        penalty,
        payout,
        destination: toLife ? 'life' : 'demand',
        demandAfter: this.state.demandBalance,
        note: `提前支取${cd.termDays}天定期（已存 ${elapsedDays} 天，息 +${earlyInterest}，违约金 -${penalty}），实得 ${payout} 元`,
      });
      return { ok: true, cd, payout, earlyInterest, penalty, demandBalance: this.state.demandBalance, record };
    });
  }

  /* ------------------------------------------------------------------------ */
  /* 4. 总资产快照（供工具与 WebUI 面板共用）                                    */
  /* ------------------------------------------------------------------------ */

  async snapshot() {
    this.accrue();
    const cfg = this.getConfig();
    const today = dateKeyInTz(this.now(), this.timeZone);
    const adapters = this.registry.listAll();
    const currencies = [];
    let externalTotalCny = 0;

    for (const adapter of adapters) {
      let bal = { available: false, balance: 0, note: '' };
      try {
        bal = await adapter.getBalance();
      } catch (err) {
        bal = { available: false, balance: 0, note: err instanceof Error ? err.message : String(err) };
      }
      const cnyEquivalent = bal.available ? round2(bal.balance / adapter.unitPerCny) : 0;
      if (adapter.enabled && bal.available) {
        externalTotalCny = round2(externalTotalCny + cnyEquivalent);
      }
      const usage = this.getDailyUsage(adapter.id, today);
      currencies.push({
        id: adapter.id,
        name: adapter.name,
        unit: adapter.unit,
        precision: adapter.precision,
        builtin: Boolean(adapter.builtin),
        isBase: Boolean(adapter.isBase),
        driver: adapter.driver,
        enabled: Boolean(adapter.enabled),
        unitPerCny: adapter.unitPerCny,
        todayOutCny: usage.outCny,
        todayInCny: usage.inCny,
        available: Boolean(bal.available),
        balance: bal.balance,
        ownCash: bal.ownCash,
        allowanceCash: bal.allowanceCash,
        totalCash: bal.totalCash,
        cnyEquivalent,
        note: bal.note || '',
        description: adapter.description || '',
        spec: adapter.spec || null,
      });
    }

    const activeCds = this.state.cds.filter((c) => c.status === 'active');
    const cdPrincipalTotal = round2(activeCds.reduce((s, c) => s + Number(c.principal || 0), 0));
    const bankTotalCny = round2(this.state.demandBalance + cdPrincipalTotal);
    const grandTotalCny = round2(externalTotalCny + bankTotalCny);

    return {
      today,
      config: cfg,
      currencies,
      bank: {
        demandBalance: this.state.demandBalance,
        demandDailyRatePct: cfg.demandDailyRatePct,
        demandInterestCapCny: cfg.demandInterestCapCny,
        cdPrincipalTotal,
        bankTotalCny,
        totalInterestEarned: this.state.totalInterestEarned,
        totalFeePaidCny: this.state.totalFeePaidCny,
        lastAccrualDate: this.state.lastAccrualDate,
        activeCds,
        recentSettledCds: this.state.cds.filter((c) => c.status !== 'active').slice(-8).reverse(),
      },
      summary: {
        externalTotalCny,
        bankTotalCny,
        grandTotalCny,
      },
    };
  }
}
