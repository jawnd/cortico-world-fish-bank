/**
 * 鱼鱼银行配置定义与 WebUI schema。
 * 所有核心数值均可热修改（x-hot: true），无需重启桌宠。
 */

export const BANK_ID = 'fish-bank';

export const BANK_DEFAULTS = Object.freeze({
  enabled: false,
  /** 1 元模拟鱼生 = 多少自定义农场金币（默认 100:1，19 天 20 万金币 ≈ 2000 元，约合零工日薪） */
  farmCoinsPerCny: 100,
  /** 双向换汇手续费（%），防止零成本来回刷流水套利 */
  exchangeFeePct: 2,
  /** 活期日利率（%），0.03% ≈ 年化 11%，每日零点复利结算 */
  demandDailyRatePct: 0.03,
  /** 活期计息本金封顶（元），超出部分安全存放但不计息，防滚雪球超模 */
  demandInterestCapCny: 50000,
  /** 7 天定期日利率（%），0.08%/天 => 到期总收益 +0.56% */
  cd7DailyRatePct: 0.08,
  /** 30 天定期日利率（%），0.15%/天 => 到期总收益 +4.50% */
  cd30DailyRatePct: 0.15,
  /** 定期存单提前支取违约金（%），最低 1 元，且按半档活期利率结算已存利息 */
  cdEarlyPenaltyPct: 1,
  /** 单人最多同时持有的有效定期存单数 */
  cdMaxCount: 5,
  /** 单笔定期存单最低金额（元） */
  cdMinAmountCny: 100,
  /** 单笔定期存单最高金额（元） */
  cdMaxAmountCny: 20000,
  /** 存单到期时是否唤醒/推送提醒事件给桌宠 */
  notifyOnMaturity: true,
});

export function normalizeConfig(raw) {
  const n = (v, def, min, max) => {
    const x = Number(v);
    if (!Number.isFinite(x)) return def;
    return Math.min(max, Math.max(min, x));
  };
  return {
    enabled: Boolean(raw?.enabled),
    farmCoinsPerCny: n(raw?.farmCoinsPerCny, BANK_DEFAULTS.farmCoinsPerCny, 1, 1_000_000),
    exchangeFeePct: n(raw?.exchangeFeePct, BANK_DEFAULTS.exchangeFeePct, 0, 30),
    demandDailyRatePct: n(raw?.demandDailyRatePct, BANK_DEFAULTS.demandDailyRatePct, 0, 5),
    demandInterestCapCny: n(raw?.demandInterestCapCny, BANK_DEFAULTS.demandInterestCapCny, 100, 10_000_000),
    cd7DailyRatePct: n(raw?.cd7DailyRatePct, BANK_DEFAULTS.cd7DailyRatePct, 0, 5),
    cd30DailyRatePct: n(raw?.cd30DailyRatePct, BANK_DEFAULTS.cd30DailyRatePct, 0, 5),
    cdEarlyPenaltyPct: n(raw?.cdEarlyPenaltyPct, BANK_DEFAULTS.cdEarlyPenaltyPct, 0, 20),
    cdMaxCount: Math.round(n(raw?.cdMaxCount, BANK_DEFAULTS.cdMaxCount, 1, 20)),
    cdMinAmountCny: n(raw?.cdMinAmountCny, BANK_DEFAULTS.cdMinAmountCny, 1, 100_000),
    cdMaxAmountCny: n(raw?.cdMaxAmountCny, BANK_DEFAULTS.cdMaxAmountCny, 100, 1_000_000),
    notifyOnMaturity: raw?.notifyOnMaturity !== false,
  };
}

export function bankConfigGroups(language = 'zh') {
  const zh = String(language).toLowerCase().startsWith('zh');
  const t = (a, b) => (zh ? a : b);
  return [
    {
      id: `world:${BANK_ID}/exchange`,
      owner: `world:${BANK_ID}`,
      schema: {
        type: 'object',
        title: t('换汇与费率', 'Exchange & Fee'),
        description: t(
          '控制自定义农场与模拟鱼生之间的汇率与手续费；更多外部插件货币请在「币种接口」面板中配置。',
          'Controls exchange rate and spread fee between Custom Farm and Life. Configure extra plugins in the Currencies panel.',
        ),
        properties: {
          [`worlds.${BANK_ID}.farmCoinsPerCny`]: {
            type: 'number',
            title: t('农场汇率（金币 / 1元）', 'Farm rate (coins per 1 CNY)'),
            description: t('多少自定义农场金币等于 1 元模拟鱼生人民币，默认 100（即 100 金币 = 1 元）。', 'Farm coins per 1 Life CNY (default 100).'),
            minimum: 1,
            maximum: 1000000,
            'x-hot': true,
          },
          [`worlds.${BANK_ID}.exchangeFeePct`]: {
            type: 'number',
            title: t('换汇手续费（%）', 'Exchange fee (%)'),
            description: t('双向换汇统一扣除的点差手续费，默认 2%，防止无损耗来回倒腾。', 'Fee deducted on exchanges (default 2%).'),
            minimum: 0,
            maximum: 30,
            'x-hot': true,
          },
        },
      },
    },
    {
      id: `world:${BANK_ID}/savings`,
      owner: `world:${BANK_ID}`,
      schema: {
        type: 'object',
        title: t('存款与利息', 'Savings & Interest'),
        description: t(
          '活期每日零点复利计息；定期锁定 7 天或 30 天，到期自动本息转入活期，提前支取扣违约金。',
          'Demand savings compound daily at midnight; 7d/30d term CDs auto-settle into demand on maturity.',
        ),
        properties: {
          [`worlds.${BANK_ID}.demandDailyRatePct`]: {
            type: 'number',
            title: t('活期日利率（%）', 'Demand daily rate (%)'),
            description: t('默认 0.03%/天（约年化 11%）。', 'Default 0.03%/day (~11% APR).'),
            minimum: 0,
            maximum: 5,
            'x-hot': true,
          },
          [`worlds.${BANK_ID}.demandInterestCapCny`]: {
            type: 'number',
            title: t('活期计息封顶本金（元）', 'Demand interest principal cap (CNY)'),
            description: t('超过该额度的活期存款仍安全存放，但不计息，默认 50,000 元。', 'Principal above this cap earns no interest (default 50,000).'),
            minimum: 100,
            maximum: 10000000,
            'x-hot': true,
          },
          [`worlds.${BANK_ID}.cd7DailyRatePct`]: {
            type: 'number',
            title: t('7天定期日利率（%）', '7-day CD daily rate (%)'),
            description: t('默认 0.08%/天（满期 7 天 +0.56%）。', 'Default 0.08%/day (+0.56% over 7d).'),
            minimum: 0,
            maximum: 5,
            'x-hot': true,
          },
          [`worlds.${BANK_ID}.cd30DailyRatePct`]: {
            type: 'number',
            title: t('30天定期日利率（%）', '30-day CD daily rate (%)'),
            description: t('默认 0.15%/天（满期 30 天 +4.50%）。', 'Default 0.15%/day (+4.50% over 30d).'),
            minimum: 0,
            maximum: 5,
            'x-hot': true,
          },
          [`worlds.${BANK_ID}.cdEarlyPenaltyPct`]: {
            type: 'number',
            title: t('定期提前支取违约金（%）', 'Early CD withdrawal penalty (%)'),
            description: t('提前支取按活期半息结算并扣违约金（最低 1 元），默认 1%。', 'Penalty for breaking a CD early (default 1%, min 1 CNY).'),
            minimum: 0,
            maximum: 20,
            'x-hot': true,
          },
          [`worlds.${BANK_ID}.cdMaxCount`]: {
            type: 'integer',
            title: t('同时持有定期存单上限', 'Max active CDs'),
            description: t('默认最多同时持有 5 张未到期定期存单。', 'Default 5 active CDs.'),
            minimum: 1,
            maximum: 20,
            'x-hot': true,
          },
          [`worlds.${BANK_ID}.notifyOnMaturity`]: {
            type: 'boolean',
            title: t('存单到期提醒桌宠', 'Notify pet on CD maturity'),
            description: t('开启后，定期存单到期自动结清时会推送一条轻提醒事件。', 'Push a gentle event when a CD matures.'),
            'x-hot': true,
          },
        },
      },
    },
  ];
}
