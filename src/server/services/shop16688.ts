import type { Platform } from "../platform";
import { fulfillParts } from "./fulfill";
import { notify } from "./notify";
import { getSettings, saveSettings } from "./settings";
import { now } from "./util";
import {
  parseShop16688Config, processShop16688, Shop16688Client,
  type FulfillOutcome, type Shop16688Deps, type Shop16688Row, type Shop16688Store, type Shop16688Summary,
} from "./shop16688-core";

/**
 * 16688 自动发货接线层：把核心状态机接到本站 DB / 上游采购 / 通知。
 * 配置在 settings（后台系统设置 → 16688 自动发货），默认关闭 + 默认 dry-run。
 * 密钥只存在 settings 表，绝不写日志、不进通知。
 */

const COLS = `trade_no, goods_no, product_id, option_id, quantity, buyer_input, internal_order_no,
  status, est_cost, actual_cost, delivery_content, card_added, error, created_at, updated_at`;

function makeStore(platform: Platform): Shop16688Store {
  const db = platform.db;
  return {
    async getRow(tradeNo) {
      return (await db.first<Shop16688Row>(`SELECT ${COLS} FROM shop16688_orders WHERE trade_no=?`, [tradeNo])) ?? null;
    },
    async insertRow(row) {
      const r = await db.run(
        `INSERT OR IGNORE INTO shop16688_orders (${COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [row.trade_no, row.goods_no, row.product_id, row.option_id, row.quantity, row.buyer_input,
         row.internal_order_no, row.status, row.est_cost, row.actual_cost, row.delivery_content,
         row.card_added, row.error, row.created_at, row.updated_at],
      );
      return r.changes === 1;
    },
    async updateRow(tradeNo, patch) {
      const keys = Object.keys(patch);
      if (!keys.length) return;
      await db.run(
        `UPDATE shop16688_orders SET ${keys.map((k) => `${k}=?`).join(",")} WHERE trade_no=?`,
        [...keys.map((k) => (patch as any)[k]), tradeNo],
      );
    },
    async updateRowIf(tradeNo, from, patch) {
      const keys = Object.keys(patch);
      const r = await db.run(
        `UPDATE shop16688_orders SET ${keys.map((k) => `${k}=?`).join(",")}
         WHERE trade_no=? AND status IN (${from.map(() => "?").join(",")})`,
        [...keys.map((k) => (patch as any)[k]), tradeNo, ...from],
      );
      return r.changes === 1;
    },
    async listInFlight(limit) {
      return db.all<Shop16688Row>(
        `SELECT ${COLS} FROM shop16688_orders WHERE status IN ('purchasing','delivered_content') ORDER BY updated_at LIMIT ?`,
        [limit],
      );
    },
    async dailySpentCents(dayStartMs) {
      const r = await db.first<{ n: number }>(
        `SELECT COALESCE(SUM(MAX(est_cost, actual_cost)),0) AS n FROM shop16688_orders
         WHERE created_at>=? AND status IN ('purchasing','delivered_content','delivered','needs_manual')`,
        [dayStartMs],
      );
      return r?.n ?? 0;
    },
    async createInternalOrder({ orderNo, productId, productName, optionId, quantity, buyerInput, tradeNo }) {
      const ts = now();
      await db.run(
        `INSERT OR IGNORE INTO orders
           (order_no, product_id, product_name, quantity, unit_price, total, contact, buyer_input,
            trade_no, status, options, created_at, paid_at, expires_at)
         VALUES (?,?,?,?,0,0,?,?,?,'paid',?,?,?,0)`,
        [orderNo, productId, productName, quantity, `16688:${tradeNo}`, buyerInput, tradeNo,
         optionId ? JSON.stringify({ single: { id: optionId }, addons: [] }) : "", ts, ts],
      );
    },
  };
}

/** 复用现有上游采购履约内部订单；只查询/推进，同一内部订单不会重复下单 */
export async function fulfillInternal(platform: Platform, internalOrderNo: string): Promise<FulfillOutcome> {
  const db = platform.db;
  const order = await db.first<any>(`SELECT * FROM orders WHERE order_no=?`, [internalOrderNo]);
  if (!order) return { state: "failed", content: "", costCents: 0, error: "内部订单不存在" };
  if (order.status === "delivered") {
    const c = await db.first<{ n: number }>(`SELECT COALESCE(SUM(cost),0) AS n FROM order_parts WHERE order_id=?`, [order.id]);
    return { state: "delivered", content: order.delivery || "", costCents: c?.n ?? 0, error: "" };
  }
  const product = await db.first<any>(`SELECT * FROM products WHERE id=?`, [order.product_id]);
  await fulfillParts(platform, order, product, "");
  const after = await db.first<any>(`SELECT * FROM orders WHERE id=?`, [order.id]);
  const parts = await db.all<any>(`SELECT status, error, cost FROM order_parts WHERE order_id=?`, [order.id]);
  const cost = parts.reduce((a, p) => a + (p.cost || 0), 0);
  if (after.status === "delivered") return { state: "delivered", content: after.delivery || "", costCents: cost, error: "" };
  if (parts.length && parts.every((p) => p.status === "delivered" || p.status === "failed") && parts.some((p) => p.status === "failed"))
    return { state: "failed", content: "", costCents: cost, error: parts.filter((p) => p.status === "failed").map((p) => p.error).join("；") || "上游采购失败" };
  return { state: "pending", content: "", costCents: cost, error: after.remark || "上游处理中" };
}

/** 定时任务入口（Worker cron / Node setInterval 调用）；未开启时直接返回 */
async function recordLastPoll(platform: Platform, data: Record<string, unknown>) {
  await saveSettings(platform.db, { shop16688_last_poll: JSON.stringify({ at: Date.now(), ...data }) }).catch(() => {});
}

function makeClient(config: ReturnType<typeof parseShop16688Config>["config"]) {
  return new Shop16688Client({ appId: config.appId, secret: config.secret }, undefined, config.apiBase || undefined);
}

function makeDeps(platform: Platform, config: ReturnType<typeof parseShop16688Config>["config"], client: Shop16688Client): Shop16688Deps {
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
      notify(platform, kind === "delivered" ? "order_paid" : kind === "needs_manual" || kind === "warning" ? "upstream_failed" : "manual_pending", {
        product_id: row.product_id || undefined,
        title: kind === "delivered" ? "16688 订单已自动发货" : kind === "warning" ? "16688 订单实际成本超差价护栏" : kind === "needs_manual" ? "16688 订单需要人工处理" : "16688 订单已挂起",
        lines: [
          ["16688 订单", row.trade_no],
          ["16688 商品", row.goods_no],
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

export async function pollShop16688(platform: Platform): Promise<Shop16688Summary | null> {
  const s = await getSettings(platform.db);
  const { config, errors } = parseShop16688Config(s as unknown as Record<string, string>);
  if (!config.enabled) { await recordLastPoll(platform, { enabled: false }); return null; }
  if (errors.length) {
    console.error("16688 自动发货配置错误，已拒绝运行：", errors.join("；"));
    await recordLastPoll(platform, { enabled: true, configErrors: errors });
    return null;
  }
  const summary = await processShop16688(config, makeDeps(platform, config, makeClient(config)));
  if (summary.errors.length) console.error("16688 轮询错误：", summary.errors.join("；"));
  await recordLastPoll(platform, { enabled: true, dryRun: config.dryRun, ...summary });
  return summary;
}

/**
 * 探针：order/info + order/list(trade_no) 直查单号（list 返回空时定位参数/权限问题）。
 * processIt=true 且查到单时，把该单喂给状态机补采（幂等表防重复采购，护栏照常）。
 * 返回摘要不含买家输入原文与交付内容。
 */
export async function probeShop16688(platform: Platform, tradeNo: string, processIt: boolean) {
  const s = await getSettings(platform.db);
  const { config, errors } = parseShop16688Config(s as unknown as Record<string, string>);
  if (!config.appId || !config.secret) return { ok: false, error: "未填写 app_id / secret", configErrors: errors };
  const client = makeClient(config);
  const probe = await client.probeOrder(tradeNo);
  let summary: Shop16688Summary | null = null;
  if (processIt && probe.order && config.enabled && !errors.length) {
    const deps = makeDeps(platform, config, client);
    // 只把列表换成探针查到的这一单，其余（info/deliver/addCard）仍走真实 client
    deps.client = {
      lastListSummary: { probe: tradeNo },
      listOrders: async () => [probe.order!],
      orderInfo: (t) => client.orderInfo(t),
      deliver: (t) => client.deliver(t),
      addCard: (g, content) => client.addCard(g, content),
    };
    summary = await processShop16688(config, deps);
    await recordLastPoll(platform, { enabled: true, dryRun: config.dryRun, probe: tradeNo, ...summary });
  }
  const { order, ...rest } = probe;
  return {
    ok: true, ...rest,
    parsed: order ? { tradeNo: order.tradeNo, goodsNo: order.goodsNo, quantity: order.quantity, statusText: order.statusText, createdAt: order.createdAt, hasBuyerInput: !!order.buyerInput } : null,
    processed: !!summary, summary,
  };
}

/** 后台诊断：配置状态（无密钥）+ 最近轮询摘要 + 最近处理行（不含交付内容/买家输入） */
export async function shop16688Diagnostic(platform: Platform) {
  const s = await getSettings(platform.db);
  const { config, errors } = parseShop16688Config(s as unknown as Record<string, string>);
  let lastPoll: unknown = null;
  try { lastPoll = JSON.parse((s as any).shop16688_last_poll || "null"); } catch { /* ignore */ }
  const rows = await platform.db.all(
    `SELECT trade_no, goods_no, product_id, quantity, internal_order_no, status, est_cost, actual_cost, error, created_at, updated_at
     FROM shop16688_orders ORDER BY updated_at DESC LIMIT 20`,
  ).catch(() => []);
  return {
    enabled: config.enabled, dryRun: config.dryRun, appIdSet: !!config.appId, secretSet: !!config.secret,
    mappingCount: Object.keys(config.mapping).length, pendingStatus: config.pendingStatus,
    apiBase: config.apiBase ? (() => { try { return new URL(config.apiBase).host + "（relay）"; } catch { return "已设置"; } })() : "直连16688",
    configErrors: errors, lastPoll, rows,
  };
}
