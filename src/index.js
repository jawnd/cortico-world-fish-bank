/**
 * 鱼鱼银行 (cortico-world-fish-bank) — Cortico World API v6 入口。
 *
 * 独立桥接扩展：零修改《模拟鱼生》与《自定义农场》源码，
 * 提供双向换汇、活期/定期存款计息，以及可插拔的多货币适配器接口。
 */

import { fileURLToPath } from 'node:url';
import {
  CurrencyRegistry,
  createLocalApiClient,
  registerCurrencyAdapter,
  unregisterCurrencyAdapter,
  round2,
} from './adapters.js';
import { BankEngine } from './bank-engine.js';
import { BANK_DEFAULTS, BANK_ID, bankConfigGroups, normalizeConfig } from './config.js';

const ENV_PROMPT = fileURLToPath(new URL('./ENV_PROMPT.md', import.meta.url));

const BANK_TOOLS = [
  {
    name: 'fbank_overview',
    tags: ['read', 'snapshot'],
    description:
      '查看鱼鱼银行总资产：模拟鱼生余额、自定义农场金币及折合元、其他已启用世界货币余额、鱼鱼银行活期余额与定期存单列表，以及当前汇率与利率。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'fbank_exchange',
    tags: ['write', 'act'],
    description:
      '在任意两种已启用的世界货币之间换汇（如 farm -> life 把农场金币换成模拟鱼生人民币，或 life -> farm 把模拟鱼生自有资金换成农场金币；未来新接入的币种也用此工具）。可先传 dryRun:true 试算手续费和实际到账。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '来源币种 ID，如 farm、life，或其他已启用的外部币种 ID。' },
        to: { type: 'string', description: '目标币种 ID，如 life、farm，或其他已启用的外部币种 ID。' },
        amount: { type: 'number', description: '要转出的来源币种数量（正数）。' },
        dryRun: { type: 'boolean', description: 'true = 只试算汇率、手续费与到账，不实际扣款。' },
        note: { type: 'string', description: '可选备注，记入银行流水与对方账本。' },
      },
      required: ['from', 'to', 'amount'],
      additionalProperties: false,
    },
  },
  {
    name: 'fbank_deposit',
    tags: ['write', 'act'],
    description:
      '存钱进鱼鱼银行生息：支持活期 (demand，每日复利、随存随取)、7天定期 (7d)、30天定期 (30d)。资金默认从模拟鱼生自有资金 (life) 扣款，也可以从银行活期 (demand) 转存定期。',
    parameters: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: '存入金额（元）。活期最低 1 元，定期按配置起存（默认 100 元）。' },
        term: {
          type: 'string',
          enum: ['demand', '7d', '30d'],
          description: '存款类型：demand=活期，7d=7天定期，30d=30天定期。默认 demand。',
        },
        source: {
          type: 'string',
          enum: ['life', 'demand'],
          description: '资金来源：life=从模拟鱼生自有资金转入（默认），demand=从鱼鱼银行活期转存定期。',
        },
        note: { type: 'string', description: '可选存款备注。' },
      },
      required: ['amount'],
      additionalProperties: false,
    },
  },
  {
    name: 'fbank_withdraw',
    tags: ['write', 'act'],
    description:
      '从鱼鱼银行取钱：传 amount 从活期提现到模拟鱼生；或传 cdId 提前支取某张未到期的定期存单（提前支取按活期半息结算并扣违约金）。',
    parameters: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: '从活期提现的金额（元）。与 cdId 二选一。' },
        cdId: { type: 'string', description: '要提前支取的定期存单 ID（来自 fbank_overview）。与 amount 二选一。' },
        toLife: { type: 'boolean', description: '提前支取定期时，true=直接打回模拟鱼生，false=退入银行活期（默认）。' },
        note: { type: 'string', description: '可选取款备注。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'fbank_history',
    tags: ['read'],
    description: '查看鱼鱼银行最近的换汇、存款、取款和每日结息流水记录。',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数，默认 12。' },
        kind: {
          type: 'string',
          enum: ['', 'exchange', 'deposit_demand', 'deposit_cd', 'withdraw_demand', 'interest', 'cd_mature', 'cd_break'],
          description: '可选按类型筛选，留空返回全部。',
        },
      },
      additionalProperties: false,
    },
  },
];

const TOOL_SUMMARIES = {
  fbank_overview: { zh: '查看跨世界总资产、各币种余额、汇率与银行存单。', en: 'Inspect cross-world balances, FX rates, and savings/CDs.' },
  fbank_exchange: { zh: '在任意两种已启用世界货币之间换汇（支持 dryRun 试算）。', en: 'Exchange between any two enabled world currencies (supports dryRun).' },
  fbank_deposit: { zh: '把模拟鱼生自有资金（或活期）存入活期、7天或30天定期生息。', en: 'Deposit Life ownCash (or demand savings) into demand or 7d/30d CDs.' },
  fbank_withdraw: { zh: '从活期提现回模拟鱼生，或提前支取定期存单。', en: 'Withdraw demand savings to Life or break a term CD early.' },
  fbank_history: { zh: '查看鱼鱼银行近期换汇、存取和结息流水。', en: 'Inspect recent Fish Bank exchange, deposit, withdrawal, and interest records.' },
};

const BANK_EVENTS = [
  {
    type: 'fish-bank.matured',
    description: {
      zh: '定期存单到期并已自动把本息转入活期账户时推送的轻提醒。',
      en: 'Gentle notice when a term CD matures and settles into demand savings.',
    },
    trigger: 'debounce',
  },
];

function formatOverviewText(snap) {
  const lines = [`【鱼鱼银行总览 · ${snap.today}】`];
  lines.push(`跨世界折合总资产：¥${snap.summary.grandTotalCny}（各世界钱包 ¥${snap.summary.externalTotalCny} + 银行存款 ¥${snap.summary.bankTotalCny}）`);
  lines.push('');
  lines.push('一、各世界钱包（已启用币种）：');
  for (const c of snap.currencies.filter((x) => x.enabled)) {
    const status = c.available
      ? `${c.balance} ${c.unit}${c.isBase ? '' : `（≈ ¥${c.cnyEquivalent}，汇率 ${c.unitPerCny}${c.unit}=1元）`}`
      : `暂不可读（${c.note || '未启动'}）`;
    const extra = c.id === 'life' && c.allowanceCash > 0 ? `；另有零花钱 ¥${c.allowanceCash}（不可转出）` : '';
    lines.push(`- ${c.name} (${c.id})：${status}${extra}`);
  }
  const disabled = snap.currencies.filter((x) => !x.enabled);
  if (disabled.length) {
    lines.push(`（已预留未启用币种：${disabled.map((c) => `${c.name}(${c.id})`).join('、')}）`);
  }
  lines.push('');
  lines.push('二、鱼鱼银行储蓄：');
  lines.push(`- 活期余额：¥${snap.bank.demandBalance}（日息 ${snap.config.demandDailyRatePct}%，计息封顶 ¥${snap.config.demandInterestCapCny}）`);
  lines.push(`- 累计已获利息：¥${snap.bank.totalInterestEarned} ｜ 累计换汇手续费：¥${snap.bank.totalFeePaidCny}`);
  if (snap.bank.activeCds.length) {
    lines.push(`- 持有定期存单（${snap.bank.activeCds.length}/${snap.config.cdMaxCount} 张，合计本金 ¥${snap.bank.cdPrincipalTotal}）：`);
    for (const cd of snap.bank.activeCds) {
      lines.push(`  · [${cd.id}] ${cd.termDays}天定期 ¥${cd.principal}，日息 ${cd.dailyRatePct}%，到期预计 +¥${cd.expectedInterest}（到期日 ${cd.maturesAt.slice(0, 10)}）`);
    }
  } else {
    lines.push(`- 持有定期存单：无（可选 7天日息 ${snap.config.cd7DailyRatePct}% / 30天日息 ${snap.config.cd30DailyRatePct}%，起存 ¥${snap.config.cdMinAmountCny}）`);
  }
  lines.push(`- 换汇规则：双向手续费 ${snap.config.exchangeFeePct}%；农场换汇参考 ${snap.config.farmCoinsPerCny} 金币 = 1 元。`);
  return lines.join('\n');
}

export class FishBankWorld {
  id = BANK_ID;

  constructor(ctx) {
    this.ctx = ctx;
    this.host = null;
    this.timer = null;
    this.api = createLocalApiClient(ctx.botDir, ctx.dataDir);
    this.registry = new CurrencyRegistry({
      dataDir: ctx.dataDir,
      api: this.api,
      getConfig: () => this.cfg(),
    });
    this.engine = new BankEngine({
      dataDir: ctx.dataDir,
      registry: this.registry,
      getConfig: () => this.cfg(),
      timeZone: ctx.timezone || 'Asia/Shanghai',
    });
  }

  cfg() {
    return normalizeConfig(this.ctx.cfg);
  }

  envPromptVars() {
    const c = this.cfg();
    const enabled = this.registry.listEnabled().map((a) => `${a.name}(${a.id}:${a.unitPerCny}${a.unit}/元)`).join('、');
    return {
      'fish-bank.feePct': String(c.exchangeFeePct),
      'fish-bank.farmRate': String(c.farmCoinsPerCny),
      'fish-bank.rates': `活期 ${c.demandDailyRatePct}% / 7天 ${c.cd7DailyRatePct}% / 30天 ${c.cd30DailyRatePct}%`,
      'fish-bank.currencies': enabled || 'life、farm',
    };
  }

  async start(host) {
    this.host = host;
    await this.runMaintenance();
    this.timer = setInterval(() => {
      void this.runMaintenance();
    }, 60_000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    host?.log?.info?.('鱼鱼银行已启动', {
      currencies: this.registry.listEnabled().map((a) => a.id),
      demandBalance: this.engine.state.demandBalance,
      activeCds: this.engine.state.cds.filter((c) => c.status === 'active').length,
    });
  }

  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.engine.saveState();
    this.host = null;
  }

  async runMaintenance() {
    try {
      const res = await this.engine.serialized(() => this.engine.accrue());
      if (res.demandInterestTotal > 0) {
        this.host?.log?.info?.('鱼鱼银行：活期每日结息', {
          days: res.missedDays,
          interest: res.demandInterestTotal,
          demandBalance: this.engine.state.demandBalance,
        });
      }
      if (res.maturedEvents.length && this.cfg().notifyOnMaturity && this.host?.pushEvent) {
        for (const cd of res.maturedEvents) {
          await this.host.pushEvent({
            type: 'fish-bank.matured',
            source: BANK_ID,
            origin: 'internal',
            senderKey: BANK_ID,
            ts: new Date().toISOString(),
            text: `鱼鱼银行通知：你的 ${cd.termDays} 天定期存单（${cd.id}，本金 ¥${cd.principal}）已到期，本息合计 ¥${cd.payout}（含息 +¥${cd.actualInterest}）已自动转入银行活期账户（当前活期 ¥${this.engine.state.demandBalance}）。你可以自己决定是继续转存还是用 fbank_withdraw 提现回模拟鱼生。`,
            meta: { cdId: cd.id, payout: cd.payout, interest: cd.actualInterest },
          }, { trigger: 'debounce' }).catch(() => {});
        }
      }
    } catch (err) {
      this.host?.log?.warn?.('鱼鱼银行例行计息检查失败', { err: err instanceof Error ? err.message : String(err) });
    }
  }

  tools() {
    return [
      {
        ...BANK_TOOLS[0],
        handler: async () => {
          try {
            const snap = await this.engine.snapshot();
            return formatOverviewText(snap);
          } catch (err) {
            return { failed: true, text: `读取鱼鱼银行总览失败：${err instanceof Error ? err.message : String(err)}` };
          }
        },
      },
      {
        ...BANK_TOOLS[1],
        handler: async (args) => {
          try {
            const from = String(args?.from ?? '').trim().toLowerCase();
            const to = String(args?.to ?? '').trim().toLowerCase();
            const amount = Number(args?.amount);
            const dryRun = Boolean(args?.dryRun);
            const note = typeof args?.note === 'string' ? args.note : '';

            if (dryRun) {
              const q = this.engine.quoteExchange({ from, to, amount });
              return `【换汇试算】${q.from.name} ${q.fromAmount} ${q.from.unit} → ${q.to.name} ${q.toAmount} ${q.to.unit}\n折合毛额 ¥${q.grossCny}，手续费 ${q.feePct}%（¥${q.feeCny}），净值 ¥${q.netCny}。`;
            }

            const res = await this.engine.executeExchange({ from, to, amount, note });
            const q = res.quote;
            const queueNote = res.creditRes?.queued ? '（目标入账票据已投递，稍后自动到账）' : '';
            return `换汇成功：已从「${q.from.name}」转出 ${q.fromAmount} ${q.from.unit}（余 ${res.debitRes.balanceAfter} ${q.from.unit}），扣除 ${q.feePct}% 手续费（¥${q.feeCny}）后，向「${q.to.name}」入账 ${q.toAmount} ${q.to.unit}（余 ${res.creditRes.balanceAfter} ${q.to.unit}）。${queueNote}`;
          } catch (err) {
            return { failed: true, text: err instanceof Error ? err.message : String(err) };
          }
        },
      },
      {
        ...BANK_TOOLS[2],
        handler: async (args) => {
          try {
            const amount = Number(args?.amount);
            const term = typeof args?.term === 'string' ? args.term : 'demand';
            const source = typeof args?.source === 'string' ? args.source : 'life';
            const note = typeof args?.note === 'string' ? args.note : '';
            const res = await this.engine.deposit({ amount, term, source, note });
            if (res.kind === 'demand') {
              return `活期存款成功：已存入 ¥${res.amount}，当前鱼鱼银行活期余额 ¥${res.demandBalance}（日利率 ${this.cfg().demandDailyRatePct}%）。`;
            }
            const cd = res.cd;
            return `定期存单开立成功：[${cd.id}] ${cd.termDays}天定期 ¥${cd.principal}，日利率 ${cd.dailyRatePct}%，预计到期利息 +¥${cd.expectedInterest}（到期日 ${cd.maturesAt.slice(0, 10)}）。当前活期余额 ¥${res.demandBalance}。`;
          } catch (err) {
            return { failed: true, text: err instanceof Error ? err.message : String(err) };
          }
        },
      },
      {
        ...BANK_TOOLS[3],
        handler: async (args) => {
          try {
            const cdId = typeof args?.cdId === 'string' ? args.cdId.trim() : '';
            if (cdId) {
              const toLife = Boolean(args?.toLife);
              const res = await this.engine.withdrawCd({ cdId, toLife });
              const dest = toLife ? '模拟鱼生自有资金' : `鱼鱼银行活期（当前 ¥${res.demandBalance}）`;
              return `已提前支取定期存单 [${cdId}]：本金 ¥${res.cd.principal}，已存利息 +¥${res.earlyInterest}，违约金 -¥${res.penalty}，实际到账 ¥${res.payout}（已转入${dest}）。`;
            }
            const amount = Number(args?.amount);
            const note = typeof args?.note === 'string' ? args.note : '';
            const res = await this.engine.withdrawDemand({ amount, note });
            return `活期提现成功：已从鱼鱼银行提取 ¥${res.amount} 到模拟鱼生自有资金，当前银行活期剩余 ¥${res.demandBalance}。`;
          } catch (err) {
            return { failed: true, text: err instanceof Error ? err.message : String(err) };
          }
        },
      },
      {
        ...BANK_TOOLS[4],
        handler: async (args) => {
          try {
            const limit = Math.max(1, Math.min(50, Math.round(Number(args?.limit) || 12)));
            const kind = typeof args?.kind === 'string' ? args.kind : '';
            const list = this.engine.readLedger(limit, kind);
            if (!list.length) return '鱼鱼银行还没有流水记录。';
            return list
              .map((r) => `[${String(r.ts || '').slice(0, 16).replace('T', ' ')}] (${r.kind}) ${r.note || ''}`)
              .join('\n');
          } catch (err) {
            return { failed: true, text: err instanceof Error ? err.message : String(err) };
          }
        },
      },
    ];
  }

  webUi(language = 'zh') {
    const zh = String(language).toLowerCase().startsWith('zh');
    const activeCds = this.engine.state.cds.filter((c) => c.status === 'active').length;
    return {
      label: zh ? '鱼鱼银行' : 'Fish Bank',
      lamps: [
        {
          label: zh ? '银行中枢' : 'Bank Core',
          state: 'online',
          hint: zh
            ? `活期 ¥${this.engine.state.demandBalance} · 定期 ${activeCds} 张 · 已接入 ${this.registry.listEnabled().length} 币种`
            : `Demand ¥${this.engine.state.demandBalance} · ${activeCds} CDs · ${this.registry.listEnabled().length} currencies`,
        },
      ],
      badges: [
        { label: zh ? '活期' : 'Demand', value: `¥${this.engine.state.demandBalance}`, tone: 'on' },
        { label: zh ? '币种' : 'Currencies', value: this.registry.listEnabled().length, tone: 'plain' },
      ],
      panels: [
        {
          id: 'overview',
          title: zh ? '总览与柜台' : 'Overview & Teller',
          description: zh
            ? '跨世界资产总览、实时汇率换汇试算与执行、活期/定期存单管理。'
            : 'Cross-world balances, live currency exchange teller, and demand/term savings.',
          getMethods: ['state'],
        },
        {
          id: 'currencies',
          title: zh ? '币种接口' : 'Currency Adapters',
          description: zh
            ? '管理内置与外部插件货币适配器（支持 json-file / ticket-dir / http-webhook 零代码扩展）。'
            : 'Manage built-in and external plugin currency adapters.',
          getMethods: ['state'],
        },
        {
          id: 'ledger',
          title: zh ? '银行流水' : 'Ledger',
          description: zh ? '全部换汇、存取款、每日结息与存单到期明细。' : 'History of exchanges, deposits, withdrawals, and interest.',
          getMethods: ['list'],
        },
      ],
      config: bankConfigGroups(language),
      promptDocs: [
        {
          key: `worlds.${BANK_ID}.envPrompt`,
          title: zh ? '鱼鱼银行提示词' : 'Fish Bank Prompt',
          description: zh ? '告诉桌宠如何使用鱼鱼银行进行自主换汇与理财。' : 'Guides the pet on autonomous exchange and savings.',
          path: ENV_PROMPT,
          role: 'envPrompt',
          vars: [
            { name: 'fish-bank.feePct', description: zh ? '当前换汇手续费百分比' : 'Current exchange fee %' },
            { name: 'fish-bank.farmRate', description: zh ? '农场金币对人民币参考汇率' : 'Farm coins per 1 CNY' },
            { name: 'fish-bank.rates', description: zh ? '活期与定期日利率摘要' : 'Demand and CD daily rates' },
            { name: 'fish-bank.currencies', description: zh ? '已启用币种列表' : 'Enabled currencies list' },
          ],
        },
      ],
      invoke: async (panel, method, args = []) => this.handleInvoke(panel, method, args),
    };
  }

  async handleInvoke(panel, method, args = []) {
    const payload = args?.[0] ?? {};
    if (panel === 'overview') {
      if (method === 'state') return this.engine.snapshot();
      if (method === 'quote') return this.engine.quoteExchange(payload);
      if (method === 'exchange') {
        const res = await this.engine.executeExchange(payload);
        return { ...res, snapshot: await this.engine.snapshot() };
      }
      if (method === 'deposit') {
        const res = await this.engine.deposit(payload);
        return { ...res, snapshot: await this.engine.snapshot() };
      }
      if (method === 'withdraw') {
        const res = payload?.cdId
          ? await this.engine.withdrawCd(payload)
          : await this.engine.withdrawDemand(payload);
        return { ...res, snapshot: await this.engine.snapshot() };
      }
      throw new Error(`未知操作：overview.${method}`);
    }

    if (panel === 'currencies') {
      if (method === 'state') return this.engine.snapshot();
      if (method === 'reload') {
        this.registry.reloadFromDisk();
        return this.engine.snapshot();
      }
      if (method === 'upsert') {
        const saved = this.registry.upsertCustomCurrency(payload);
        return { ok: true, currency: saved, snapshot: await this.engine.snapshot() };
      }
      if (method === 'toggle') {
        const saved = this.registry.toggleCustomCurrency(payload?.id, payload?.enabled);
        return { ok: true, currency: saved, snapshot: await this.engine.snapshot() };
      }
      if (method === 'remove') {
        this.registry.removeCustomCurrency(payload?.id);
        return { ok: true, snapshot: await this.engine.snapshot() };
      }
      throw new Error(`未知操作：currencies.${method}`);
    }

    if (panel === 'ledger') {
      if (method === 'list') {
        const limit = Math.max(1, Math.min(200, Math.round(Number(payload?.limit) || 60)));
        const kind = typeof payload?.kind === 'string' ? payload.kind : '';
        return {
          items: this.engine.readLedger(limit, kind),
          demandBalance: this.engine.state.demandBalance,
          totalInterestEarned: round2(this.engine.state.totalInterestEarned),
          totalFeePaidCny: round2(this.engine.state.totalFeePaidCny),
        };
      }
      throw new Error(`未知操作：ledger.${method}`);
    }

    throw new Error(`未知面板：${panel}`);
  }
}

export const FISH_BANK = {
  id: BANK_ID,
  label: '鱼鱼银行',
  defaults: () => ({ ...BANK_DEFAULTS }),
  create: (ctx) => new FishBankWorld(ctx),
  describe: {
    tools: BANK_TOOLS.map(({ name, description, parameters, tags }) => ({
      name,
      description,
      parameters,
      tags,
      summary: TOOL_SUMMARIES[name],
    })),
    events: BANK_EVENTS,
  },
};

export default FISH_BANK;
export { registerCurrencyAdapter, unregisterCurrencyAdapter, CurrencyRegistry, BankEngine };
