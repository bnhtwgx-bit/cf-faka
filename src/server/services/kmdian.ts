import type { Platform } from "../platform";
import { notify } from "./notify";
import { getSettings, saveSettings } from "./settings";
import { now } from "./util";
import { fulfillInternal } from "./shop16688";
import {
  parseKmdianConfig, processKmdian, KmdianClient,
  type KmdianDeps, type KmdianRow, type KmdianStockState, type KmdianStore, type KmdianSummary,
} from "./kmdian-core";

/** 卡密小店接线层：配置在 settings（后台 → 卡密小店自动发货），默认关 + dry-run，密钥不进日志/通知。 */

const COLS = `trade_no, goods_no, product_id, quantity, buyer_input, internal_order_no,
  status, est_cost, actual_cost, delivery_content, error, created_at, updated_at`;

function makeStore(platform: Platform): KmdianStore {
  const db = platform.db;
  return {
    async getRow(tradeNo) {
      return (await db.first<KmdianRow>(`SELECT ${COLS} FROM kmdian_orders WHERE trade_no=?`, [tradeNo])) ?? null;
    },
    async insertRow(row) {
      const r = await db.run(
        `INSERT OR IGNORE INTO kmdian_orders (${COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [row.trade_no, row.goods_no, row.product_id, row.quantity, row.buyer_input, row.internal_order_no,
         row.status, row.est_cost, row.actual_cost, row.delivery_content, row.error, row.created_at, row.updated_at],
      );
      return r.changes === 1;
    },
    async updateRow(tradeNo, patch) {
      const keys = Object.keys(patch);
      if (!keys.length) return;
      await db.run(`UPDATE kmdian_orders SET ${keys.map((k) => `${k}=?`).join(",")} WHERE trade_no=?`,
        [...keys.map((k) => (patch as any)[k]), tradeNo]);
    },
    async updateRowIf(tradeNo, from, patch) {
      const keys = Object.keys(patch);
      const r = await db.run(
        `UPDATE kmdian_orders SET ${keys.map((k) => `${k}=?`).join(",")} WHERE trade_no=? AND status IN (${from.map(() => "?").join(",")})`,
        [...keys.map((k) => (patch as any)[k]), tradeNo, ...from],
      );
      return r.changes === 1;
    },
    async listInFlight(limit) {
      return db.all<KmdianRow>(
        `SELECT ${COLS} FROM kmdian_orders WHERE status IN ('purchasing','delivered_content') ORDER BY updated_at LIMIT ?`, [limit]);
    },
    async dailySpentCents(dayStartMs) {
      const r = await db.first<{ n: number }>(
        `SELECT COALESCE(SUM(MAX(est_cost, actual_cost)),0) AS n FROM kmdian_orders
         WHERE created_at>=? AND status IN ('purchasing','delivered_content','notified','needs_manual')`, [dayStartMs]);
      return r?.n ?? 0;
    },
    async createInternalOrder({ orderNo, productId, productName, optionId, quantity, buyerInput, tradeNo }) {
      const ts = now();
      await db.run(
        `INSERT OR IGNORE INTO orders
           (order_no, product_id, product_name, quantity, unit_price, total, contact, buyer_input,
            trade_no, status, options, created_at, paid_at, expires_at)
         VALUES (?,?,?,?,0,0,?,?,?,'paid',?,?,?,0)`,
        [orderNo, productId, productName, quantity, `kmdian:${tradeNo}`, buyerInput, tradeNo,
         optionId ? JSON.stringify({ single: { id: optionId }, addons: [] }) : "", ts, ts],
      );
    },
    async getStock(goodsNo) {
      return (await db.first<KmdianStockState>(`SELECT * FROM kmdian_stock_state WHERE goods_no=?`, [goodsNo])) ?? null;
    },
    async saveStock(state) {
      await db.run(
        `INSERT INTO kmdian_stock_state (goods_no, imported, sold, pending_content, updated_at) VALUES (?,?,?,?,?)
         ON CONFLICT(goods_no) DO UPDATE SET imported=excluded.imported, sold=excluded.sold,
           pending_content=excluded.pending_content, updated_at=excluded.updated_at`,
        [state.goods_no, state.imported, state.sold, state.pending_content, state.updated_at],
      );
    },
  };
}

function makeDeps(platform: Platform, client: KmdianClient): KmdianDeps {
  const db = platform.db;
  return {
    store: makeStore(platform),
    client,
    fulfill: (orderNo) => fulfillInternal(platform, orderNo),
    async estimateCost(productId, optionId, quantity) {
      const r = await db.first<{ cost: number }>(
        `SELECT MIN(b.cost) AS cost FROM upstream_bindings b JOIN upstream_sources src ON src.id=b.source_id
         WHERE b.product_id=? AND b.option_id=? AND b.enabled=1 AND b.available=1 AND b.stock<>0 AND src.enabled=1`,
        [productId, optionId],
      );
      return r?.cost ? r.cost * quantity : null;
    },
    async productInfo(productId) {
      const p = await db.first<any>(`SELECT name, input_label, delivery_type FROM products WHERE id=?`, [productId]);
      return p ? { name: p.name, inputLabel: p.input_label || "", deliveryType: p.delivery_type } : null;
    },
    notify(kind, row, detail) {
      notify(platform, kind === "delivered" || kind === "manual_order" ? "order_paid" : kind === "needs_manual" || kind === "warning" ? "upstream_failed" : "manual_pending", {
        product_id: row.product_id || undefined,
        title: kind === "delivered" ? "卡密小店订单已采购，待 QQ 发货"
          : kind === "manual_order" ? "卡密小店新订单需人工处理"
          : kind === "warning" ? "卡密小店订单实际成本超差价护栏"
          : kind === "needs_manual" ? "卡密小店订单需要人工处理" : "卡密小店订单已挂起",
        lines: [
          ["卡密小店订单", row.trade_no],
          ["商品货号", row.goods_no],
          ["数量", String(row.quantity)],
          ["预估成本", `¥${(row.est_cost / 100).toFixed(2)}`],
          ...(row.actual_cost ? [["实际成本", `¥${(row.actual_cost / 100).toFixed(2)}`] as [string, string]] : []),
          ["说明", detail],
        ],
        link: row.internal_order_no ? `/admin/orders?keyword=${row.internal_order_no}` : "/admin/settings",
      });
    },
    log: (msg) => console.log(msg),
  };
}

async function recordLastPoll(platform: Platform, data: Record<string, unknown>) {
  await saveSettings(platform.db, { kmdian_last_poll: JSON.stringify({ at: Date.now(), ...data }) }).catch(() => {});
}

export async function pollKmdian(platform: Platform): Promise<KmdianSummary | null> {
  const s = await getSettings(platform.db);
  const { config, errors } = parseKmdianConfig(s as unknown as Record<string, string>);
  if (!config.enabled) { await recordLastPoll(platform, { enabled: false }); return null; }
  if (errors.length) {
    console.error("卡密小店自动发货配置错误，已拒绝运行：", errors.join("；"));
    await recordLastPoll(platform, { enabled: true, configErrors: errors });
    return null;
  }
  const client = new KmdianClient(config.apiKey, undefined, config.apiBase);
  const summary = await processKmdian(config, makeDeps(platform, client));
  if (summary.errors.length) console.error("卡密小店轮询错误：", summary.errors.join("；"));
  await recordLastPoll(platform, { enabled: true, dryRun: config.dryRun, ...summary });
  return summary;
}

export async function kmdianDiagnostic(platform: Platform) {
  const s = await getSettings(platform.db);
  const { config, errors } = parseKmdianConfig(s as unknown as Record<string, string>);
  let lastPoll: unknown = null;
  try { lastPoll = JSON.parse((s as any).kmdian_last_poll || "null"); } catch { /* ignore */ }
  const rows = await platform.db.all(
    `SELECT trade_no, goods_no, product_id, quantity, internal_order_no, status, est_cost, actual_cost, error, created_at, updated_at
     FROM kmdian_orders ORDER BY updated_at DESC LIMIT 20`,
  ).catch(() => []);
  const stock = await platform.db.all(
    `SELECT goods_no, imported, sold, (pending_content<>'') AS has_pending, updated_at FROM kmdian_stock_state`,
  ).catch(() => []);
  return {
    enabled: config.enabled, dryRun: config.dryRun, apiKeySet: !!config.apiKey,
    mappingCount: Object.keys(config.mapping).length,
    modes: Object.fromEntries(Object.entries(config.mapping).map(([g, m]) => [g, m.mode])),
    configErrors: errors, lastPoll, rows, stock,
  };
}
