# Changelog

## 1.0.0 - 2026-12-09

- 首发版本：面向 Coopanion / Cortico World API v6 的独立跨世界银行扩展「鱼鱼银行」。
- 内置《模拟鱼生》（`coopani-world-life`）与《自定义农场》（`@lily-cooperative/custom-farm`）双适配器，零修改原插件源码即可双向换汇（默认 `100 农场金币 = 1 元`，`2%` 双向换汇手续费，支持热调与 `dryRun` 试算，失败自动原路回滚）。
- 新增人民币储蓄系统：活期每日零点自动复利计息（默认日息 `0.03%`，计息本金封顶 `50,000 元`）、7 天定期（`0.08%/天`）与 30 天定期（`0.15%/天`）存单、到期自动结清转活期并推提醒事件 `fish-bank.matured`、提前支取违约金核算。
- 预留可插拔多货币接口：支持在 WebUI 或 `data/fish-bank/currencies.json` 中零代码接入新插件（`json-file` / `ticket-dir` / `http-webhook` 三种通用驱动），也支持第三方扩展调用 `registerCurrencyAdapter()` 运行时注册。
- 内置 WebUI 三面板：总览与柜台、币种接口管理、银行流水。
