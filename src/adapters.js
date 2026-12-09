/**
 * 鱼鱼银行 · 可插拔多货币适配器引擎 (CurrencyAdapter Registry)
 *
 * 设计目标：
 *   1. 所有外部世界钱包通过统一接口对接银行清算中枢（以人民币元 CNY 为清算锚定货币）；
 *   2. 内置「模拟鱼生 (life)」与「自定义农场 (farm)」两个零修改原插件的原生适配器；
 *   3. 支持通过 `data/fish-bank/currencies.json` 零代码声明接入未来任意新插件，
 *      内置三种通用驱动：`json-file` / `ticket-dir` / `http-webhook`；
 *   4. 支持运行时 JS 扩展注册 `registerCurrencyAdapter(adapter)`（挂载到 globalThis）。
 */

import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const GLOBAL_REGISTRY_KEY = '__FISH_BANK_CURRENCY_ADAPTERS__';

export function round2(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.sign(x) * Math.round((Math.abs(x) + 1e-12) * 100) / 100;
}

export function roundPrecision(n, precision = 2) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  const p = Math.max(0, Math.min(6, Math.round(Number(precision) || 0)));
  if (p === 0) return Math.sign(x) * Math.round(Math.abs(x) + 1e-12);
  const f = 10 ** p;
  return Math.sign(x) * Math.round((Math.abs(x) + 1e-12) * f) / f;
}

export function writeJsonAtomicSync(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    renameSync(tmp, file);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null;
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 简单异步串行锁，防止同一适配器的并发读写互相覆盖。 */
function createMutex() {
  let chain = Promise.resolve();
  return (fn) => {
    const next = chain.then(fn, fn);
    chain = next.then(() => undefined, () => undefined);
    return next;
  };
}

/** 读取本机 Coopanion WebUI 端口与可选认证 Cookie（如果用户设置了 WebUI 密码）。 */
export function createLocalApiClient(botDir, dataDir, fetchImpl = globalThis.fetch) {
  function resolveBaseAndHeaders() {
    const cfg = readJsonSafe(join(botDir, 'config.json')) ?? {};
    const port = Number(cfg?.web?.port) || 17788;
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = {};
    const password = typeof cfg?.web?.password === 'string' ? cfg.web.password : '';
    if (password) {
      try {
        const saltHex = readFileSync(join(dataDir, 'web-auth.key'), 'utf8').trim();
        const salt = Buffer.from(saltHex, 'hex');
        if (salt.length === 32) {
          const key = createHmac('sha256', salt).update(password, 'utf8').digest();
          const token = createHmac('sha256', key).update('cortico_session', 'utf8').digest('hex');
          headers.Cookie = `cortico_session=${token}`;
        }
      } catch { /* 无盐文件则不附带 */ }
    }
    return { baseUrl, headers };
  }

  async function request(method, path, body, timeoutMs = 8000) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('当前运行时缺少 fetch，无法调用本机 WebUI 接口。');
    }
    const { baseUrl, headers } = resolveBaseAndHeaders();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const init = {
        method,
        headers: {
          ...headers,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        signal: ctrl.signal,
      };
      if (body !== undefined) init.body = JSON.stringify(body);
      const res = await fetchImpl(`${baseUrl}${path}`, init);
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      if (!res.ok) {
        const msg = (data && typeof data === 'object' && data.error) ? String(data.error) : `HTTP ${res.status}`;
        throw new Error(`${method} ${path} 失败：${msg}`);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    get: (path, timeoutMs) => request('GET', path, undefined, timeoutMs),
    post: (path, body, timeoutMs) => request('POST', path, body, timeoutMs),
  };
}

/* -------------------------------------------------------------------------- */
/* 内置适配器 1：模拟鱼生 (life) — 基准清算货币 (CNY / 元)                      */
/* -------------------------------------------------------------------------- */

export function createLifeAdapter({ dataDir, api, now = () => Date.now() }) {
  const mutex = createMutex();
  const statePath = () => join(dataDir, 'life-state.json');
  const pendingDir = () => join(dataDir, 'life-pending');

  function readLifeMoney() {
    const raw = readJsonSafe(statePath());
    if (!raw || !raw.money) {
      return { available: false, balance: 0, ownCash: 0, allowanceCash: 0, totalCash: 0 };
    }
    const m = raw.money;
    const ownCash = round2(
      m.walletVersion === 2 && Number.isFinite(Number(m.ownCash))
        ? Number(m.ownCash)
        : Number(m.cash ?? 0),
    );
    const allowanceCash = round2(
      m.walletVersion === 2 && Number.isFinite(Number(m.allowanceCash))
        ? Number(m.allowanceCash)
        : 0,
    );
    const totalCash = round2(ownCash + allowanceCash);
    return {
      available: true,
      balance: ownCash,
      ownCash,
      allowanceCash,
      totalCash,
      note: allowanceCash > 0
        ? `自有资金 ${ownCash} 元（另含零花钱 ${allowanceCash} 元，受防洗钱规则保护不可转出）`
        : `自有资金 ${ownCash} 元`,
    };
  }

  return {
    id: 'life',
    name: '模拟鱼生',
    unit: '元',
    precision: 2,
    builtin: true,
    isBase: true,
    driver: 'life-pending',
    enabled: true,
    unitPerCny: 1,
    description: '模拟鱼生双账户钱包（银行出入仅动用自有资金 ownCash，不触碰零花钱 allowanceCash）。',

    async getBalance() {
      return readLifeMoney();
    },

    async adjust(delta, meta = {}) {
      return mutex(async () => {
        const amt = round2(delta);
        if (amt === 0) {
          const cur = readLifeMoney();
          return { ok: true, settled: true, balanceAfter: cur.balance };
        }
        const before = readLifeMoney();
        if (!before.available) {
          throw new Error('未检测到模拟鱼生存档（life-state.json），请先启用模拟鱼生。');
        }
        if (amt < 0 && before.ownCash + amt < -0.001) {
          throw new Error(`模拟鱼生自有资金不足：需要 ${round2(-amt)} 元，当前可用自有资金 ${before.ownCash} 元（零花钱不可转出）。`);
        }

        const ticketId = meta.txId || `fb-${now().toString(36)}-${randomBytes(3).toString('hex')}`;
        const fileName = `${ticketId}.json`;
        const dir = pendingDir();
        const file = join(dir, fileName);
        const doneFile = join(dir, 'done', fileName);
        const failedFile = join(dir, 'failed', fileName);

        const payload = amt > 0
          ? {
            id: ticketId,
            source: 'fish-bank',
            kind: meta.kind || 'bank_credit',
            amount: 0,
            earned: amt,
            worldHours: 0,
            payee: '鱼鱼银行',
            note: String(meta.note || '鱼鱼银行入账').slice(0, 60),
          }
          : {
            id: ticketId,
            source: 'fish-bank',
            kind: meta.kind || 'bank_debit',
            scope: 'own_only',
            amount: round2(-amt),
            earned: 0,
            worldHours: 0,
            payee: '鱼鱼银行',
            note: String(meta.note || '鱼鱼银行转出').slice(0, 60),
          };

        writeJsonAtomicSync(file, payload);

        // 触发模拟鱼生立即结算票据（panelInvoke('home','snapshot') 内部同步执行 settleBeforeTool -> settleSpendRequests）
        try {
          await api.post('/api/webui/providers/world%3Alife/panels/home/snapshot', { args: [] }, 4000);
        } catch {
          // 如果 WebUI 暂不可达，退化为等待 life 定时 tick 或轮询回执
        }

        const deadline = Date.now() + 3500;
        while (Date.now() < deadline) {
          if (existsSync(doneFile)) {
            const after = readLifeMoney();
            return { ok: true, settled: true, ticketId, balanceAfter: after.balance };
          }
          if (existsSync(failedFile)) {
            const failInfo = readJsonSafe(failedFile);
            const reason = failInfo?.failedReason || 'INSUFFICIENT_OWN_CASH';
            throw new Error(`模拟鱼生扣款被拒绝（${reason}），请确认自有资金是否充足。`);
          }
          await sleep(100);
        }

        // 超时未结算：扣款必须撤销票据避免"没扣款却到账"；入账可保留在队列待 life 下一跳入账
        if (amt < 0) {
          if (existsSync(file)) {
            try { unlinkSync(file); } catch { /* ignore */ }
            throw new Error('模拟鱼生暂未响应扣款票据（可能未启用或忙碌中），本次转出已安全取消。');
          }
          // 票据文件刚被移走，再确认一次 done / failed
          if (existsSync(failedFile)) {
            const failInfo = readJsonSafe(failedFile);
            throw new Error(`模拟鱼生扣款失败（${failInfo?.failedReason || 'REJECTED'}）。`);
          }
          if (existsSync(doneFile)) {
            const after = readLifeMoney();
            return { ok: true, settled: true, ticketId, balanceAfter: after.balance };
          }
          throw new Error('模拟鱼生扣款状态未确认，请稍后刷新余额核对。');
        }

        return {
          ok: true,
          settled: false,
          queued: true,
          ticketId,
          balanceAfter: round2(before.balance + amt),
          note: '入账票据已投递至模拟鱼生，将在下一跳自动入账。',
        };
      });
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 内置适配器 2：自定义农场 (farm) — 零修改原插件                               */
/* -------------------------------------------------------------------------- */

const FARM_START_COINS_SCHEMA_MAX = 100_000;

export function createCustomFarmAdapter({ dataDir, api, getConfig }) {
  const mutex = createMutex();
  const statePath = () => join(dataDir, 'farm', 'state.json');

  async function readFarmBalance() {
    try {
      const snap = await api.get('/api/webui/providers/world%3Afarm/panels/bag/state', 3000);
      if (snap && Number.isFinite(Number(snap.coins))) {
        return {
          available: true,
          live: true,
          balance: Math.floor(Number(snap.coins)),
          note: '实时在线',
        };
      }
    } catch { /* fallback to disk */ }
    const raw = readJsonSafe(statePath());
    if (raw && Number.isFinite(Number(raw.coins))) {
      return {
        available: true,
        live: false,
        balance: Math.floor(Number(raw.coins)),
        note: '离线存档读数（农场未启动）',
      };
    }
    return { available: false, live: false, balance: 0, note: '未检测到自定义农场存档' };
  }

  async function readCurrentStartCoins() {
    try {
      const cfgRes = await api.get('/api/config', 3000);
      const groups = Array.isArray(cfgRes?.groups) ? cfgRes.groups : [];
      const initGroup = groups.find((g) => g?.group?.id === 'world:farm/init' || g?.id === 'world:farm/init');
      const v = initGroup?.values?.['worlds.farm.startCoins'];
      if (Number.isFinite(Number(v))) return Math.max(0, Math.min(FARM_START_COINS_SCHEMA_MAX, Math.round(Number(v))));
    } catch { /* ignore */ }
    return 120;
  }

  return {
    id: 'farm',
    name: '自定义农场',
    unit: '金币',
    precision: 0,
    builtin: true,
    isBase: false,
    driver: 'custom-farm-api',
    enabled: true,
    get unitPerCny() {
      return getConfig().farmCoinsPerCny;
    },
    description: '自定义农场金币账户（零入侵桥接：余额 ≤10 万走热更新快路径，>10 万自动安全停启落盘）。',

    async getBalance() {
      return readFarmBalance();
    },

    async adjust(delta) {
      return mutex(async () => {
        const d = Math.round(Number(delta) || 0);
        const cur = await readFarmBalance();
        if (!cur.available) {
          throw new Error('未检测到自定义农场，请先启用自定义农场插件。');
        }
        if (d === 0) return { ok: true, settled: true, balanceAfter: cur.balance };

        const target = Math.round(cur.balance + d);
        if (target < 0) {
          throw new Error(`自定义农场金币不足：需要 ${Math.abs(d)} 金币，当前只有 ${cur.balance} 金币。`);
        }

        // 若农场离线，直接原子更新磁盘存档
        if (!cur.live) {
          const raw = readJsonSafe(statePath());
          if (!raw) throw new Error('无法读取自定义农场存档文件。');
          const freshTarget = Math.round(Number(raw.coins ?? 0) + d);
          if (freshTarget < 0) throw new Error(`自定义农场金币不足：当前只有 ${Math.floor(Number(raw.coins ?? 0))} 金币。`);
          raw.coins = freshTarget;
          raw.lastMessage = d > 0 ? `鱼鱼银行转入 +${d} 金币` : `鱼鱼银行转出 ${d} 金币`;
          writeJsonAtomicSync(statePath(), raw);
          return { ok: true, settled: true, balanceAfter: freshTarget, mode: 'offline-disk' };
        }

        // 快路径：目标余额 <= 100,000 时，走官方 startCoins + customize/initCoins，无需重启、零闪烁
        if (target <= FARM_START_COINS_SCHEMA_MAX) {
          const origStart = await readCurrentStartCoins();
          try {
            await api.post('/api/config', {
              group: 'world:farm/init',
              values: { 'worlds.farm.startCoins': target },
            }, 4000);
            await api.post('/api/webui/providers/world%3Afarm/panels/customize/initCoins', { args: [] }, 4000);
          } finally {
            await api.post('/api/config', {
              group: 'world:farm/init',
              values: { 'worlds.farm.startCoins': origStart },
            }, 4000).catch(() => {});
          }
          const after = await readFarmBalance();
          return { ok: true, settled: true, balanceAfter: after.balance, mode: 'live-fast' };
        }

        // 高余额无重启路径（> 100,000 金币）：通过官方 items/saveItem + bag/buy(sell) + items/removeItem
        // 在自定义农场自身 #mutate 锁内实时加减金币并自动清理临时汇票，绝不停启 World，永不死锁
        const VOUCHER_CHUNK_MAX = 999_999;
        const adjustViaVoucher = async (chunkDelta) => {
          const vName = `鱼鱼银行汇票_${randomBytes(2).toString('hex')}`;
          const isDebit = chunkDelta < 0;
          const abs = Math.abs(chunkDelta);
          const itemPayload = isDebit
            ? { kind: 'consumable', name: vName, buy: abs, sell: 0, shop: true }
            : { kind: 'consumable', name: vName, buy: 1, sell: abs + 1, shop: true };
          const createdSnap = await api.post('/api/webui/providers/world%3Afarm/panels/items/saveItem', {
            args: [itemPayload],
          }, 5000);
          const created = (createdSnap?.items ?? []).find((it) => it?.name === vName);
          if (!created?.id) throw new Error('未能创建临时银行汇票，请稍后重试。');
          try {
            await api.post('/api/webui/providers/world%3Afarm/panels/bag/buy', {
              args: [created.id, 1],
            }, 5000);
            if (!isDebit) {
              await api.post('/api/webui/providers/world%3Afarm/panels/bag/sell', {
                args: [created.id, 1],
              }, 5000);
            }
          } finally {
            await api.post('/api/webui/providers/world%3Afarm/panels/items/removeItem', {
              args: [created.id],
            }, 5000).catch(() => {});
          }
        };

        let remaining = d;
        // 如果当前金币为 0 且要一次性入账 > 100,000，先用快路径注资 100,000 保证后续能买 1 金币汇票
        if (remaining > 0 && cur.balance < 1) {
          const seed = Math.min(remaining, FARM_START_COINS_SCHEMA_MAX);
          const origStart = await readCurrentStartCoins();
          try {
            await api.post('/api/config', {
              group: 'world:farm/init',
              values: { 'worlds.farm.startCoins': seed },
            }, 4000);
            await api.post('/api/webui/providers/world%3Afarm/panels/customize/initCoins', { args: [] }, 4000);
          } finally {
            await api.post('/api/config', {
              group: 'world:farm/init',
              values: { 'worlds.farm.startCoins': origStart },
            }, 4000).catch(() => {});
          }
          remaining -= seed;
        }
        while (remaining !== 0) {
          const step = remaining > 0
            ? Math.min(remaining, VOUCHER_CHUNK_MAX)
            : -Math.min(Math.abs(remaining), VOUCHER_CHUNK_MAX);
          await adjustViaVoucher(step);
          remaining -= step;
        }
        const after = await readFarmBalance();
        return { ok: true, settled: true, balanceAfter: after.balance, mode: 'live-voucher' };
      });
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 通用可扩展外部货币驱动：json-file / ticket-dir / http-webhook                 */
/* -------------------------------------------------------------------------- */

function getByPath(obj, pathStr) {
  const parts = String(pathStr || '').split('.').filter(Boolean);
  let cur = obj;
  for (const k of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

function setByPath(obj, pathStr, value) {
  const parts = String(pathStr || '').split('.').filter(Boolean);
  if (parts.length === 0) throw new Error('balancePath 不能为空');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

function resolveDataPath(dataDir, relOrAbs) {
  const raw = String(relOrAbs || '').trim();
  if (!raw) throw new Error('文件路径不能为空');
  if (isAbsolute(raw)) return raw;
  const full = resolve(dataDir, raw);
  const root = resolve(dataDir);
  if (!full.startsWith(root)) throw new Error('相对路径不能超出数据目录');
  return full;
}

export function buildDeclarativeAdapter(spec, { dataDir, api, fetchImpl = globalThis.fetch }) {
  const mutex = createMutex();
  const id = String(spec.id || '').trim().toLowerCase();
  const name = String(spec.name || id);
  const unit = String(spec.unit || '币');
  const precision = Math.max(0, Math.min(4, Math.round(Number(spec.precision ?? 0))));
  const unitPerCny = Math.max(0.0001, Number(spec.unitPerCny) || 1);
  const driver = String(spec.driver || 'json-file');
  const enabled = Boolean(spec.enabled);

  const base = {
    id,
    name,
    unit,
    precision,
    builtin: false,
    isBase: false,
    driver,
    enabled,
    unitPerCny,
    description: String(spec.description || `外部扩展货币（${driver}）`),
    spec,
  };

  if (driver === 'json-file') {
    const filePath = () => resolveDataPath(dataDir, spec.file);
    const balancePath = String(spec.balancePath || 'balance');
    const worldId = typeof spec.worldId === 'string' && spec.worldId.trim() ? spec.worldId.trim() : '';

    return {
      ...base,
      async getBalance() {
        const raw = readJsonSafe(filePath());
        const val = raw ? Number(getByPath(raw, balancePath)) : NaN;
        if (!Number.isFinite(val)) {
          return { available: false, balance: 0, note: `未读到 ${spec.file} 的 ${balancePath}` };
        }
        return { available: true, balance: roundPrecision(val, precision), note: `${spec.file}` };
      },
      async adjust(delta) {
        return mutex(async () => {
          const d = roundPrecision(delta, precision);
          if (d === 0) {
            const cur = await this.getBalance();
            return { ok: true, settled: true, balanceAfter: cur.balance };
          }
          const fp = filePath();
          const raw = readJsonSafe(fp);
          if (!raw) throw new Error(`找不到存档文件：${spec.file}`);
          const curVal = Number(getByPath(raw, balancePath));
          if (!Number.isFinite(curVal)) throw new Error(`存档中缺少数值字段：${balancePath}`);
          const nextVal = roundPrecision(curVal + d, precision);
          if (nextVal < 0) throw new Error(`${name}余额不足：需要 ${Math.abs(d)} ${unit}，当前只有 ${curVal} ${unit}。`);
          setByPath(raw, balancePath, nextVal);
          writeJsonAtomicSync(fp, raw);
          return { ok: true, settled: true, balanceAfter: nextVal };
        });
      },
    };
  }

  if (driver === 'ticket-dir') {
    const dirPath = () => resolveDataPath(dataDir, spec.pendingDir);
    const stateFile = () => (spec.file ? resolveDataPath(dataDir, spec.file) : null);
    const balancePath = String(spec.balancePath || 'balance');
    return {
      ...base,
      async getBalance() {
        const sf = stateFile();
        if (!sf) return { available: true, balance: 0, note: '仅支持票据写入（未配余额文件）' };
        const raw = readJsonSafe(sf);
        const val = raw ? Number(getByPath(raw, balancePath)) : NaN;
        return Number.isFinite(val)
          ? { available: true, balance: roundPrecision(val, precision) }
          : { available: false, balance: 0, note: `未读到 ${spec.file}` };
      },
      async adjust(delta, meta = {}) {
        return mutex(async () => {
          const d = roundPrecision(delta, precision);
          const ticketId = meta.txId || `fb-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
          const dir = dirPath();
          const file = join(dir, `${ticketId}.json`);
          const doneFile = join(dir, 'done', `${ticketId}.json`);
          const failedFile = join(dir, 'failed', `${ticketId}.json`);
          writeJsonAtomicSync(file, {
            id: ticketId,
            source: 'fish-bank',
            currency: id,
            delta: d,
            note: String(meta.note || '鱼鱼银行划转'),
            at: new Date().toISOString(),
          });
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            if (existsSync(doneFile)) {
              const after = await this.getBalance();
              return { ok: true, settled: true, ticketId, balanceAfter: after.balance };
            }
            if (existsSync(failedFile)) {
              const info = readJsonSafe(failedFile);
              throw new Error(`${name} 票据处理失败：${info?.failedReason || 'REJECTED'}`);
            }
            await sleep(100);
          }
          if (d < 0 && existsSync(file)) {
            try { unlinkSync(file); } catch { /* ignore */ }
            throw new Error(`${name} 暂未响应扣款票据，已自动撤销。`);
          }
          return { ok: true, settled: false, queued: true, ticketId, balanceAfter: 0 };
        });
      },
    };
  }

  if (driver === 'http-webhook') {
    const balanceUrl = String(spec.balanceUrl || '').trim();
    const adjustUrl = String(spec.adjustUrl || '').trim();
    const authHeader = typeof spec.authHeader === 'string' && spec.authHeader.trim() ? spec.authHeader.trim() : '';
    const extraHeaders = authHeader ? { Authorization: authHeader } : {};

    return {
      ...base,
      async getBalance() {
        if (!balanceUrl) return { available: false, balance: 0, note: '未配置 balanceUrl' };
        try {
          const res = await fetchImpl(balanceUrl, { headers: extraHeaders });
          if (!res.ok) return { available: false, balance: 0, note: `HTTP ${res.status}` };
          const json = await res.json();
          const val = Number(spec.balancePath ? getByPath(json, spec.balancePath) : json?.balance);
          if (!Number.isFinite(val)) return { available: false, balance: 0, note: '返回中缺少余额字段' };
          return { available: true, balance: roundPrecision(val, precision), note: 'HTTP 实时在线' };
        } catch (err) {
          return { available: false, balance: 0, note: err instanceof Error ? err.message : String(err) };
        }
      },
      async adjust(delta, meta = {}) {
        return mutex(async () => {
          if (!adjustUrl) throw new Error(`${name} 未配置 adjustUrl`);
          const d = roundPrecision(delta, precision);
          const res = await fetchImpl(adjustUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...extraHeaders },
            body: JSON.stringify({
              txId: meta.txId,
              currency: id,
              delta: d,
              note: meta.note || '鱼鱼银行划转',
            }),
          });
          const json = await res.json().catch(() => ({}));
          if (!res.ok || json?.ok === false) {
            throw new Error(json?.error || `${name} HTTP 调账失败（${res.status}）`);
          }
          const balanceAfter = Number.isFinite(Number(json?.balanceAfter))
            ? roundPrecision(Number(json.balanceAfter), precision)
            : (await this.getBalance()).balance;
          return { ok: true, settled: true, balanceAfter };
        });
      },
    };
  }

  throw new Error(`未知货币驱动类型：${driver}`);
}

/* -------------------------------------------------------------------------- */
/* 外部币种配置文件 (`data/fish-bank/currencies.json`) + 运行时注册表           */
/* -------------------------------------------------------------------------- */

export const DEFAULT_CUSTOM_CURRENCIES = [
  {
    id: 'coo-home',
    name: '日式微缩街区',
    unit: '金币',
    precision: 0,
    unitPerCny: 1,
    driver: 'json-file',
    file: 'coo-home/state.json',
    balancePath: 'economy.balance',
    worldId: 'coo-home',
    enabled: false,
    description: '预留示例：日式微缩街区金币（1:1 对应元）。启用 coo-home 插件后，在此开启即可直接双向换汇。',
  },
];

export function loadCustomCurrencySpecs(dataDir) {
  const file = join(dataDir, 'fish-bank', 'currencies.json');
  const existing = readJsonSafe(file);
  if (existing && Array.isArray(existing.currencies)) {
    return existing.currencies;
  }
  const initial = {
    version: 1,
    note: '在此添加新插件的货币适配器（支持 json-file / ticket-dir / http-webhook 三种通用驱动），或在 WebUI「鱼鱼银行 -> 币种接口」面板中可视化管理。',
    currencies: structuredClone(DEFAULT_CUSTOM_CURRENCIES),
  };
  writeJsonAtomicSync(file, initial);
  return initial.currencies;
}

export function saveCustomCurrencySpecs(dataDir, currencies) {
  const file = join(dataDir, 'fish-bank', 'currencies.json');
  writeJsonAtomicSync(file, {
    version: 1,
    updatedAt: new Date().toISOString(),
    currencies,
  });
}

export function validateCurrencySpec(raw) {
  const id = String(raw?.id ?? '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,23}$/.test(id)) {
    throw new Error('币种 ID 须为 2–24 位小写字母/数字/连字符（以字母开头），例如 coo-home。');
  }
  if (id === 'life' || id === 'farm') {
    throw new Error(`"${id}" 是内置核心币种，请直接修改主配置或使用新的币种 ID。`);
  }
  const driver = String(raw?.driver ?? 'json-file');
  if (!['json-file', 'ticket-dir', 'http-webhook'].includes(driver)) {
    throw new Error('driver 仅支持 json-file / ticket-dir / http-webhook。');
  }
  const unitPerCny = Number(raw?.unitPerCny);
  if (!Number.isFinite(unitPerCny) || unitPerCny <= 0 || unitPerCny > 1e9) {
    throw new Error('汇率 unitPerCny 必须为大于 0 的数字。');
  }
  if (driver === 'json-file' && (!raw?.file || !raw?.balancePath)) {
    throw new Error('json-file 驱动必须填写 file（相对 dataDir 的存档路径）和 balancePath（余额字段路径）。');
  }
  if (driver === 'ticket-dir' && !raw?.pendingDir) {
    throw new Error('ticket-dir 驱动必须填写 pendingDir（票据目录路径）。');
  }
  if (driver === 'http-webhook' && (!raw?.balanceUrl || !raw?.adjustUrl)) {
    throw new Error('http-webhook 驱动必须填写 balanceUrl 和 adjustUrl。');
  }
  return {
    id,
    name: String(raw?.name || id).trim().slice(0, 32),
    unit: String(raw?.unit || '币').trim().slice(0, 12),
    precision: Math.max(0, Math.min(4, Math.round(Number(raw?.precision ?? 0)))),
    unitPerCny,
    driver,
    ...(raw?.file ? { file: String(raw.file).trim() } : {}),
    ...(raw?.balancePath ? { balancePath: String(raw.balancePath).trim() } : {}),
    ...(raw?.worldId ? { worldId: String(raw.worldId).trim() } : {}),
    ...(raw?.pendingDir ? { pendingDir: String(raw.pendingDir).trim() } : {}),
    ...(raw?.balanceUrl ? { balanceUrl: String(raw.balanceUrl).trim() } : {}),
    ...(raw?.adjustUrl ? { adjustUrl: String(raw.adjustUrl).trim() } : {}),
    ...(raw?.authHeader ? { authHeader: String(raw.authHeader).trim() } : {}),
    enabled: Boolean(raw?.enabled),
    description: String(raw?.description || '').trim().slice(0, 140),
  };
}

function getRuntimeAdapterMap() {
  if (!globalThis[GLOBAL_REGISTRY_KEY]) {
    globalThis[GLOBAL_REGISTRY_KEY] = new Map();
  }
  return globalThis[GLOBAL_REGISTRY_KEY];
}

/**
 * 供未来第三方插件在运行时直接注册自定义货币适配器。
 * @param {object} adapter - 须包含 id, name, unit, unitPerCny, getBalance(), adjust(delta, meta)
 */
export function registerCurrencyAdapter(adapter) {
  if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) {
    throw new Error('registerCurrencyAdapter: 缺少合法的 adapter.id');
  }
  if (typeof adapter.getBalance !== 'function' || typeof adapter.adjust !== 'function') {
    throw new Error('registerCurrencyAdapter: 必须实现 getBalance() 和 adjust(delta, meta)');
  }
  const id = adapter.id.trim().toLowerCase();
  getRuntimeAdapterMap().set(id, {
    precision: 0,
    enabled: true,
    builtin: false,
    isBase: false,
    driver: 'runtime-plugin',
    ...adapter,
    id,
  });
}

export function unregisterCurrencyAdapter(id) {
  return getRuntimeAdapterMap().delete(String(id || '').trim().toLowerCase());
}

/**
 * 聚合全部适配器：内置 (life, farm) + 配置文件 (currencies.json) + 运行时插件注册。
 */
export class CurrencyRegistry {
  constructor({ dataDir, api, getConfig, fetchImpl = globalThis.fetch, customAdapters = null }) {
    this.dataDir = dataDir;
    this.api = api;
    this.getConfig = getConfig;
    this.fetchImpl = fetchImpl;
    this.builtinMap = new Map();
    if (customAdapters) {
      for (const a of customAdapters) this.builtinMap.set(a.id, a);
    } else {
      const life = createLifeAdapter({ dataDir, api });
      const farm = createCustomFarmAdapter({ dataDir, api, getConfig });
      this.builtinMap.set(life.id, life);
      this.builtinMap.set(farm.id, farm);
    }
    this.declarativeSpecs = loadCustomCurrencySpecs(dataDir);
    this.declarativeMap = new Map();
    this.rebuildDeclarative();
  }

  rebuildDeclarative() {
    this.declarativeMap.clear();
    for (const spec of this.declarativeSpecs) {
      try {
        const adapter = buildDeclarativeAdapter(spec, {
          dataDir: this.dataDir,
          api: this.api,
          fetchImpl: this.fetchImpl,
        });
        if (!this.builtinMap.has(adapter.id)) {
          this.declarativeMap.set(adapter.id, adapter);
        }
      } catch { /* 跳过无效条目，避免影响主服务 */ }
    }
  }

  reloadFromDisk() {
    this.declarativeSpecs = loadCustomCurrencySpecs(this.dataDir);
    this.rebuildDeclarative();
  }

  upsertCustomCurrency(raw) {
    const clean = validateCurrencySpec(raw);
    const idx = this.declarativeSpecs.findIndex((c) => c.id === clean.id);
    if (idx >= 0) this.declarativeSpecs[idx] = clean;
    else this.declarativeSpecs.push(clean);
    saveCustomCurrencySpecs(this.dataDir, this.declarativeSpecs);
    this.rebuildDeclarative();
    return clean;
  }

  removeCustomCurrency(id) {
    const key = String(id || '').trim().toLowerCase();
    if (key === 'life' || key === 'farm') throw new Error('内置核心币种不可删除。');
    const before = this.declarativeSpecs.length;
    this.declarativeSpecs = this.declarativeSpecs.filter((c) => c.id !== key);
    if (this.declarativeSpecs.length === before) throw new Error(`找不到外部币种：${key}`);
    saveCustomCurrencySpecs(this.dataDir, this.declarativeSpecs);
    this.rebuildDeclarative();
  }

  toggleCustomCurrency(id, enabled) {
    const key = String(id || '').trim().toLowerCase();
    const item = this.declarativeSpecs.find((c) => c.id === key);
    if (!item) throw new Error(`找不到外部币种：${key}`);
    item.enabled = Boolean(enabled);
    saveCustomCurrencySpecs(this.dataDir, this.declarativeSpecs);
    this.rebuildDeclarative();
    return item;
  }

  listAll() {
    const out = [...this.builtinMap.values(), ...this.declarativeMap.values()];
    for (const rt of getRuntimeAdapterMap().values()) {
      if (!this.builtinMap.has(rt.id) && !this.declarativeMap.has(rt.id)) {
        out.push(rt);
      }
    }
    return out;
  }

  listEnabled() {
    return this.listAll().filter((a) => a.enabled);
  }

  get(id) {
    const key = String(id || '').trim().toLowerCase();
    return this.builtinMap.get(key)
      ?? this.declarativeMap.get(key)
      ?? getRuntimeAdapterMap().get(key)
      ?? null;
  }
}
