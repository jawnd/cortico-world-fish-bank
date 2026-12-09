/**
 * 鱼鱼银行 (Fish Bank) WebUI 面板 — 纯 ESM，零外部依赖。
 * 契约：export default { panels: { overview, currencies, ledger } }
 */

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = (n) => `¥${(Number(n) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const num = (n, p = 0) => (Number(n) || 0).toLocaleString('zh-CN', { minimumFractionDigits: p, maximumFractionDigits: p });
const shortDate = (iso) => String(iso || '').slice(0, 16).replace('T', ' ');

const CSS = `<style>
.fb{
  --fb-ink:var(--ink,#16202a);--fb-soft:var(--ink-soft,#546372);--fb-dim:var(--ink-dim,#8796a5);
  --fb-line:var(--line,#dfe6ee);--fb-bg:var(--sheet,#fbfcfd);--fb-card:var(--paper,#f4f7fa);
  --fb-accent:#0d6e82;--fb-accent2:#14919b;--fb-gold:#c7871a;--fb-green:#138a62;--fb-red:#c44545;
  color:var(--fb-ink);font:13px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;
  display:flex;flex-direction:column;gap:14px;padding:16px;height:100%;overflow:auto;box-sizing:border-box;background:var(--fb-bg);
}
.fb *{box-sizing:border-box}
.fb button,.fb input,.fb select{font:inherit;color:inherit}
.fb-hero{
  border-radius:14px;padding:18px 20px;color:#fff;
  background:radial-gradient(900px 220px at 8% -40%,rgba(122,235,245,.32),transparent 60%),
             linear-gradient(120deg,#0b2e4d 0%,#0f5c73 55%,#148a94 100%);
  display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;
}
.fb-title{font-size:18px;font-weight:750;letter-spacing:.4px}
.fb-sub{font-size:12px;opacity:.82;margin-top:4px}
.fb-kpis{display:flex;gap:10px;flex-wrap:wrap}
.fb-kpi{min-width:118px;padding:8px 12px;border-radius:10px;background:rgba(5,20,38,.28);border:1px solid rgba(255,255,255,.18)}
.fb-kpi span{display:block;font-size:11px;opacity:.75}
.fb-kpi b{display:block;font-size:16px;font-variant-numeric:tabular-nums;margin-top:2px}
.fb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:14px}
.fb-card{background:var(--fb-card);border:1px solid var(--fb-line);border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.fb-card h3{margin:0;font-size:14px;font-weight:700;display:flex;justify-content:space-between;align-items:center}
.fb-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.fb-row > *{min-width:0}
.fb-field{display:flex;flex-direction:column;gap:4px;flex:1;min-width:110px}
.fb-field label{font-size:11.5px;color:var(--fb-soft)}
.fb-input,.fb-select{
  width:100%;padding:7px 10px;border-radius:8px;border:1px solid var(--fb-line);
  background:var(--fb-bg);color:var(--fb-ink);outline:none;
}
.fb-input:focus,.fb-select:focus{border-color:var(--fb-accent2)}
.fb-btn{
  padding:7px 13px;border-radius:8px;border:1px solid var(--fb-line);background:var(--fb-bg);
  cursor:pointer;font-weight:600;transition:opacity .15s;
}
.fb-btn:hover{opacity:.88}
.fb-btn.primary{background:var(--fb-accent);border-color:var(--fb-accent);color:#fff}
.fb-btn.danger{background:transparent;border-color:var(--fb-red);color:var(--fb-red)}
.fb-btn.sm{padding:4px 9px;font-size:12px}
.fb-wallet{
  display:flex;justify-content:space-between;align-items:center;gap:10px;
  padding:9px 11px;border-radius:9px;background:var(--fb-bg);border:1px solid var(--fb-line);
}
.fb-wallet .meta{font-size:11.5px;color:var(--fb-soft)}
.fb-wallet .val{text-align:right;font-variant-numeric:tabular-nums}
.fb-wallet .val b{font-size:15px}
.fb-badge{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;background:rgba(20,145,155,.14);color:var(--fb-accent2)}
.fb-badge.off{background:rgba(135,150,165,.18);color:var(--fb-soft)}
.fb-msg{padding:8px 11px;border-radius:8px;font-size:12.5px;background:rgba(20,145,155,.12);color:var(--fb-ink)}
.fb-msg.err{background:rgba(196,69,69,.14);color:var(--fb-red)}
.fb-cd{
  display:flex;justify-content:space-between;align-items:center;gap:10px;
  padding:8px 10px;border-radius:8px;background:var(--fb-bg);border:1px solid var(--fb-line);
}
.fb-table{width:100%;border-collapse:collapse;font-size:12.5px}
.fb-table th,.fb-table td{padding:7px 8px;border-bottom:1px solid var(--fb-line);text-align:left}
.fb-table th{color:var(--fb-soft);font-weight:600}
</style>`;

/* -------------------------------------------------------------------------- */
/* 面板 1：总览与柜台 (overview)                                                */
/* -------------------------------------------------------------------------- */

function mountOverview({ root, invoke }) {
  let state = null;
  let notice = null;
  let quote = null;
  let timer = null;

  function showMsg(text, err = false) {
    notice = { text, err };
    render();
  }

  async function refresh() {
    try {
      state = await invoke('state');
      render();
    } catch (e) {
      showMsg(e?.message || String(e), true);
    }
  }

  function render() {
    if (!state) {
      root.innerHTML = `${CSS}<div class="fb"><div class="fb-msg">正在加载鱼鱼银行数据…</div></div>`;
      return;
    }
    const enabledCurrencies = state.currencies.filter((c) => c.enabled);
    const fromDefault = enabledCurrencies.find((c) => c.id === 'farm')?.id || enabledCurrencies[0]?.id || 'farm';
    const toDefault = enabledCurrencies.find((c) => c.id === 'life')?.id || enabledCurrencies[1]?.id || 'life';

    const prevFrom = root.querySelector('[data-f="ex-from"]')?.value || fromDefault;
    const prevTo = root.querySelector('[data-f="ex-to"]')?.value || toDefault;
    const prevAmt = root.querySelector('[data-f="ex-amt"]')?.value || '10000';
    const prevDepAmt = root.querySelector('[data-f="dep-amt"]')?.value || '100';
    const prevDepTerm = root.querySelector('[data-f="dep-term"]')?.value || 'demand';
    const prevDepSrc = root.querySelector('[data-f="dep-src"]')?.value || 'life';
    const prevWdrAmt = root.querySelector('[data-f="wdr-amt"]')?.value || '';

    const opts = (sel) => enabledCurrencies
      .map((c) => `<option value="${esc(c.id)}" ${c.id === sel ? 'selected' : ''}>${esc(c.name)} (${esc(c.unit)})</option>`)
      .join('');

    root.innerHTML = `${CSS}
      <div class="fb">
        <div class="fb-hero">
          <div>
            <div class="fb-title">🐟 鱼鱼银行 · 跨世界清算与储蓄</div>
            <div class="fb-sub">账务日 ${esc(state.today)} ｜ 手续费 ${state.config.exchangeFeePct}% ｜ 活期日息 ${state.config.demandDailyRatePct}% ｜ 7天 ${state.config.cd7DailyRatePct}% / 30天 ${state.config.cd30DailyRatePct}%</div>
          </div>
          <div class="fb-kpis">
            <div class="fb-kpi"><span>跨世界总资产</span><b>${money(state.summary.grandTotalCny)}</b></div>
            <div class="fb-kpi"><span>活期存款</span><b>${money(state.bank.demandBalance)}</b></div>
            <div class="fb-kpi"><span>定期本金</span><b>${money(state.bank.cdPrincipalTotal)}</b></div>
            <div class="fb-kpi"><span>累计获息</span><b>+${money(state.bank.totalInterestEarned)}</b></div>
          </div>
        </div>

        ${notice ? `<div class="fb-msg ${notice.err ? 'err' : ''}">${esc(notice.text)}</div>` : ''}

        <div class="fb-grid">
          <section class="fb-card">
            <h3>各世界钱包 <button class="fb-btn sm" data-act="refresh">刷新</button></h3>
            ${state.currencies.map((c) => `
              <div class="fb-wallet">
                <div>
                  <b>${esc(c.name)}</b> <span class="fb-badge ${c.enabled ? '' : 'off'}">${esc(c.id)} · ${c.enabled ? '已启用' : '未启用'}</span>
                  <div class="meta">
                    ${c.isBase ? '清算基准币' : `汇率 ${c.unitPerCny} ${esc(c.unit)} = 1 元`}
                    ${c.note ? ` ｜ ${esc(c.note)}` : ''}
                  </div>
                </div>
                <div class="val">
                  <b>${c.available ? `${num(c.balance, c.precision)} ${esc(c.unit)}` : '—'}</b>
                  <div class="meta">${c.available && !c.isBase ? `≈ ${money(c.cnyEquivalent)}` : (c.id === 'life' && c.allowanceCash > 0 ? `另含零花钱 ¥${c.allowanceCash}` : '')}</div>
                </div>
              </div>
            `).join('')}
          </section>

          <section class="fb-card">
            <h3>双向换汇柜台</h3>
            <div class="fb-row">
              <div class="fb-field"><label>转出币种</label><select class="fb-select" data-f="ex-from">${opts(prevFrom)}</select></div>
              <div class="fb-field"><label>转入币种</label><select class="fb-select" data-f="ex-to">${opts(prevTo)}</select></div>
            </div>
            <div class="fb-row">
              <div class="fb-field"><label>转出数量</label><input class="fb-input" type="number" step="any" min="0" data-f="ex-amt" value="${esc(prevAmt)}"></div>
              <button class="fb-btn" data-act="quote">试算</button>
              <button class="fb-btn primary" data-act="exchange">确认换汇</button>
            </div>
            ${quote ? `<div class="fb-msg">
              试算：${quote.fromAmount} ${esc(quote.from.unit)} → <b>${quote.toAmount} ${esc(quote.to.unit)}</b>（毛额 ¥${quote.grossCny}，手续费 ¥${quote.feeCny}）
            </div>` : ''}
          </section>

          <section class="fb-card">
            <h3>存款与提现（人民币）</h3>
            <div class="fb-row">
              <div class="fb-field"><label>存入金额（元）</label><input class="fb-input" type="number" step="1" min="1" data-f="dep-amt" value="${esc(prevDepAmt)}"></div>
              <div class="fb-field"><label>期限</label>
                <select class="fb-select" data-f="dep-term">
                  <option value="demand" ${prevDepTerm === 'demand' ? 'selected' : ''}>活期（日息 ${state.config.demandDailyRatePct}%）</option>
                  <option value="7d" ${prevDepTerm === '7d' ? 'selected' : ''}>7天定期（日息 ${state.config.cd7DailyRatePct}%）</option>
                  <option value="30d" ${prevDepTerm === '30d' ? 'selected' : ''}>30天定期（日息 ${state.config.cd30DailyRatePct}%）</option>
                </select>
              </div>
              <div class="fb-field"><label>资金来源</label>
                <select class="fb-select" data-f="dep-src">
                  <option value="life" ${prevDepSrc === 'life' ? 'selected' : ''}>模拟鱼生自有资金</option>
                  <option value="demand" ${prevDepSrc === 'demand' ? 'selected' : ''}>银行活期转存定期</option>
                </select>
              </div>
            </div>
            <div class="fb-row">
              <button class="fb-btn primary" data-act="deposit">确认存入</button>
            </div>
            <hr style="border:none;border-top:1px solid var(--fb-line);width:100%">
            <div class="fb-row">
              <div class="fb-field"><label>活期提现至模拟鱼生（元）</label><input class="fb-input" type="number" step="1" min="1" data-f="wdr-amt" placeholder="可用 ${state.bank.demandBalance}" value="${esc(prevWdrAmt)}"></div>
              <button class="fb-btn" data-act="withdraw">活期提现</button>
            </div>
          </section>

          <section class="fb-card">
            <h3>定期存单 (${state.bank.activeCds.length}/${state.config.cdMaxCount})</h3>
            ${state.bank.activeCds.length ? state.bank.activeCds.map((cd) => `
              <div class="fb-cd">
                <div>
                  <b>${cd.termDays}天定期 · ${money(cd.principal)}</b> <span class="fb-badge">${esc(cd.id)}</span>
                  <div class="meta">日息 ${cd.dailyRatePct}% ｜ 到期预期 +${money(cd.expectedInterest)} ｜ 到期 ${esc(cd.maturesAt.slice(0, 10))}</div>
                </div>
                <button class="fb-btn danger sm" data-act="break-cd" data-id="${esc(cd.id)}">提前支取</button>
              </div>
            `).join('') : '<div class="meta">暂无未到期定期存单。</div>'}
          </section>
        </div>
      </div>
    `;
  }

  root.addEventListener('click', async (ev) => {
    const btn = ev.target.closest?.('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    try {
      if (act === 'refresh') {
        notice = null;
        await refresh();
      } else if (act === 'quote') {
        quote = await invoke('quote', {
          from: root.querySelector('[data-f="ex-from"]').value,
          to: root.querySelector('[data-f="ex-to"]').value,
          amount: Number(root.querySelector('[data-f="ex-amt"]').value),
        });
        notice = null;
        render();
      } else if (act === 'exchange') {
        const res = await invoke('exchange', {
          from: root.querySelector('[data-f="ex-from"]').value,
          to: root.querySelector('[data-f="ex-to"]').value,
          amount: Number(root.querySelector('[data-f="ex-amt"]').value),
        });
        state = res.snapshot;
        quote = null;
        showMsg(`换汇成功：${res.quote.fromAmount} ${res.quote.from.unit} → ${res.quote.toAmount} ${res.quote.to.unit}`);
      } else if (act === 'deposit') {
        const res = await invoke('deposit', {
          amount: Number(root.querySelector('[data-f="dep-amt"]').value),
          term: root.querySelector('[data-f="dep-term"]').value,
          source: root.querySelector('[data-f="dep-src"]').value,
        });
        state = res.snapshot;
        showMsg(res.kind === 'demand' ? `已存入活期 ¥${res.amount}` : `已开立定期存单 ${res.cd.id}（¥${res.cd.principal}）`);
      } else if (act === 'withdraw') {
        const res = await invoke('withdraw', {
          amount: Number(root.querySelector('[data-f="wdr-amt"]').value),
        });
        state = res.snapshot;
        showMsg(`已从活期提现 ¥${res.amount} 回模拟鱼生`);
      } else if (act === 'break-cd') {
        const id = btn.dataset.id;
        const res = await invoke('withdraw', { cdId: id, toLife: false });
        state = res.snapshot;
        showMsg(`存单 ${id} 已提前支取，实得 ¥${res.payout}（违约金 ¥${res.penalty}），已退回活期`);
      }
    } catch (e) {
      showMsg(e?.message || String(e), true);
    }
  });

  void refresh();
  timer = setInterval(() => {
    if (!root.isConnected) { clearInterval(timer); return; }
    void invoke('state').then((s) => { state = s; }).catch(() => {});
  }, 15000);
  return () => { if (timer) clearInterval(timer); };
}

/* -------------------------------------------------------------------------- */
/* 面板 2：可扩展币种接口管理 (currencies)                                      */
/* -------------------------------------------------------------------------- */

function mountCurrencies({ root, invoke }) {
  let state = null;
  let notice = null;

  async function refresh() {
    try {
      state = await invoke('state');
      render();
    } catch (e) {
      notice = { text: e?.message || String(e), err: true };
      render();
    }
  }

  function render() {
    if (!state) {
      root.innerHTML = `${CSS}<div class="fb"><div class="fb-msg">正在读取币种适配器…</div></div>`;
      return;
    }
    root.innerHTML = `${CSS}
      <div class="fb">
        ${notice ? `<div class="fb-msg ${notice.err ? 'err' : ''}">${esc(notice.text)}</div>` : ''}
        <section class="fb-card">
          <h3>已注册货币适配器 <button class="fb-btn sm" data-act="reload">重载 currencies.json</button></h3>
          <div class="meta">支持 3 种零代码扩展驱动：<code>json-file</code>（读写其他插件 JSON 存档字段）、<code>ticket-dir</code>（异步票据目录）、<code>http-webhook</code>（自定义 HTTP 接口），也支持第三方扩展调用 <code>registerCurrencyAdapter()</code> 运行时注册。</div>
          ${state.currencies.map((c) => `
            <div class="fb-wallet">
              <div>
                <b>${esc(c.name)}</b> <span class="fb-badge ${c.enabled ? '' : 'off'}">${esc(c.id)} · ${esc(c.driver)}</span>
                <div class="meta">
                  汇率：${c.unitPerCny} ${esc(c.unit)} = 1 元
                  ${c.description ? `<br>${esc(c.description)}` : ''}
                </div>
              </div>
              <div class="fb-row">
                ${c.builtin ? '<span class="fb-badge">内置核心</span>' : `
                  <button class="fb-btn sm" data-act="toggle" data-id="${esc(c.id)}" data-next="${c.enabled ? '0' : '1'}">${c.enabled ? '停用' : '启用'}</button>
                  <button class="fb-btn danger sm" data-act="remove" data-id="${esc(c.id)}">删除</button>
                `}
              </div>
            </div>
          `).join('')}
        </section>

        <section class="fb-card">
          <h3>新增 / 更新外部插件币种适配器</h3>
          <div class="fb-row">
            <div class="fb-field"><label>币种 ID（英文）</label><input class="fb-input" data-c="id" placeholder="例如 my-shop"></div>
            <div class="fb-field"><label>显示名</label><input class="fb-input" data-c="name" placeholder="例如 像素商店街"></div>
            <div class="fb-field"><label>货币单位</label><input class="fb-input" data-c="unit" placeholder="金币 / 积分"></div>
            <div class="fb-field"><label>汇率（多少该币=1元）</label><input class="fb-input" type="number" step="any" data-c="unitPerCny" value="10"></div>
          </div>
          <div class="fb-row">
            <div class="fb-field"><label>接入驱动</label>
              <select class="fb-select" data-c="driver">
                <option value="json-file">json-file（读改 JSON 存档字段）</option>
                <option value="ticket-dir">ticket-dir（异步票据目录）</option>
                <option value="http-webhook">http-webhook（HTTP 接口）</option>
              </select>
            </div>
            <div class="fb-field"><label>存档文件 / 票据目录</label><input class="fb-input" data-c="file" placeholder="如 foo/state.json 或 foo-pending"></div>
            <div class="fb-field"><label>余额字段路径</label><input class="fb-input" data-c="balancePath" placeholder="如 economy.balance"></div>
            <div class="fb-field"><label>关联 World ID（可选）</label><input class="fb-input" data-c="worldId" placeholder="停启落盘用，可选"></div>
          </div>
          <div class="fb-row">
            <div class="fb-field"><label>HTTP 查余额 URL（webhook 用）</label><input class="fb-input" data-c="balanceUrl" placeholder="http://127.0.0.1:.../balance"></div>
            <div class="fb-field"><label>HTTP 调账 URL（webhook 用）</label><input class="fb-input" data-c="adjustUrl" placeholder="http://127.0.0.1:.../adjust"></div>
          </div>
          <div class="fb-row">
            <button class="fb-btn primary" data-act="upsert">保存并启用</button>
          </div>
        </section>
      </div>
    `;
  }

  root.addEventListener('click', async (ev) => {
    const btn = ev.target.closest?.('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    try {
      if (act === 'reload') {
        state = await invoke('reload');
        notice = { text: '已从 data/fish-bank/currencies.json 重新加载币种配置。', err: false };
        render();
      } else if (act === 'toggle') {
        const res = await invoke('toggle', { id: btn.dataset.id, enabled: btn.dataset.next === '1' });
        state = res.snapshot;
        notice = { text: `币种 ${btn.dataset.id} 已${btn.dataset.next === '1' ? '启用' : '停用'}。`, err: false };
        render();
      } else if (act === 'remove') {
        const res = await invoke('remove', { id: btn.dataset.id });
        state = res.snapshot;
        notice = { text: `已删除外部币种 ${btn.dataset.id}。`, err: false };
        render();
      } else if (act === 'upsert') {
        const val = (k) => root.querySelector(`[data-c="${k}"]`)?.value?.trim() || '';
        const driver = val('driver');
        const payload = {
          id: val('id'),
          name: val('name'),
          unit: val('unit') || '币',
          unitPerCny: Number(val('unitPerCny')),
          driver,
          enabled: true,
        };
        if (driver === 'json-file') {
          payload.file = val('file');
          payload.balancePath = val('balancePath') || 'balance';
          if (val('worldId')) payload.worldId = val('worldId');
        } else if (driver === 'ticket-dir') {
          payload.pendingDir = val('file');
          if (val('balancePath')) payload.balancePath = val('balancePath');
        } else if (driver === 'http-webhook') {
          payload.balanceUrl = val('balanceUrl');
          payload.adjustUrl = val('adjustUrl');
          if (val('balancePath')) payload.balancePath = val('balancePath');
        }
        const res = await invoke('upsert', payload);
        state = res.snapshot;
        notice = { text: `外部币种 ${res.currency.name} (${res.currency.id}) 已保存并启用！`, err: false };
        render();
      }
    } catch (e) {
      notice = { text: e?.message || String(e), err: true };
      render();
    }
  });

  void refresh();
  return () => {};
}

/* -------------------------------------------------------------------------- */
/* 面板 3：银行流水 (ledger)                                                    */
/* -------------------------------------------------------------------------- */

function mountLedger({ root, invoke }) {
  let kind = '';
  let data = null;

  async function refresh() {
    data = await invoke('list', { limit: 80, kind });
    render();
  }

  function render() {
    const items = data?.items ?? [];
    root.innerHTML = `${CSS}
      <div class="fb">
        <section class="fb-card">
          <h3>
            银行交易流水
            <div class="fb-row">
              <select class="fb-select" data-l="kind" style="width:auto">
                <option value="" ${kind === '' ? 'selected' : ''}>全部类型</option>
                <option value="exchange" ${kind === 'exchange' ? 'selected' : ''}>跨世界换汇</option>
                <option value="deposit_demand" ${kind === 'deposit_demand' ? 'selected' : ''}>活期存款</option>
                <option value="deposit_cd" ${kind === 'deposit_cd' ? 'selected' : ''}>定期开单</option>
                <option value="withdraw_demand" ${kind === 'withdraw_demand' ? 'selected' : ''}>活期提现</option>
                <option value="interest" ${kind === 'interest' ? 'selected' : ''}>活期结息</option>
                <option value="cd_mature" ${kind === 'cd_mature' ? 'selected' : ''}>定期到期</option>
                <option value="cd_break" ${kind === 'cd_break' ? 'selected' : ''}>定期提前支取</option>
              </select>
              <button class="fb-btn sm" data-l="refresh">刷新</button>
            </div>
          </h3>
          ${items.length ? `
            <table class="fb-table">
              <thead><tr><th>时间</th><th>类型</th><th>说明</th></tr></thead>
              <tbody>
                ${items.map((r) => `<tr><td>${esc(shortDate(r.ts))}</td><td><span class="fb-badge">${esc(r.kind)}</span></td><td>${esc(r.note || '')}</td></tr>`).join('')}
              </tbody>
            </table>
          ` : '<div class="meta">暂无流水记录。</div>'}
        </section>
      </div>
    `;
  }

  root.addEventListener('change', (ev) => {
    if (ev.target.matches?.('[data-l="kind"]')) {
      kind = ev.target.value;
      void refresh();
    }
  });
  root.addEventListener('click', (ev) => {
    if (ev.target.closest?.('[data-l="refresh"]')) void refresh();
  });

  void refresh();
  return () => {};
}

export default {
  panels: {
    overview: { mount: mountOverview },
    currencies: { mount: mountCurrencies },
    ledger: { mount: mountLedger },
  },
};
