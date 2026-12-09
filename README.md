# 鱼鱼银行 (`cortico-world-fish-bank`)

面向 Coopanion 的独立跨世界换汇与储蓄扩展。**零修改**《模拟鱼生》与《自定义农场》源码，支持桌宠自主决定换汇与存取款，并预留可插拔多货币适配器接口。

## 默认平衡规则（均可在 WebUI 热调整）

- **清算基准货币**：模拟鱼生人民币（`life`，单位 `元`，严格仅动用自有资金 `ownCash`，绝不触碰零花钱 `allowanceCash`）
- **自定义农场汇率**：`100 农场金币 = 1 元`（双向通用）
- **换汇点差手续费**：`2%`（双向统一，不设每日换汇额度限制）
- **活期储蓄**：日利率 `0.03%`（约年化 `11%`），每日零点复利计息，计息本金封顶 `50,000 元`
- **定期存单**：
  - `7 天定期`：日利率 `0.08%`（满期 `+0.56%`）
  - `30 天定期`：日利率 `0.15%`（满期 `+4.50%`）
  - 起存 `100 元`，单笔上限 `20,000 元`，最多同时持有 `5` 张；到期自动本息转活期并推提醒事件 `fish-bank.matured`
  - 提前支取按活期半息结算已存天数，并扣 `1%` 违约金（最低 `1 元`）

## 如何接入未来新插件的货币

### 方式 1：零代码声明（推荐）
在 WebUI「鱼鱼银行 → 币种接口」面板中直接添加，或编辑 `data/fish-bank/currencies.json`：
- `json-file`：读取并原子更新目标插件的 JSON 存档字段（可填 `worldId` 启用停启安全落盘）
- `ticket-dir`：向目标插件的异步票据目录投递 JSON 票据并等待 `done/` 或 `failed/` 回执
- `http-webhook`：调用自定义 `balanceUrl` / `adjustUrl`

### 方式 2：第三方扩展运行时注册
```js
import { registerCurrencyAdapter } from 'cortico-world-fish-bank/adapters';

registerCurrencyAdapter({
  id: 'my-world',
  name: '我的世界',
  unit: '贝壳',
  precision: 0,
  unitPerCny: 10,
  async getBalance() { return { available: true, balance: 500 }; },
  async adjust(delta, meta) { /* 扣/加余额并返回 { ok: true, settled: true, balanceAfter } */ },
});
```
