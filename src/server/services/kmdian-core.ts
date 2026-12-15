/**
 * 卡密小店（kmdian.com）自动发货核心逻辑（纯逻辑 + 依赖注入，接线见 kmdian.ts）。
 *
 * API（2026-12-15 店主中心文档核查）：前缀 https://www.kmdian.com/api/v1/mapi，
 * 鉴权头 X-Api-Key: {app_id}.{secret}，限流 60 次/分钟。
 * 用到：GET /orders?paid_only=1 轮询已支付订单；
 *       POST /products/{goodsNo}/cards 导入卡密库存（平台自动发货）。
 * 无发货接口、无回调——这是平台能力边界，决定了三种模式：
 *
 * - stock（真自动）：预置卡密库存，买家付款平台秒发；本模块按目标库存自动补货
 *   （内部采购 → 导入卡密）。适用 Muse 成品号 / Codex 卡密等可囤货品。
 *   注意：卡密导入是给未来订单的库存，对已支付订单无用。
 * - semi（半自动）：已支付订单自动采购（复用 fulfillParts + 差价护栏 + 幂等），
 *   交付内容存本站后台并通知店主，店主经 QQ 发给买家（固定内容商品买家付款后
 *   已看到联系客服说明）。适用邀请助力 / 直充 / 成品现采。
 * - manual（只通知）：不采购，只通知店主人工处理。适用学生认证等需沟通的品。
 *
 * 幂等：kmdian_orders 以订单号主键，采购前落库占位；补货以
 * kmdian_stock_state 记录已导入/已售出计数，导入结果不确定时停下转人工绝不重导。
 * 默认关闭 + 默认 dry-run；密钥只存 settings，不进日志/通知。
 */
// 护栏/日界与 shop16688-core 同规则（本地复制，避免核心文件互相 import 影响单测直跑）
export interface FulfillOutcome { state: "delivered" | "pending" | "failed"; content: string; costCents: number; error: string }
export function shanghaiDayStart(nowMs: number): number {
  const shifted = new Date(nowMs + 8 * 3600_000);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 8 * 3600_000;
}
export function guardCheck(input: {
  estCostCents: number | null; maxCostCents: number; dailyCapCents: number; dailySpentCents: number;
  saleTotalCents?: number | null; minMarginPercent?: number;
}): { ok: true } | { ok: false; reason: string; retryLater: boolean } {
  if (input.estCostCents === null || input.estCostCents <= 0)
    return { ok: false, reason: "无法预估采购成本（无可用货源绑定或进价为 0），转人工", retryLater: false };
  if (input.estCostCents > input.maxCostCents)
    return { ok: false, reason: `预估成本 ¥${(input.estCostCents / 100).toFixed(2)} 超过单笔上限 ¥${(input.maxCostCents / 100).toFixed(2)}，转人工`, retryLater: false };
  if (input.dailySpentCents + input.estCostCents > input.dailyCapCents)
    return { ok: false, reason: `今日已采购 ¥${(input.dailySpentCents / 100).toFixed(2)}，加上本单超过每日上限 ¥${(input.dailyCapCents / 100).toFixed(2)}，明日再试`, retryLater: true };
  const margin = input.minMarginPercent ?? 10;
  if (!input.saleTotalCents || input.saleTotalCents <= 0)
    return { ok: false, reason: "映射未配置 sale_price_cents（售价，分/件），无法校验差价，已挂起，请补配置后重试", retryLater: false };
  const ceiling = Math.floor((input.saleTotalCents * (100 - margin)) / 100);
  if (input.estCostCents > ceiling)
    return { ok: false, reason: `差价不足：预估进价 ¥${(input.estCostCents / 100).toFixed(2)}，售价 ¥${(input.saleTotalCents / 100).toFixed(2)}，最小毛利率 ${margin}% 要求进价 ≤ ¥${(ceiling / 100).toFixed(2)}，已挂起不采购`, retryLater: false };
  return { ok: true };
}

export type KmdianMode = "stock" | "semi" | "manual";

export interface KmdianMapping {
  productId: number;
  optionId: number;
  mode: KmdianMode;
  /** stock 模式目标库存（张），默认 3 */
  targetStock?: number;
  maxCostCents?: number;
  /** 卡密小店售价（分/件）；差价护栏用，缺失 = fail-closed 不采购 */
  salePriceCents?: number;
}

export interface KmdianConfig {
  enabled: boolean;
  dryRun: boolean;
  /** 完整 X-Api-Key 值（{app_id}.{secret}），后台对后台填入 */
  apiKey: string;
  mapping: Record<string, KmdianMapping>;
  maxCostCents: number;
  dailyCapCents: number;
  minMarginPercent: number;
  apiBase: string;
}

const toInt = (v: unknown, def = 0) => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : def;
};

export function parseKmdianConfig(s: Record<string, string>): { config: KmdianConfig; errors: string[] } {
  const errors: string[] = [];
  const mapping: Record<string, KmdianMapping> = {};
  const raw = (s.kmdian_mapping || "").trim();
  if (raw) {
    try {
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("映射必须是 JSON 对象");
      for (const [goodsNo, v] of Object.entries<any>(obj)) {
        const mode: KmdianMode = v?.mode === "stock" || v?.mode === "manual" ? v.mode : "semi";
        const productId = toInt(v?.product_id ?? v?.productId);
        if (!goodsNo) { errors.push("映射存在空货号"); continue; }
        if (mode !== "manual" && productId <= 0) { errors.push(`映射 ${goodsNo} 缺少有效的 product_id`); continue; }
        const max = toInt(v?.max_cost_cents ?? v?.maxCostCents);
        const sale = toInt(v?.sale_price_cents ?? v?.salePriceCents);
        const target = toInt(v?.target_stock ?? v?.targetStock);
        mapping[goodsNo] = {
          productId, optionId: Math.max(0, toInt(v?.option_id ?? v?.optionId)), mode,
          ...(target > 0 ? { targetStock: target } : {}),
          ...(max > 0 ? { maxCostCents: max } : {}),
          ...(sale > 0 ? { salePriceCents: sale } : {}),
        };
      }
    } catch (e: any) {
      errors.push(`kmdian_mapping 不是合法 JSON：${e?.message || e}`);
    }
  }
  const config: KmdianConfig = {
    enabled: s.kmdian_enabled === "1",
    dryRun: s.kmdian_dry_run !== "0",
    apiKey: (s.kmdian_api_key || "").trim(),
    mapping,
    maxCostCents: toInt(s.kmdian_max_cost_cents, 20000),
    dailyCapCents: toInt(s.kmdian_daily_cap_cents, 50000),
    apiBase: (s.kmdian_api_base || "").trim().replace(/\/+$/, "") || "https://www.kmdian.com/api/v1/mapi",
    minMarginPercent: (() => {
      const n = parseFloat(String(s.kmdian_min_margin_percent ?? "").trim());
      return Number.isFinite(n) ? n : 10;
    })(),
  };
  if (config.enabled) {
    if (!config.apiKey || !config.apiKey.includes(".")) errors.push("已开启但未填写 kmdian_api_key（格式 {app_id}.{secret}）");
    if (!Object.keys(mapping).length) errors.push("已开启但映射表为空");
    if (config.maxCostCents <= 0) errors.push("单笔成本上限必须大于 0");
    if (config.dailyCapCents <= 0) errors.push("每日采购上限必须大于 0");
    if (!/^https:\/\/[^\s]+$/.test(config.apiBase)) errors.push("kmdian_api_base 须为 https:// 开头的地址");
    if (!(config.minMarginPercent >= 0 && config.minMarginPercent < 100)) errors.push("最小毛利率须在 0（含）到 100（不含）之间");
  }
  return { config, errors };
}

/* ------------------------------ API 客户端 ------------------------------ */

export class KmdianApiError extends Error {
  uncertain: boolean;
  constructor(message: string, uncertain: boolean) { super(message); this.uncertain = uncertain; }
}

export interface KmdianOrder {
  tradeNo: string;
  goodsNo: string;
  quantity: number;
  buyerInput: string;
  buyerContact: string;
  title: string;
  createdAt: number;
  raw: Record<string, any>;
}

const pick = (o: Record<string, any>, keys: string[]) => {
  for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== "") return o[k];
  return undefined;
};

function parseTimeMs(v: unknown): number {
  if (v === undefined || v === null || v === "") return 0;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(String(v).replace(" ", "T"));
  return Number.isFinite(t) ? t : 0;
}

export function parseKmdianOrder(o: Record<string, any>): KmdianOrder | null {
  if (!o || typeof o !== "object") return null;
  const tradeNo = String(pick(o, ["order_no", "orderNo", "trade_no", "id", "no"]) ?? "").trim();
  if (!tradeNo) return null;
  const product = (o.product && typeof o.product === "object" ? o.product : {}) as Record<string, any>;
  return {
    tradeNo,
    goodsNo: String(pick(o, ["goods_no", "goodsNo", "product_no", "sku"]) ?? pick(product, ["goods_no", "goodsNo", "no", "id"]) ?? "").trim(),
    quantity: Math.max(1, toInt(pick(o, ["quantity", "num", "count", "buy_num"]), 1)),
    buyerInput: String(pick(o, ["buyer_input", "remark", "buyer_remark", "message", "input", "note", "extra"]) ?? "").trim(),
    buyerContact: String(pick(o, ["buyer_contact", "contact", "email", "buyer_email"]) ?? ""),
    title: String(pick(o, ["title", "product_name", "goods_name"]) ?? pick(product, ["title", "name"]) ?? ""),
    createdAt: parseTimeMs(pick(o, ["paid_at", "pay_time", "created_at", "create_time"])),
    raw: o,
  };
}

function findArray(data: any, depth = 0): any[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object" || depth > 3) return [];
  for (const k of ["list", "rows", "items", "orders", "records", "data", "result"]) {
    const v = data[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") { const r = findArray(v, depth + 1); if (r.length) return r; }
  }
  return [];
}
export function extractKmdianOrders(data: unknown): KmdianOrder[] {
  return findArray(data).map(parseKmdianOrder).filter((x): x is KmdianOrder => !!x);
}

export interface KmdianClientLike {
  listPaidOrders(): Promise<KmdianOrder[]>;
  addCards(goodsNo: string, cards: string[]): Promise<void>;
  /** 平台该商品可用卡密数（批次 available_count 合计）；查不到抛错 */
  availableCards?(goodsNo: string): Promise<number>;
}

export class KmdianClient implements KmdianClientLike {
  private apiKey: string;
  private fetchFn: typeof fetch;
  private base: string;
  constructor(apiKey: string, fetchFn: typeof fetch = (input, init) => fetch(input, init), base = "https://www.kmdian.com/api/v1/mapi") {
    this.apiKey = apiKey;
    this.fetchFn = fetchFn.bind(globalThis);
    this.base = base.replace(/\/+$/, "");
  }

  private async call(path: string, init: RequestInit = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}${path}`, {
        ...init,
        headers: { "x-api-key": this.apiKey, "content-type": "application/json", "user-agent": "cf-faka/1.0", accept: "application/json", ...(init.headers || {}) },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e: any) {
      throw new KmdianApiError(`卡密小店请求失败（${path}）：${e?.name || "network error"}`, true);
    }
    const text = await res.text().catch(() => "");
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    if (!res.ok) throw new KmdianApiError(`卡密小店 HTTP ${res.status}（${path}）${json?.message || json?.msg ? `：${json.message || json.msg}` : ""}`, res.status >= 500);
    if (json && typeof json === "object" && json.success === false)
      throw new KmdianApiError(`卡密小店接口报错（${path}）：${json.message || json.msg || "未知错误"}`, false);
    return json?.data ?? json;
  }

  async listPaidOrders(): Promise<KmdianOrder[]> {
    const byTrade = new Map<string, KmdianOrder>();
    for (let page = 1; page <= 5; page++) {
      const data = await this.call(`/orders?paid_only=1&page=${page}&page_size=100`);
      const batch = extractKmdianOrders(data);
      for (const o of batch) if (!byTrade.has(o.tradeNo)) byTrade.set(o.tradeNo, o);
      if (batch.length < 100) break;
    }
    return [...byTrade.values()];
  }

  async addCards(goodsNo: string, cards: string[]): Promise<void> {
    await this.call(`/products/${encodeURIComponent(goodsNo)}/cards`, {
      method: "POST",
      body: JSON.stringify({ cards }),
    });
  }

  async availableCards(goodsNo: string): Promise<number> {
    const data: any = await this.call(`/card-batches?goods_no=${encodeURIComponent(goodsNo)}&page=1&page_size=100`);
    const rows = findArray(data);
    return rows.reduce((n, r) => n + Math.max(0, toInt(r?.available_count ?? r?.available)), 0);
  }
}

/* ------------------------------ 状态机 ------------------------------ */

export type KmdianRowStatus = "seen" | "parked" | "purchasing" | "delivered_content" | "notified" | "needs_manual" | "stock_sale";

export interface KmdianRow {
  trade_no: string;
  goods_no: string;
  product_id: number;
  quantity: number;
  buyer_input: string;
  internal_order_no: string;
  status: KmdianRowStatus;
  est_cost: number;
  actual_cost: number;
  delivery_content: string;
  error: string;
  created_at: number;
  updated_at: number;
}

export interface KmdianStockState { goods_no: string; imported: number; sold: number; pending_content: string; updated_at: number }

export interface KmdianStore {
  getRow(tradeNo: string): Promise<KmdianRow | null>;
  insertRow(row: KmdianRow): Promise<boolean>;
  updateRow(tradeNo: string, patch: Partial<KmdianRow>): Promise<void>;
  updateRowIf(tradeNo: string, from: KmdianRowStatus[], patch: Partial<KmdianRow>): Promise<boolean>;
  listInFlight(limit: number): Promise<KmdianRow[]>;
  dailySpentCents(dayStartMs: number): Promise<number>;
  createInternalOrder(input: { orderNo: string; productId: number; productName: string; optionId: number; quantity: number; buyerInput: string; tradeNo: string }): Promise<void>;
  getStock(goodsNo: string): Promise<KmdianStockState | null>;
  saveStock(state: KmdianStockState): Promise<void>;
}

export interface KmdianDeps {
  store: KmdianStore;
  client: KmdianClientLike;
  fulfill: (internalOrderNo: string) => Promise<FulfillOutcome>;
  estimateCost: (productId: number, optionId: number, quantity: number) => Promise<number | null>;
  productInfo: (productId: number) => Promise<{ name: string; inputLabel: string; deliveryType: string } | null>;
  notify: (kind: "parked" | "needs_manual" | "delivered" | "warning" | "manual_order", row: KmdianRow, detail: string) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface KmdianSummary {
  listed: number; scanned: number; delivered: number; purchasing: number; parked: number; skipped: number;
  restocked: number; errors: string[];
}

export function kmdianInternalOrderNo(tradeNo: string): string {
  let h = 0x811c9dc5;
  for (const ch of tradeNo) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  const clean = tradeNo.replace(/[^A-Za-z0-9]/g, "").slice(-16);
  return `KM${clean}${h.toString(16).padStart(8, "0")}`.slice(0, 32);
}

/** 把上游交付内容拆成卡密数组：优先按空行分段，其次整段一张 */
export function splitCards(content: string, quantity: number): string[] {
  const text = String(content || "").trim();
  if (!text) return [];
  const blocks = text.split(/\n\s*\n/).map((x) => x.trim()).filter(Boolean);
  if (blocks.length >= quantity) return blocks.slice(0, quantity);
  if (quantity === 1) return [text];
  const lines = text.split("\n").map((x) => x.trim()).filter(Boolean);
  if (lines.length >= quantity) return lines.slice(0, quantity);
  return blocks.length ? blocks : [text];
}

export async function processKmdian(cfg: KmdianConfig, deps: KmdianDeps): Promise<KmdianSummary> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const sum: KmdianSummary = { listed: 0, scanned: 0, delivered: 0, purchasing: 0, parked: 0, skipped: 0, restocked: 0, errors: [] };
  if (!cfg.enabled) return sum;

  const newRow = (o: KmdianOrder, mapping?: KmdianMapping): KmdianRow => ({
    trade_no: o.tradeNo, goods_no: o.goodsNo, product_id: mapping?.productId ?? 0,
    quantity: o.quantity, buyer_input: o.buyerInput, internal_order_no: kmdianInternalOrderNo(o.tradeNo),
    status: "seen", est_cost: 0, actual_cost: 0, delivery_content: "", error: "", created_at: now(), updated_at: now(),
  });

  /** semi 模式：采购 → 内容存后台 → 通知店主 QQ 发货 */
  const handleSemi = async (o: KmdianOrder, mapping: KmdianMapping) => {
    sum.scanned++;
    let row = await deps.store.getRow(o.tradeNo);
    if (row && ["notified", "needs_manual", "stock_sale"].includes(row.status)) { sum.skipped++; return; }

    if (!row || row.status === "seen" || row.status === "parked") {
      const base = row ?? newRow(o, mapping);
      const park = async (reason: string) => {
        if (!row) await deps.store.insertRow({ ...base, status: cfg.dryRun ? "seen" : "parked", error: reason, updated_at: now() });
        else await deps.store.updateRow(o.tradeNo, { status: cfg.dryRun ? "seen" : "parked", error: reason, updated_at: now() });
        sum.parked++;
        if (!cfg.dryRun && (!row || row.error !== reason)) deps.notify("parked", { ...base, status: "parked", error: reason }, reason);
        log(`卡密小店订单 ${o.tradeNo} 挂起：${reason}`);
      };
      const product = await deps.productInfo(mapping.productId);
      if (!product) return park(`映射的本站商品 ${mapping.productId} 不存在`);
      if (product.deliveryType === "manual") return park(`本站商品 ${mapping.productId} 是人工发货，无法自动采购`);
      const buyerInput = o.buyerInput || base.buyer_input;
      if (product.inputLabel && !buyerInput)
        return park(`商品需要买家输入「${product.inputLabel}」，订单里没解析到（买家可能还没联系客服），转人工`);
      const est = await deps.estimateCost(mapping.productId, mapping.optionId, o.quantity);
      const spent = await deps.store.dailySpentCents(shanghaiDayStart(now()));
      const guard = guardCheck({
        estCostCents: est, maxCostCents: mapping.maxCostCents ?? cfg.maxCostCents,
        dailyCapCents: cfg.dailyCapCents, dailySpentCents: spent,
        saleTotalCents: mapping.salePriceCents ? mapping.salePriceCents * o.quantity : null,
        minMarginPercent: cfg.minMarginPercent,
      });
      if (!guard.ok) return park(guard.reason);
      if (cfg.dryRun) {
        if (!row) await deps.store.insertRow({ ...base, buyer_input: buyerInput, est_cost: est!, error: "dry-run：未采购", updated_at: now() });
        else await deps.store.updateRow(o.tradeNo, { buyer_input: buyerInput, est_cost: est!, error: "dry-run：未采购", updated_at: now() });
        sum.skipped++;
        return;
      }
      const claim: Partial<KmdianRow> = {
        goods_no: o.goodsNo, product_id: mapping.productId, quantity: o.quantity,
        buyer_input: buyerInput, est_cost: est!, status: "purchasing", error: "", updated_at: now(),
      };
      const claimed = row
        ? await deps.store.updateRowIf(o.tradeNo, ["seen", "parked"], claim)
        : await deps.store.insertRow({ ...base, ...claim } as KmdianRow);
      if (!claimed) { sum.skipped++; return; }
      row = { ...base, ...claim } as KmdianRow;
      await deps.store.createInternalOrder({
        orderNo: row.internal_order_no, productId: mapping.productId,
        productName: `[卡密小店] ${product.name}`, optionId: mapping.optionId,
        quantity: o.quantity, buyerInput, tradeNo: o.tradeNo,
      });
    }

    if (!row) { sum.skipped++; return; }
    if (row.status === "purchasing") {
      const out = await deps.fulfill(row.internal_order_no);
      if (out.state === "pending") {
        await deps.store.updateRow(row.trade_no, { error: out.error || "上游处理中", updated_at: now() });
        sum.purchasing++;
        return;
      }
      if (out.state === "failed") {
        const error = out.error || "上游采购失败";
        await deps.store.updateRow(row.trade_no, { status: "needs_manual", error, updated_at: now() });
        deps.notify("needs_manual", { ...row, status: "needs_manual", error }, error);
        sum.parked++;
        return;
      }
      row = { ...row, status: "delivered_content", delivery_content: out.content, actual_cost: out.costCents || row.est_cost, error: "" };
      if (mapping.salePriceCents && row.actual_cost > 0) {
        const ceiling = Math.floor((mapping.salePriceCents * row.quantity * (100 - cfg.minMarginPercent)) / 100);
        if (row.actual_cost > ceiling)
          deps.notify("warning", row, `实际采购成本 ¥${(row.actual_cost / 100).toFixed(2)} 超过差价护栏线 ¥${(ceiling / 100).toFixed(2)}，货已采购无法退回，请核对进价`);
      }
      await deps.store.updateRow(row.trade_no, {
        status: "delivered_content", delivery_content: out.content, actual_cost: row.actual_cost, error: "", updated_at: now(),
      });
    }
    if (row.status === "delivered_content") {
      // 平台无发货接口：内容在本站后台，通知店主经 QQ 发给买家
      await deps.store.updateRow(row.trade_no, { status: "notified", updated_at: now() });
      sum.delivered++;
      deps.notify("delivered", { ...row, status: "notified" }, "已自动采购，交付内容在本站后台订单里，请经 QQ 发给买家");
    }
  };

  /** stock 模式补货：本地计数 imported-sold < target 时采购差额并导入卡密 */
  const restock = async (goodsNo: string, mapping: KmdianMapping) => {
    const target = mapping.targetStock ?? 3;
    const state = (await deps.store.getStock(goodsNo)) ?? { goods_no: goodsNo, imported: 0, sold: 0, pending_content: "", updated_at: now() };
    // 已采购未导入的内容：确定性拒绝（HTTP 4xx，如商品非卡密发货）可安全重导，
    // 重导前查平台可用库存=0 确认未导入；不确定失败（超时/5xx）仍转人工绝不重导。
    if (state.pending_content) {
      const tradeNo0 = `RESTOCK-${goodsNo}-${state.imported}`;
      const stuck = await deps.store.getRow(tradeNo0);
      const definite = !!stuck && /HTTP 4\d\d|导入被拒可重试/.test(stuck.error || "");
      if (!definite || cfg.dryRun) { log(`卡密小店 ${goodsNo} 有待确认导入内容，跳过补货`); return; }
      let avail: number | null = null;
      try { avail = deps.client.availableCards ? await deps.client.availableCards(goodsNo) : null; } catch { avail = null; }
      if (avail === null || avail > 0) { log(`卡密小店 ${goodsNo} 平台库存核查=${avail}，不重导转人工`); return; }
      const cards0 = splitCards(state.pending_content, stuck!.quantity || 1);
      try {
        await deps.client.addCards(goodsNo, cards0);
      } catch (e: any) {
        const unc = e instanceof KmdianApiError ? e.uncertain : true;
        await deps.store.updateRow(tradeNo0, { status: unc ? "needs_manual" : "purchasing", error: unc ? `卡密导入结果不确定，禁止自动重导：${e?.message || e}` : `导入被拒可重试：${e?.message || e}`, updated_at: now() });
        return;
      }
      await deps.store.saveStock({ ...state, imported: state.imported + cards0.length, pending_content: "", updated_at: now() });
      await deps.store.updateRow(tradeNo0, { status: "notified", error: "", updated_at: now() });
      sum.restocked += cards0.length;
      log(`卡密小店 ${goodsNo} 已重导已采购卡密 ${cards0.length} 张（未重复采购）`);
      return;
    }
    const onHand = state.imported - state.sold;
    const need = Math.min(target - onHand, 3); // 单批上限3件，防大额一次买满超钱包
    if (need <= 0) return;
    const product = await deps.productInfo(mapping.productId);
    if (!product || product.deliveryType === "manual") { log(`卡密小店 ${goodsNo} 补货跳过：本站商品不可自动采购`); return; }
    if (product.inputLabel) { log(`卡密小店 ${goodsNo} 补货跳过：商品需要买家输入，不能囤卡`); return; }
    const est = await deps.estimateCost(mapping.productId, mapping.optionId, need);
    const spent = await deps.store.dailySpentCents(shanghaiDayStart(now()));
    const guard = guardCheck({
      estCostCents: est, maxCostCents: mapping.maxCostCents ?? cfg.maxCostCents,
      dailyCapCents: cfg.dailyCapCents, dailySpentCents: spent,
      saleTotalCents: mapping.salePriceCents ? mapping.salePriceCents * need : null,
      minMarginPercent: cfg.minMarginPercent,
    });
    if (!guard.ok) { log(`卡密小店 ${goodsNo} 补货挂起：${guard.reason}`); return; }
    if (cfg.dryRun) { log(`卡密小店 dry-run ${goodsNo} 需补 ${need} 张，预估 ¥${(est! / 100).toFixed(2)}，未采购`); return; }

    const tradeNo = `RESTOCK-${goodsNo}-${state.imported}`;
    const existing = await deps.store.getRow(tradeNo);
    if (existing && existing.status === "needs_manual") return;
    if (!existing) {
      const ok = await deps.store.insertRow({
        trade_no: tradeNo, goods_no: goodsNo, product_id: mapping.productId, quantity: need,
        buyer_input: "", internal_order_no: kmdianInternalOrderNo(tradeNo), status: "purchasing",
        est_cost: est!, actual_cost: 0, delivery_content: "", error: "", created_at: now(), updated_at: now(),
      });
      if (!ok) return;
      await deps.store.createInternalOrder({
        orderNo: kmdianInternalOrderNo(tradeNo), productId: mapping.productId,
        productName: `[卡密小店补货] ${product.name}`, optionId: mapping.optionId,
        quantity: need, buyerInput: "", tradeNo,
      });
    }
    const out = await deps.fulfill(kmdianInternalOrderNo(tradeNo));
    if (out.state === "pending") { sum.purchasing++; return; }
    if (out.state === "failed") {
      await deps.store.updateRow(tradeNo, { status: "needs_manual", error: out.error || "补货采购失败", updated_at: now() });
      deps.notify("needs_manual", { ...(existing ?? newRow({ tradeNo, goodsNo, quantity: need, buyerInput: "", buyerContact: "", title: "", createdAt: now(), raw: {} }, mapping)), status: "needs_manual" }, `补货采购失败：${out.error}`);
      return;
    }
    const cards = splitCards(out.content, need);
    if (!cards.length) {
      await deps.store.updateRow(tradeNo, { status: "needs_manual", error: "补货交付内容为空", updated_at: now() });
      return;
    }
    try {
      await deps.client.addCards(goodsNo, cards);
    } catch (e: any) {
      // 确定性拒绝（4xx/业务报错）= 确认未导入，下轮查库存=0 后只重导不重买；
      // 不确定失败（超时/5xx）内容留 pending 转人工，绝不重导（会重复卖同一张卡）
      const unc = e instanceof KmdianApiError ? e.uncertain : true;
      await deps.store.saveStock({ ...state, pending_content: out.content, updated_at: now() });
      await deps.store.updateRow(tradeNo, { status: unc ? "needs_manual" : "purchasing", error: unc ? `卡密导入结果不确定，禁止自动重导：${e?.message || e}` : `导入被拒可重试：${e?.message || e}`, delivery_content: out.content, actual_cost: out.costCents || est!, updated_at: now() });
      deps.notify("needs_manual", { ...(existing ?? newRow({ tradeNo, goodsNo, quantity: need, buyerInput: "", buyerContact: "", title: "", createdAt: now(), raw: {} }, mapping)), status: "needs_manual" }, "卡密导入结果不确定，已停下转人工核对库存");
      return;
    }
    await deps.store.saveStock({ ...state, imported: state.imported + cards.length, updated_at: now() });
    await deps.store.updateRow(tradeNo, { status: "notified", delivery_content: out.content, actual_cost: out.costCents || est!, error: "", updated_at: now() });
    sum.restocked += cards.length;
    log(`卡密小店 ${goodsNo} 已补货导入 ${cards.length} 张`);
  };

  // 1) 推进在途 semi 订单
  const inFlight = await deps.store.listInFlight(20);
  const seen = new Set<string>();
  for (const row of inFlight) {
    seen.add(row.trade_no);
    const mapping = cfg.mapping[row.goods_no];
    if (!mapping || mapping.mode !== "semi") continue;
    await handleSemi({ tradeNo: row.trade_no, goodsNo: row.goods_no, quantity: row.quantity, buyerInput: row.buyer_input, buyerContact: "", title: "", createdAt: row.created_at, raw: {} }, mapping)
      .catch((e) => sum.errors.push(`${row.trade_no}: ${e?.message || e}`));
  }

  // 2) 拉已支付订单
  let orders: KmdianOrder[] = [];
  try { orders = await deps.client.listPaidOrders(); }
  catch (e: any) { sum.errors.push(`拉取订单列表失败：${e?.message || e}`); return sum; }
  sum.listed = orders.length;

  for (const o of orders) {
    if (seen.has(o.tradeNo)) continue;
    const mapping = cfg.mapping[o.goodsNo];
    if (!mapping) { sum.skipped++; continue; }
    if (mapping.mode === "stock") {
      // 平台已自动发卡；只记账 sold 计数供补货判断（幂等：订单行占位）
      const existing = await deps.store.getRow(o.tradeNo);
      if (!existing) {
        const ok = await deps.store.insertRow({ ...newRow(o, mapping), status: "stock_sale" });
        if (ok && !cfg.dryRun) {
          const state = (await deps.store.getStock(o.goodsNo)) ?? { goods_no: o.goodsNo, imported: 0, sold: 0, pending_content: "", updated_at: now() };
          await deps.store.saveStock({ ...state, sold: state.sold + o.quantity, updated_at: now() });
        }
      }
      sum.skipped++;
      continue;
    }
    if (mapping.mode === "manual") {
      const existing = await deps.store.getRow(o.tradeNo);
      if (!existing) {
        await deps.store.insertRow({ ...newRow(o, mapping), status: "notified" });
        if (!cfg.dryRun) deps.notify("manual_order", { ...newRow(o, mapping), status: "notified" }, "新订单需人工处理（学生认证等），请联系买家");
        sum.scanned++;
      } else sum.skipped++;
      continue;
    }
    await handleSemi(o, mapping).catch((e) => sum.errors.push(`${o.tradeNo}: ${e?.message || e}`));
  }

  // 3) stock 补货
  for (const [goodsNo, mapping] of Object.entries(cfg.mapping)) {
    if (mapping.mode !== "stock") continue;
    await restock(goodsNo, mapping).catch((e) => sum.errors.push(`restock ${goodsNo}: ${e?.message || e}`));
  }
  return sum;
}
