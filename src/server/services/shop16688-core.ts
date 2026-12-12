/**
 * 16688 自动发货核心逻辑（纯逻辑 + 依赖注入，便于单测；接线见 shop16688.ts）。
 *
 * 背景：16688 店铺订单付款后，本站定时轮询待发货订单，按映射表找到本站商品，
 * 复用现有上游采购（fulfillParts）买货，再把交付内容发回 16688。
 *
 * 16688 官方开放 API（网关 https://www.16688.com.cn/openApi）：
 * - POST JSON，body 含 app_id / timestamp（秒，字符串）/ nonce / sign + 业务参数
 * - sign = HMAC-SHA256(app_secret, <去 sign 后参数 key 升序 k=v&...>) 小写 hex
 *   （2026-12-12 官方文档 /api/purchase/docs/ 实查；无 POST/controller/action 前缀）
 * - order/list 参数 status/platform/keyword/page/page_size(≤100)，
 *   status 枚举 0待支付1待发货2已发货3已退款4已关闭5已取消，
 *   返回 data{list,total,page,page_size}，订单项 order_no/title/quantity/amount/
 *   status/status_text/platform/buyer_contact/created_at/paid_at/delivered_at
 * - 用到的接口：/openApi/order/list（status=1 待发货 + status=2 近48h补采）、
 *   /openApi/order/info（order_no）、/openApi/order/deliver（order_no，人工发货标记）、
 *   /openApi/stockSecretBatch/add（goods_no, content, split_type）
 *
 * 假设（无真实密钥、未实测，启用前必须只读核对，见 docs/16688-auto-delivery.md）：
 * 1. 响应包络为 { code, msg/message, data }，code 为 0/1/200 视为成功（做了宽容解析）；
 * 2. 状态按官方 int 枚举分类（1待发货处理、2已发货近48h补采、0/3/4/5跳过），
 *    status_text 仅作兜底；shop16688_pending_status 旧配置若填了则只查该状态；
 * 3. 订单字段按文档 order_no 等解析，旧字段名作兜底；列表项无 goods_no 时
 *    查 order/info 补 goods_no/买家备注；
 * 4. 人工发货商品的 order/deliver 只标记发货、不传内容：manual 模式下买家拿不到
 *    交付内容（仍需按商品描述联系客服），内容只存本站后台并通知管理员；
 *    真自动交付需把 16688 商品改成卡密类型并用 card 模式（加卡密 + 标记发货），
 *    且假设付款后补加的卡密会被平台分配给该待发货订单——此点必须实测确认。
 *
 * 幂等与防重复采购：
 * - shop16688_orders 以 trade_no 为主键，采购前先落库占位（INSERT OR IGNORE），
 *   同一 trade_no 只建一个内部订单、只走一遍采购；
 * - 采购结果不确定（上游 pending/retry）时只查询、不重新下单（fulfillParts 内部
 *   对同一 binding 用同一幂等号且 attempts>0 后走 query）；
 * - 卡密 add 结果不确定（网络超时）时停下转人工，绝不重加（重加的卡可能卖给下一单）；
 * - deliver 可安全重试（已发货的报错按成功处理）。
 */

export interface Shop16688Mapping {
  productId: number;
  optionId: number;
  /** manual = 只标记发货（内容不经 API 给买家）；card = 加卡密后标记发货 */
  delivery: "manual" | "card";
  /** 该商品单笔成本上限（分），覆盖全局上限 */
  maxCostCents?: number;
  /** 16688 售价（分/件）；差价护栏用。缺失/非法 = fail-closed 挂起，绝不采购 */
  salePriceCents?: number;
}

export interface Shop16688Config {
  enabled: boolean;
  dryRun: boolean;
  appId: string;
  secret: string;
  mapping: Record<string, Shop16688Mapping>;
  /** 单笔采购成本上限（分） */
  maxCostCents: number;
  /** 每日采购成本上限（分，按 Asia/Shanghai 自然日） */
  dailyCapCents: number;
  /** order/list 的待发货 status 取值，空 = 不传、按状态文本过滤 */
  pendingStatus: string;
  /** 最小毛利率（%）：预估进价须 <= 售价×(1-该值%) 才采购，默认 10 */
  minMarginPercent: number;
  /** API 基址：空=直连 https://www.16688.com.cn；填 relay 地址则经 Mac 转发（EdgeOne WAF 拦机房出口时用） */
  apiBase: string;
}

const toInt = (v: unknown, def = 0) => {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : def;
};

/** 从 settings 解析配置；errors 非空时调用方应拒绝启用（fail-closed） */
export function parseShop16688Config(s: Record<string, string>): { config: Shop16688Config; errors: string[] } {
  const errors: string[] = [];
  const mapping: Record<string, Shop16688Mapping> = {};
  const rawMapping = (s.shop16688_mapping || "").trim();
  if (rawMapping) {
    try {
      const obj = JSON.parse(rawMapping);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("映射必须是 JSON 对象");
      for (const [goodsNo, v] of Object.entries<any>(obj)) {
        const productId = toInt(v?.product_id ?? v?.productId);
        if (!goodsNo || productId <= 0) { errors.push(`映射 ${goodsNo || "(空)"} 缺少有效的 product_id`); continue; }
        const delivery = v?.delivery === "card" ? "card" : "manual";
        const max = toInt(v?.max_cost_cents ?? v?.maxCostCents);
        const sale = toInt(v?.sale_price_cents ?? v?.salePriceCents);
        mapping[goodsNo] = {
          productId,
          optionId: Math.max(0, toInt(v?.option_id ?? v?.optionId)),
          delivery,
          ...(max > 0 ? { maxCostCents: max } : {}),
          ...(sale > 0 ? { salePriceCents: sale } : {}),
        };
      }
    } catch (e: any) {
      errors.push(`shop16688_mapping 不是合法 JSON：${e?.message || e}`);
    }
  }
  const config: Shop16688Config = {
    enabled: s.shop16688_enabled === "1",
    dryRun: s.shop16688_dry_run !== "0", // 默认 dry-run，只有显式填 0 才真采购
    appId: (s.shop16688_app_id || "").trim(),
    secret: (s.shop16688_secret || "").trim(),
    mapping,
    maxCostCents: toInt(s.shop16688_max_cost_cents, 20000),
    dailyCapCents: toInt(s.shop16688_daily_cap_cents, 50000),
    pendingStatus: (s.shop16688_pending_status || "").trim(),
    apiBase: (s.shop16688_api_base || "").trim().replace(/\/+$/, ""),
    minMarginPercent: (() => {
      const n = parseFloat(String(s.shop16688_min_margin_percent ?? "").trim());
      return Number.isFinite(n) ? n : 10;
    })(),
  };
  if (config.enabled) {
    if (!config.appId || !config.secret) errors.push("已开启但未填写 app_id / secret");
    if (!Object.keys(mapping).length) errors.push("已开启但映射表为空");
    if (config.maxCostCents <= 0) errors.push("单笔成本上限必须大于 0");
    if (config.dailyCapCents <= 0) errors.push("每日采购上限必须大于 0");
    if (config.apiBase && !/^https:\/\/[^\s]+$/.test(config.apiBase)) errors.push("shop16688_api_base 须为 https:// 开头的地址");
    if (!(config.minMarginPercent >= 0 && config.minMarginPercent < 100))
      errors.push("最小毛利率 shop16688_min_margin_percent 须在 0（含）到 100（不含）之间");
  }
  return { config, errors };
}

/* ------------------------------ 签名 ------------------------------ */

function normalizeValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(normalizeValue);
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    if (!entries.length) return [];
    return Object.fromEntries(entries.map(([k, val]) => [k, normalizeValue(val)]));
  }
  return v;
}

/** 与官方 PHP 示例一致的值序列化：bool→true/false，null→空，数组/对象→紧凑 JSON（键排序） */
export function canonicalValue(v: unknown): string {
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    return JSON.stringify(normalizeValue(v)).replace(new RegExp("\\u2028", "g"), "\\u2028").replace(new RegExp("\\u2029", "g"), "\\u2029");
  }
  if (typeof v === "number" && !Number.isInteger(v)) return String(parseFloat(v.toPrecision(14)));
  return String(v);
}

/** 待签名字符串（官方文档）：去 sign 后参数 key 升序 k=v&...，无路径前缀 */
export function canonical16688(params: Record<string, unknown>): string {
  return Object.keys(params)
    .filter((k) => k !== "sign")
    .sort()
    .map((k) => `${k}=${canonicalValue(params[k])}`)
    .join("&");
}

export async function sign16688(secret: string, params: Record<string, unknown>): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical16688(params)));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------ API 客户端 ------------------------------ */

export class Shop16688ApiError extends Error {
  /** true = 结果不确定（网络错误/超时，请求可能已到达），调用方不得盲目重试有副作用的操作 */
  uncertain: boolean;
  constructor(message: string, uncertain: boolean) {
    super(message);
    this.uncertain = uncertain;
  }
}

export interface RemoteOrder {
  /** 官方 order_no */
  tradeNo: string;
  goodsNo: string;
  quantity: number;
  /** 官方 status int 枚举，null = 未解析到 */
  status: number | null;
  statusText: string;
  title: string;
  buyerContact: string;
  /** 订单创建/付款时间（毫秒），0 = 未解析到 */
  createdAt: number;
  buyerInput: string;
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

export function parseRemoteOrder(o: Record<string, any>): RemoteOrder | null {
  if (!o || typeof o !== "object") return null;
  const tradeNo = String(pick(o, ["order_no", "orderNo", "trade_no", "tradeNo", "id"]) ?? "").trim();
  if (!tradeNo) return null;
  const goods = (o.goods && typeof o.goods === "object" ? o.goods : {}) as Record<string, any>;
  return {
    tradeNo,
    goodsNo: String(pick(o, ["goods_no", "goodsNo"]) ?? pick(goods, ["goods_no", "goodsNo", "no"]) ?? "").trim(),
    quantity: Math.max(1, toInt(pick(o, ["quantity", "num", "count", "buy_num", "goods_num"]), 1)),
    status: (() => { const v = pick(o, ["status"]); const n = Number(v); return v !== undefined && Number.isFinite(n) && String(v).trim() !== "" && /^\d+$/.test(String(v).trim()) ? n : null; })(),
    statusText: String(pick(o, ["status_text", "status_name", "statusName"]) ?? (typeof o.status === "string" && !/^\d+$/.test(o.status) ? o.status : "")),
    title: String(pick(o, ["title", "goods_name", "goodsName"]) ?? ""),
    buyerContact: String(pick(o, ["buyer_contact", "buyerContact", "contact"]) ?? ""),
    createdAt: parseTimeMs(pick(o, ["paid_at", "pay_time", "payment_time", "created_at", "create_time", "add_time", "order_time"])),
    buyerInput: String(
      pick(o, ["buyer_input", "buyer_remark", "remark", "buyer_message", "message", "input", "form_data", "custom_input", "extra", "note"]) ?? "",
    ).trim(),
    raw: o,
  };
}

function findOrderArray(data: any, depth = 0): any[] {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object" || depth > 3) return [];
  for (const k of ["list", "rows", "items", "orders", "records", "data", "result"]) {
    const v = data[k];
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object") { const r = findOrderArray(v, depth + 1); if (r.length) return r; }
  }
  return [];
}
export function extractOrders(data: unknown): RemoteOrder[] {
  return findOrderArray(data).map(parseRemoteOrder).filter((x): x is RemoteOrder => !!x);
}
/** data 结构摘要：键名+类型/长度（字符串只报长度、数字报原值如 total），不含买家信息 */
export function dataShape(data: unknown): Record<string, unknown> {
  if (data === null || data === undefined) return { type: String(data) };
  if (Array.isArray(data)) return { type: "array", length: data.length, firstKeys: data[0] && typeof data[0] === "object" ? Object.keys(data[0]).slice(0, 30) : [] };
  if (typeof data !== "object") return { type: typeof data, ...(typeof data === "number" || typeof data === "boolean" ? { value: data } : { length: String(data).length }) };
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>).slice(0, 20)) {
    fields[k] = Array.isArray(v) ? `array(${v.length})`
      : v === null ? "null"
      : typeof v === "object" ? `object{${Object.keys(v as object).slice(0, 10).join(",")}}`
      : typeof v === "string" ? `string(${v.length})`
      : v; // number/boolean 原值（total/page 等计数类）
  }
  return { type: "object", fields };
}

/** 诊断用原始响应摘要：信封 code/msg 原值 + data 结构，只含结构/计数，不含买家信息与交付内容 */
export function summarizeListResponse(
  data: unknown, params: Record<string, unknown>,
  envelope?: { code?: unknown; msg?: unknown } | null,
): Record<string, unknown> {
  const d: any = data as any;
  const arr = findOrderArray(d);
  const keys = d && typeof d === "object" && !Array.isArray(d) ? Object.keys(d).slice(0, 20) : [];
  const firstKeys = arr[0] && typeof arr[0] === "object" ? Object.keys(arr[0]).slice(0, 30) : [];
  const total = d?.total ?? d?.count ?? d?.total_count ?? d?.pagination?.total ?? d?.data?.total ?? null;
  return {
    params, code: envelope?.code ?? null, msg: envelope?.msg ?? null,
    dataType: Array.isArray(d) ? "array" : d === null ? "null" : typeof d,
    dataShape: dataShape(data), keys, total, rawCount: arr.length, firstKeys,
  };
}

export interface Shop16688ClientLike {
  lastListSummary?: Record<string, unknown> | null;
  listOrders(pendingStatus: string, sinceSec: number, goodsNos?: string[]): Promise<RemoteOrder[]>;
  orderInfo(tradeNo: string): Promise<RemoteOrder | null>;
  deliver(tradeNo: string): Promise<void>;
  addCard(goodsNo: string, content: string): Promise<void>;
}

export class Shop16688Client implements Shop16688ClientLike {
  lastListSummary: Record<string, unknown> | null = null;
  private cfg: { appId: string; secret: string };
  private fetchFn: typeof fetch;
  private base: string;
  constructor(
    cfg: { appId: string; secret: string },
    // Workers 里全局 fetch 存成变量再调用会丢 this 绑定（Illegal invocation），
    // 默认值用箭头函数直调全局 fetch，传入的也 bind 到 globalThis 兜底。
    fetchFn: typeof fetch = (input, init) => fetch(input, init),
    base = "https://www.16688.com.cn",
  ) {
    this.cfg = cfg;
    this.fetchFn = fetchFn.bind(globalThis);
    this.base = base;
  }

  async call(path: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return (await this.callEnvelope(path, params)).data;
  }

  /** 同 call，但保留信封 code/msg 原值供诊断（data 为空时旧版把整个信封当 data，掩盖了 code/msg） */
  async callEnvelope(path: string, params: Record<string, unknown> = {}): Promise<{ code: unknown; msg: unknown; data: unknown }> {
    const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
    const body: Record<string, unknown> = {
      ...params,
      app_id: this.cfg.appId,
      timestamp: String(Math.floor(Date.now() / 1000)),
      nonce: [...nonceBytes].map((b) => b.toString(16).padStart(2, "0")).join(""),
    };
    body.sign = await sign16688(this.cfg.secret, body);
    let res: Response;
    try {
      res = await this.fetchFn(`${this.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e: any) {
      // 网络错误/超时：请求可能已到达，结果不确定。错误信息不含密钥与签名。
      throw new Shop16688ApiError(`16688 请求失败（${path}）：${e?.name || "network error"}${e?.message ? ` ${String(e.message).slice(0, 200)}` : ""}`, true);
    }
    const text = await res.text().catch(() => "");
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
    if (!res.ok) throw new Shop16688ApiError(`16688 HTTP ${res.status}（${path}）${json?.msg || json?.message ? `：${json.msg || json.message}` : ""}`, res.status >= 500);
    if (!json || typeof json !== "object") throw new Shop16688ApiError(`16688 响应不是 JSON（${path}，HTTP ${res.status}）：${text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)}`, true);
    const code = json.code;
    const ok = json.success === true || code === undefined || [0, 1, 200, "0", "1", "200"].includes(code);
    if (!ok) throw new Shop16688ApiError(`16688 接口报错（${path}，code=${code}）：${json.msg || json.message || "未知错误"}`, false);
    return { code: code ?? null, msg: json.msg ?? json.message ?? null, data: json.data ?? json.result ?? null };
  }

  async listOrders(pendingStatus: string, _sinceSec: number, _goodsNos: string[] = []): Promise<RemoteOrder[]> {
    // 官方文档：status int 枚举、page/page_size(≤100)、data{list,total,page,page_size}。
    // 查 status=1 待发货 + status=2 已发货（近48h补采在状态机里按时间过滤）；
    // 旧配置 pending_status 填了则只查该状态。两组并集去重。
    const statuses = pendingStatus && /^\d+$/.test(pendingStatus) ? [Number(pendingStatus)] : [1, 2];
    const attempts: Record<string, unknown>[] = [];
    const byTrade = new Map<string, RemoteOrder>();
    let lastErr: unknown = null;
    for (const status of statuses) {
      for (let page = 1; page <= 5; page++) {
        const params = { status, page, page_size: 100 };
        let env;
        try { env = await this.callEnvelope("/openApi/order/list", params); }
        catch (e) { lastErr = e; break; }
        if (page === 1) attempts.push(summarizeListResponse(env.data, params, env));
        const batch = extractOrders(env.data);
        for (const o of batch) if (!byTrade.has(o.tradeNo)) byTrade.set(o.tradeNo, o);
        const total = Number((env.data as any)?.total);
        if (batch.length < 100 || (Number.isFinite(total) && page * 100 >= total)) break;
      }
    }
    const hit = attempts.find((a) => (a.rawCount as number) > 0) ?? attempts[attempts.length - 1] ?? null;
    this.lastListSummary = hit ? { ...hit, attempts } : null;
    if (!byTrade.size && lastErr && !attempts.length) throw lastErr;
    return [...byTrade.values()];
  }

  /** 探针：order/info + order/list(trade_no) 直查单号，返回结构摘要与解析结果（不含买家输入原文） */
  async probeOrder(tradeNo: string): Promise<{
    info: Record<string, unknown>; list: Record<string, unknown>; order: RemoteOrder | null;
  }> {
    const brief = (o: RemoteOrder | null) => o ? {
      tradeNo: o.tradeNo, goodsNo: o.goodsNo, quantity: o.quantity,
      statusText: o.statusText, createdAt: o.createdAt, hasBuyerInput: !!o.buyerInput,
    } : null;
    let infoSummary: Record<string, unknown>; let order: RemoteOrder | null = null;
    try {
      const env = await this.callEnvelope("/openApi/order/info", { order_no: tradeNo });
      const d: any = env.data as any;
      order = parseRemoteOrder(d?.order && typeof d.order === "object" ? d.order : d);
      infoSummary = { ...summarizeListResponse(env.data, { order_no: tradeNo }, env), parsed: brief(order) };
    } catch (e: any) { infoSummary = { error: String(e?.message || e) }; }
    let listSummary: Record<string, unknown>;
    try {
      const env = await this.callEnvelope("/openApi/order/list", { page: 1, page_size: 100, keyword: tradeNo });
      const orders = extractOrders(env.data);
      if (!order) order = orders.find((o) => o.tradeNo === tradeNo) ?? orders[0] ?? null;
      listSummary = { ...summarizeListResponse(env.data, { keyword: tradeNo }, env), parsed: orders.map(brief) };
    } catch (e: any) { listSummary = { error: String(e?.message || e) }; }
    return { info: infoSummary, list: listSummary, order };
  }

  async orderInfo(tradeNo: string): Promise<RemoteOrder | null> {
    const data: any = await this.call("/openApi/order/info", { order_no: tradeNo });
    return parseRemoteOrder(data?.order && typeof data.order === "object" ? data.order : data);
  }

  async deliver(tradeNo: string): Promise<void> {
    try {
      await this.call("/openApi/order/deliver", { order_no: tradeNo });
    } catch (e: any) {
      if (e instanceof Shop16688ApiError && !e.uncertain && /已发货|已完成|already/i.test(e.message)) return; // 重复标记按成功
      throw e;
    }
  }

  async addCard(goodsNo: string, content: string): Promise<void> {
    // split_type=3 整段为一张；remove_repeat=0 避免与库存已有内容判重被吞
    await this.call("/openApi/stockSecretBatch/add", { goods_no: goodsNo, content, split_type: 3, remove_repeat: 0 });
  }
}

/* ------------------------------ 护栏 ------------------------------ */

export type GuardResult = { ok: true } | { ok: false; reason: string; retryLater: boolean };

export function guardCheck(input: {
  estCostCents: number | null;
  maxCostCents: number;
  dailyCapCents: number;
  dailySpentCents: number;
  /** 本单 16688 售价合计（分，单价×数量）；缺失/非法 = fail-closed 挂起 */
  saleTotalCents?: number | null;
  /** 最小毛利率（%），默认 10 */
  minMarginPercent?: number;
}): GuardResult {
  if (input.estCostCents === null || input.estCostCents <= 0)
    return { ok: false, reason: "无法预估采购成本（无可用货源绑定或进价为 0），转人工", retryLater: false };
  if (input.estCostCents > input.maxCostCents)
    return { ok: false, reason: `预估成本 ¥${(input.estCostCents / 100).toFixed(2)} 超过单笔上限 ¥${(input.maxCostCents / 100).toFixed(2)}，转人工`, retryLater: false };
  if (input.dailySpentCents + input.estCostCents > input.dailyCapCents)
    return { ok: false, reason: `今日已采购 ¥${(input.dailySpentCents / 100).toFixed(2)}，加上本单超过每日上限 ¥${(input.dailyCapCents / 100).toFixed(2)}，明日再试`, retryLater: true };
  // 差价护栏：确保有差价再采购。售价未配置一律挂起（fail-closed），提示补映射 sale_price_cents。
  const margin = input.minMarginPercent ?? 10;
  if (!input.saleTotalCents || input.saleTotalCents <= 0)
    return { ok: false, reason: "映射未配置 sale_price_cents（16688 售价，分/件），无法校验差价，已挂起，请补配置后重试", retryLater: false };
  const costCeiling = Math.floor((input.saleTotalCents * (100 - margin)) / 100);
  if (input.estCostCents > costCeiling)
    return {
      ok: false,
      reason: `差价不足：预估进价 ¥${(input.estCostCents / 100).toFixed(2)}，售价 ¥${(input.saleTotalCents / 100).toFixed(2)}，` +
        `最小毛利率 ${margin}% 要求进价 ≤ ¥${(costCeiling / 100).toFixed(2)}，已挂起不采购`,
      retryLater: false,
    };
  return { ok: true };
}

/** Asia/Shanghai 当日 0 点的毫秒时间戳（固定 UTC+8，中国无夏令时） */
export function shanghaiDayStart(nowMs: number): number {
  const shifted = new Date(nowMs + 8 * 3600_000);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate()) - 8 * 3600_000;
}

/* ------------------------------ 状态机 ------------------------------ */

export type RowStatus = "seen" | "parked" | "purchasing" | "delivered_content" | "delivered" | "needs_manual";

export interface Shop16688Row {
  trade_no: string;
  goods_no: string;
  product_id: number;
  option_id: number;
  quantity: number;
  buyer_input: string;
  internal_order_no: string;
  status: RowStatus;
  est_cost: number;
  actual_cost: number;
  delivery_content: string;
  /** 卡密是否已成功加入 16688 库存（防 deliver 失败重试时重复加卡） */
  card_added: number;
  error: string;
  created_at: number;
  updated_at: number;
}

export interface Shop16688Store {
  getRow(tradeNo: string): Promise<Shop16688Row | null>;
  /** INSERT OR IGNORE，返回 true 表示本次占位成功 */
  insertRow(row: Shop16688Row): Promise<boolean>;
  updateRow(tradeNo: string, patch: Partial<Shop16688Row>): Promise<void>;
  /** 仅当当前状态在 from 内时更新，返回是否成功（原子抢占） */
  updateRowIf(tradeNo: string, from: RowStatus[], patch: Partial<Shop16688Row>): Promise<boolean>;
  listInFlight(limit: number): Promise<Shop16688Row[]>;
  dailySpentCents(dayStartMs: number): Promise<number>;
  createInternalOrder(input: {
    orderNo: string; productId: number; productName: string; optionId: number;
    quantity: number; buyerInput: string; tradeNo: string;
  }): Promise<void>;
}

export interface FulfillOutcome {
  /** delivered = 已拿到内容；pending = 上游处理中（只查询不重下）；failed = 明确失败转人工 */
  state: "delivered" | "pending" | "failed";
  content: string;
  costCents: number;
  error: string;
}

export interface Shop16688Deps {
  store: Shop16688Store;
  client: Shop16688ClientLike;
  /** 复用现有上游采购：对内部订单尝试履约/查询，绝不为同一内部订单重复下单 */
  fulfill: (internalOrderNo: string) => Promise<FulfillOutcome>;
  /** 预估成本（分），null = 无法预估 */
  estimateCost: (productId: number, optionId: number, quantity: number) => Promise<number | null>;
  productInfo: (productId: number) => Promise<{ name: string; inputLabel: string; deliveryType: string } | null>;
  notify: (kind: "parked" | "needs_manual" | "delivered" | "warning", row: Shop16688Row, detail: string) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface Shop16688Summary {
  scanned: number; delivered: number; purchasing: number; parked: number; skipped: number; errors: string[];
  /** 诊断：列表拉到几单、各状态分布、跳过原因样本（不含密钥/交付内容） */
  listed: number; statusCounts: Record<string, number>; skipReasons: string[]; listRaw?: Record<string, unknown> | null;
}

/** 内部订单号：由 trade_no 确定性生成，同一 16688 订单永远对应同一内部订单 */
export function internalOrderNo(tradeNo: string): string {
  let h = 0x811c9dc5;
  for (const ch of tradeNo) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  const clean = tradeNo.replace(/[^A-Za-z0-9]/g, "").slice(-16);
  return `S16688${clean}${h.toString(16).padStart(8, "0")}`.slice(0, 32);
}

export type OrderClass = "pending" | "shipped" | "dead" | "unknown";
/** 官方 status 枚举：0待支付1待发货2已发货3已退款4已关闭5已取消；文本仅兜底 */
export function classifyOrderStatus(t: string, status?: number | null): OrderClass {
  if (status !== undefined && status !== null) {
    if (status === 1) return "pending";
    if (status === 2) return "shipped";
    if ([0, 3, 4, 5].includes(status)) return "dead";
    return "unknown";
  }
  const x = String(t || "").trim();
  if (/^1$/.test(x) || /待发货|已付款|待处理|处理中|paid|pending|unshipped/i.test(x)) return "pending";
  if (/^2$/.test(x) || /已发货|待收货|已完成|交易成功|已签收|shipped|delivered|completed/i.test(x)) return "shipped";
  if (/^[0345]$/.test(x) || /未付款|待付款|已取消|取消|退款|关闭|过期|unpaid|cancel|refund|closed/i.test(x)) return "dead";
  return "unknown";
}

export async function processShop16688(cfg: Shop16688Config, deps: Shop16688Deps): Promise<Shop16688Summary> {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  const sum: Shop16688Summary = { scanned: 0, delivered: 0, purchasing: 0, parked: 0, skipped: 0, errors: [], listed: 0, statusCounts: {}, skipReasons: [] };
  if (!cfg.enabled) return sum;

  const handle = async (remote: RemoteOrder) => {
    sum.scanned++;
    let row = await deps.store.getRow(remote.tradeNo);
    if (row?.status === "delivered" || row?.status === "needs_manual") { sum.skipped++; return; }

    if (!row || row.status === "seen" || row.status === "parked") {
      // 尚未采购：先过映射/护栏，再占位
      const mapping = cfg.mapping[remote.goodsNo];
      const base: Shop16688Row = row ?? {
        trade_no: remote.tradeNo, goods_no: remote.goodsNo, product_id: mapping?.productId ?? 0,
        option_id: mapping?.optionId ?? 0, quantity: remote.quantity, buyer_input: remote.buyerInput,
        internal_order_no: internalOrderNo(remote.tradeNo), status: "seen",
        est_cost: 0, actual_cost: 0, delivery_content: "", card_added: 0, error: "", created_at: now(), updated_at: now(),
      };
      const park = async (reason: string) => {
        const changed = !row || row.status !== "parked" || row.error !== reason;
        if (!row) await deps.store.insertRow({ ...base, status: cfg.dryRun ? "seen" : "parked", error: reason, updated_at: now() });
        else await deps.store.updateRow(remote.tradeNo, { status: cfg.dryRun ? "seen" : "parked", error: reason, updated_at: now() });
        sum.parked++;
        if (changed && !cfg.dryRun) deps.notify("parked", { ...base, status: "parked", error: reason }, reason);
        log(`16688 订单 ${remote.tradeNo} 挂起：${reason}`);
      };

      if (!mapping) return park(`商品 ${remote.goodsNo || "(未知)"} 未配置映射`);
      const product = await deps.productInfo(mapping.productId);
      if (!product) return park(`映射的本站商品 ${mapping.productId} 不存在`);
      if (product.deliveryType === "manual") return park(`本站商品 ${mapping.productId} 是人工发货，无法自动采购`);

      // 买家输入（邀请码/用户名/邮箱等）：列表里没有就查详情；商品需要输入却拿不到则不采购
      let buyerInput = remote.buyerInput || base.buyer_input;
      if (!buyerInput && product.inputLabel) {
        const info = await deps.client.orderInfo(remote.tradeNo).catch(() => null);
        buyerInput = info?.buyerInput || "";
      }
      if (product.inputLabel && !buyerInput)
        return park(`商品需要买家输入「${product.inputLabel}」，但 16688 订单里没解析到，转人工`);

      const est = await deps.estimateCost(mapping.productId, mapping.optionId, remote.quantity);
      const spent = await deps.store.dailySpentCents(shanghaiDayStart(now()));
      const guard = guardCheck({
        estCostCents: est,
        maxCostCents: mapping.maxCostCents ?? cfg.maxCostCents,
        dailyCapCents: cfg.dailyCapCents,
        dailySpentCents: spent,
        saleTotalCents: mapping.salePriceCents ? mapping.salePriceCents * remote.quantity : null,
        minMarginPercent: cfg.minMarginPercent,
      });
      if (!guard.ok) return park(guard.reason);

      if (cfg.dryRun) {
        if (!row) await deps.store.insertRow({ ...base, buyer_input: buyerInput, est_cost: est!, error: "dry-run：未采购", updated_at: now() });
        else await deps.store.updateRow(remote.tradeNo, { buyer_input: buyerInput, est_cost: est!, error: "dry-run：未采购", updated_at: now() });
        sum.skipped++;
        log(`16688 dry-run 订单 ${remote.tradeNo} 商品 ${remote.goodsNo} 预估 ¥${(est! / 100).toFixed(2)}，未采购`);
        return;
      }

      // 采购前落库占位（幂等核心）：新行 INSERT OR IGNORE，旧行条件更新抢占
      const claim: Partial<Shop16688Row> = {
        goods_no: remote.goodsNo, product_id: mapping.productId, option_id: mapping.optionId,
        quantity: remote.quantity, buyer_input: buyerInput, est_cost: est!, status: "purchasing", error: "", updated_at: now(),
      };
      const claimed = row
        ? await deps.store.updateRowIf(remote.tradeNo, ["seen", "parked"], claim)
        : await deps.store.insertRow({ ...base, ...claim } as Shop16688Row);
      if (!claimed) { sum.skipped++; return; } // 并发轮询已抢占
      row = { ...base, ...claim } as Shop16688Row;
      await deps.store.createInternalOrder({
        orderNo: row.internal_order_no, productId: mapping.productId,
        productName: `[16688] ${product.name}`, optionId: mapping.optionId,
        quantity: remote.quantity, buyerInput, tradeNo: remote.tradeNo,
      });
    }

    if (!row) { sum.skipped++; return; }
    const mapping = cfg.mapping[row.goods_no];

    // 采购/查询上游（delivered_content 阶段已拿到内容，跳过采购）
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
      // 差价护栏复核：预估达标但实际采购成本超线（货源切换变贵）——货已买无法退，发告警让店主知道
      if (mapping?.salePriceCents && row.actual_cost > 0) {
        const saleTotal = mapping.salePriceCents * row.quantity;
        const ceiling = Math.floor((saleTotal * (100 - cfg.minMarginPercent)) / 100);
        if (row.actual_cost > ceiling)
          deps.notify("warning", row,
            `实际采购成本 ¥${(row.actual_cost / 100).toFixed(2)} 超过差价护栏线 ¥${(ceiling / 100).toFixed(2)}` +
            `（售价 ¥${(saleTotal / 100).toFixed(2)}、最小毛利率 ${cfg.minMarginPercent}%），货已采购无法退回，请核对货源进价`);
      }
      await deps.store.updateRow(row.trade_no, {
        status: "delivered_content", delivery_content: out.content,
        actual_cost: row.actual_cost, error: "", updated_at: now(),
      });
    }

    // 交付到 16688
    if (row.status === "delivered_content") {
      try {
        if (mapping?.delivery === "card" && !row.card_added) {
          await deps.client.addCard(row.goods_no, row.delivery_content);
          row = { ...row, card_added: 1 };
          await deps.store.updateRow(row.trade_no, { card_added: 1, updated_at: now() });
        }
        await deps.client.deliver(row.trade_no);
      } catch (e: any) {
        const msg = String(e?.message || e);
        // 卡密 add 不确定：可能已入库，重加会多出一张可售卡 → 停下转人工
        // deliver 不确定/失败：可安全重试，保持 delivered_content 下轮再试
        const addUncertain = mapping?.delivery === "card" && e instanceof Shop16688ApiError && e.uncertain && /stockSecretBatch/.test(msg);
        if (addUncertain) {
          await deps.store.updateRow(row.trade_no, { status: "needs_manual", error: `卡密添加结果不确定，禁止自动重加：${msg}`, updated_at: now() });
          deps.notify("needs_manual", row, "卡密添加结果不确定，已停下转人工（内容在本站后台）");
          sum.parked++;
        } else {
          await deps.store.updateRow(row.trade_no, { error: `交付 16688 失败，下轮重试：${msg}`, updated_at: now() });
          sum.purchasing++;
        }
        return;
      }
      await deps.store.updateRow(row.trade_no, { status: "delivered", error: "", updated_at: now() });
      sum.delivered++;
      deps.notify("delivered", { ...row, status: "delivered" },
        mapping?.delivery === "card" ? "已加卡密并标记发货" : "已采购并标记发货；人工发货商品内容未经 API 给买家，需按商品描述联系买家（内容在本站后台）");
    }
  };

  // 1) 先推进在途订单（采购中/待交付），不依赖列表接口
  const inFlight = await deps.store.listInFlight(20);
  const seenTrades = new Set<string>();
  for (const row of inFlight) {
    seenTrades.add(row.trade_no);
    await handle({
      tradeNo: row.trade_no, goodsNo: row.goods_no, quantity: row.quantity,
      status: null, statusText: "", title: "", buyerContact: "", createdAt: row.created_at, buyerInput: row.buyer_input, raw: {},
    }).catch((e) => sum.errors.push(`${row.trade_no}: ${e?.message || e}`));
  }

  // 2) 拉取待发货列表处理新订单
  let orders: RemoteOrder[] = [];
  try {
    orders = await deps.client.listOrders(cfg.pendingStatus, Math.floor((now() - 7 * 24 * 3600_000) / 1000), Object.keys(cfg.mapping));
  } catch (e: any) {
    sum.errors.push(`拉取订单列表失败：${e?.message || e}`);
    return sum;
  }
  sum.listed = orders.length;
  sum.listRaw = deps.client.lastListSummary ?? null;
  for (const o of orders) {
    const key = o.status !== null && o.status !== undefined ? `${o.status}${o.statusText ? `:${o.statusText}` : ""}` : (o.statusText || "(空)");
    sum.statusCounts[key] = (sum.statusCounts[key] || 0) + 1;
    if (seenTrades.has(o.tradeNo)) continue;
    let order = o;
    let cls = classifyOrderStatus(o.statusText, o.status);
    if (cls === "unknown") {
      // 数字/未知状态：查详情拿状态文本与买家输入再分类
      const info = await deps.client.orderInfo(o.tradeNo).catch(() => null);
      if (info) { order = { ...o, ...info, goodsNo: info.goodsNo || o.goodsNo, buyerInput: info.buyerInput || o.buyerInput, createdAt: info.createdAt || o.createdAt }; cls = classifyOrderStatus(info.statusText, info.status); }
    }
    if ((cls === "pending" || cls === "shipped") && !order.goodsNo) {
      const info = await deps.client.orderInfo(o.tradeNo).catch(() => null);
      if (info) order = { ...order, goodsNo: info.goodsNo, buyerInput: order.buyerInput || info.buyerInput, createdAt: order.createdAt || info.createdAt };
    }
    if (cls === "dead") { sum.skipped++; if (sum.skipReasons.length < 10) sum.skipReasons.push(`${o.tradeNo} 状态「${o.statusText}」未付款/取消/退款`); continue; }
    if (cls === "shipped") {
      // 已发货补采只限近 48 小时且已映射，避免历史订单被重复采购；已有行走幂等
      const existing = await deps.store.getRow(o.tradeNo);
      if (!existing && (!cfg.mapping[order.goodsNo] || !order.createdAt || now() - order.createdAt > 48 * 3600_000)) {
        sum.skipped++;
        if (sum.skipReasons.length < 10) sum.skipReasons.push(`${o.tradeNo} 已发货但${!cfg.mapping[order.goodsNo] ? "未映射" : "超出48小时补采窗/无时间"}，跳过`);
        continue;
      }
    }
    if (cls === "unknown" && !cfg.mapping[order.goodsNo]) { sum.skipped++; if (sum.skipReasons.length < 10) sum.skipReasons.push(`${o.tradeNo} 状态未知「${o.statusText}」且未映射`); continue; }
    if (cls === "unknown") {
      // 状态不明绝不采购（可能未付款），但落库挂起留痕，后台诊断可见
      const reason = `订单状态无法识别「${o.statusText || "(空)"}」，已挂起不采购，请核对 16688 状态取值后填 pending_status`;
      const existing = await deps.store.getRow(o.tradeNo);
      if (!existing) await deps.store.insertRow({
        trade_no: o.tradeNo, goods_no: order.goodsNo, product_id: cfg.mapping[order.goodsNo]?.productId ?? 0,
        option_id: cfg.mapping[order.goodsNo]?.optionId ?? 0, quantity: o.quantity, buyer_input: order.buyerInput,
        internal_order_no: internalOrderNo(o.tradeNo), status: "parked", est_cost: 0, actual_cost: 0,
        delivery_content: "", card_added: 0, error: reason, created_at: now(), updated_at: now(),
      });
      else if (existing.status === "seen" || existing.status === "parked")
        await deps.store.updateRow(o.tradeNo, { status: "parked", error: reason, updated_at: now() });
      sum.parked++;
      continue;
    }
    await handle(order).catch((e) => sum.errors.push(`${o.tradeNo}: ${e?.message || e}`));
  }
  return sum;
}
