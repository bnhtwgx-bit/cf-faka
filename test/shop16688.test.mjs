// 16688 自动发货核心单测：node --test test/shop16688.test.mjs（Node >=22.6 类型剥离直接跑 TS 核心）
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  canonical16688, sign16688, parseShop16688Config, guardCheck, shanghaiDayStart,
  internalOrderNo, extractOrders, processShop16688, Shop16688ApiError, Shop16688Client,
} from "../src/server/services/shop16688-core.ts";

/* ---------------- 签名对拍（独立用 node:crypto 计算期望值） ---------------- */

test("签名：canonical 串与 HMAC 与官方规则一致", async () => {
  const params = { trade_no: "T123", app_id: "app1", timestamp: "1700000000", nonce: "abc", sign: "ignored" };
  const canonical = canonical16688("/openApi/order/deliver", params);
  assert.equal(canonical, "POST\norder\ndeliver\napp_id=app1&nonce=abc&timestamp=1700000000&trade_no=T123");
  const expected = createHmac("sha256", "s3cret").update(canonical).digest("hex");
  assert.equal(await sign16688("s3cret", "/openApi/order/deliver", params), expected);
});

test("签名：controller/action 小写、嵌套对象与布尔序列化", () => {
  const c = canonical16688("/openApi/stockSecretBatch/add", {
    goods_no: "G1", content: "x", split_type: 3, remove_repeat: 0, flag: true, meta: { b: 1, a: "中文" },
  });
  assert.equal(c, 'POST\nstocksecretbatch\nadd\ncontent=x&flag=true&goods_no=G1&meta={"a":"中文","b":1}&remove_repeat=0&split_type=3');
});

/* ---------------- 配置与护栏 ---------------- */

test("配置：默认关 + 默认 dry-run；开启缺密钥/映射时报错", () => {
  const { config } = parseShop16688Config({});
  assert.equal(config.enabled, false);
  assert.equal(config.dryRun, true);
  const bad = parseShop16688Config({ shop16688_enabled: "1" });
  assert.ok(bad.errors.length >= 2);
  const ok = parseShop16688Config({
    shop16688_enabled: "1", shop16688_dry_run: "0", shop16688_app_id: "a", shop16688_secret: "s",
    shop16688_mapping: '{"G1":{"product_id":7,"delivery":"card","max_cost_cents":1000,"sale_price_cents":16900}}',
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.dryRun, false);
  assert.equal(ok.config.mapping.G1.delivery, "card");
  assert.equal(ok.config.mapping.G1.maxCostCents, 1000);
  assert.equal(ok.config.mapping.G1.salePriceCents, 16900);
  assert.equal(ok.config.minMarginPercent, 10, "最小毛利率默认 10");
  const margin = parseShop16688Config({ shop16688_min_margin_percent: "25" });
  assert.equal(margin.config.minMarginPercent, 25);
  const badMargin = parseShop16688Config({
    shop16688_enabled: "1", shop16688_app_id: "a", shop16688_secret: "s",
    shop16688_mapping: '{"G1":{"product_id":7}}', shop16688_min_margin_percent: "100",
  });
  assert.ok(badMargin.errors.some((e) => e.includes("毛利率")));
  const badJson = parseShop16688Config({ shop16688_mapping: "{oops" });
  assert.ok(badJson.errors.some((e) => e.includes("JSON")));
});

test("护栏：成本未知/超单笔/超每日上限分别拦截", () => {
  assert.equal(guardCheck({ estCostCents: null, maxCostCents: 100, dailyCapCents: 100, dailySpentCents: 0 }).ok, false);
  assert.equal(guardCheck({ estCostCents: 0, maxCostCents: 100, dailyCapCents: 100, dailySpentCents: 0 }).ok, false);
  assert.equal(guardCheck({ estCostCents: 101, maxCostCents: 100, dailyCapCents: 1000, dailySpentCents: 0, saleTotalCents: 100000 }).ok, false);
  const daily = guardCheck({ estCostCents: 60, maxCostCents: 100, dailyCapCents: 100, dailySpentCents: 50, saleTotalCents: 100000 });
  assert.equal(daily.ok, false);
  assert.equal(daily.retryLater, true);
  assert.equal(guardCheck({ estCostCents: 50, maxCostCents: 100, dailyCapCents: 100, dailySpentCents: 50, saleTotalCents: 1000 }).ok, true);
});

test("上海日界与内部订单号确定性", () => {
  // 2026-12-12 14:00 CST = 06:00 UTC，当日 0 点 CST = 2026-12-11 16:00 UTC
  assert.equal(shanghaiDayStart(Date.UTC(2026, 11, 12, 6, 0)), Date.UTC(2026, 11, 11, 16, 0));
  assert.equal(internalOrderNo("T-123"), internalOrderNo("T-123"));
  assert.notEqual(internalOrderNo("T-123"), internalOrderNo("T-124"));
  assert.ok(internalOrderNo("X".repeat(100)).length <= 32);
});

test("订单列表宽容解析", () => {
  const orders = extractOrders({ list: [{ trade_no: "T1", goods_no: "G1", quantity: 2, status: "待发货", remark: "CODE42" }] });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].buyerInput, "CODE42");
  assert.equal(orders[0].quantity, 2);
});

/* ---------------- 状态机（假 store/client/fulfill） ---------------- */

function fakeDeps(over = {}) {
  const rows = new Map();
  const calls = { fulfill: 0, deliver: [], addCard: [], internal: [], notify: [] };
  const store = {
    async getRow(t) { return rows.get(t) ?? null; },
    async insertRow(r) { if (rows.has(r.trade_no)) return false; rows.set(r.trade_no, { ...r }); return true; },
    async updateRow(t, patch) { Object.assign(rows.get(t), patch); },
    async updateRowIf(t, from, patch) {
      const r = rows.get(t);
      if (!r || !from.includes(r.status)) return false;
      Object.assign(r, patch); return true;
    },
    async listInFlight() { return [...rows.values()].filter((r) => ["purchasing", "delivered_content"].includes(r.status)); },
    async dailySpentCents() {
      return [...rows.values()]
        .filter((r) => ["purchasing", "delivered_content", "delivered", "needs_manual"].includes(r.status))
        .reduce((a, r) => a + Math.max(r.est_cost, r.actual_cost), 0);
    },
    async createInternalOrder(i) { calls.internal.push(i); },
  };
  const client = {
    async listOrders() { return over.orders ?? [{ tradeNo: "T1", goodsNo: "G1", quantity: 1, statusText: "待发货", buyerInput: "", raw: {} }]; },
    async orderInfo() { return null; },
    async deliver(t) { calls.deliver.push(t); if (over.deliverError) throw over.deliverError; },
    async addCard(g, c) { calls.addCard.push([g, c]); if (over.addCardError) throw over.addCardError; },
  };
  const deps = {
    store, client,
    async fulfill() { calls.fulfill++; return over.fulfillOutcome ?? { state: "delivered", content: "CARD-XYZ", costCents: 500, error: "" }; },
    async estimateCost() { return over.est === undefined ? 500 : over.est; },
    async productInfo() { return over.product ?? { name: "本站商品", inputLabel: "", deliveryType: "upstream" }; },
    notify(kind, row, detail) { calls.notify.push([kind, row.trade_no, detail]); },
    now: () => 1_700_000_000_000,
  };
  return { rows, calls, deps };
}

const cfg = (over = {}) => ({
  enabled: true, dryRun: false, appId: "a", secret: "s",
  mapping: { G1: { productId: 7, optionId: 0, delivery: "manual", salePriceCents: 10000 } },
  maxCostCents: 20000, dailyCapCents: 50000, pendingStatus: "", minMarginPercent: 10, ...over,
});

test("全流程：采购→标记发货，重复轮询不重复采购", async () => {
  const { rows, calls, deps } = fakeDeps();
  const s1 = await processShop16688(cfg(), deps);
  assert.equal(s1.delivered, 1);
  assert.equal(rows.get("T1").status, "delivered");
  assert.equal(calls.fulfill, 1);
  assert.deepEqual(calls.deliver, ["T1"]);
  assert.equal(calls.internal.length, 1);
  const s2 = await processShop16688(cfg(), deps); // 列表里还有同一单
  assert.equal(calls.fulfill, 1, "不得重复采购");
  assert.equal(calls.deliver.length, 1, "不得重复发货");
  assert.equal(s2.delivered, 0);
});

test("dry-run：只记录 seen，不采购不发货", async () => {
  const { rows, calls, deps } = fakeDeps();
  await processShop16688(cfg({ dryRun: true }), deps);
  assert.equal(rows.get("T1").status, "seen");
  assert.equal(calls.fulfill, 0);
  assert.equal(calls.deliver.length, 0);
});

test("未映射/超上限：挂起 parked 且不采购", async () => {
  const a = fakeDeps({ orders: [{ tradeNo: "T9", goodsNo: "GX", quantity: 1, statusText: "待发货", buyerInput: "", raw: {} }] });
  await processShop16688(cfg(), a.deps);
  assert.equal(a.rows.get("T9").status, "parked");
  assert.equal(a.calls.fulfill, 0);

  const b = fakeDeps({ est: 99999 });
  await processShop16688(cfg(), b.deps);
  assert.equal(b.rows.get("T1").status, "parked");
  assert.match(b.rows.get("T1").error, /单笔上限/);
  assert.equal(b.calls.fulfill, 0);
});

test("每日上限：第二单被拦", async () => {
  const orders = [1, 2].map((i) => ({ tradeNo: `T${i}`, goodsNo: "G1", quantity: 1, statusText: "待发货", buyerInput: "", raw: {} }));
  const { rows, calls, deps } = fakeDeps({ orders, est: 400 });
  await processShop16688(cfg({ dailyCapCents: 500 }), deps);
  assert.equal(rows.get("T1").status, "delivered");
  assert.equal(rows.get("T2").status, "parked");
  assert.match(rows.get("T2").error, /每日上限/);
  assert.equal(calls.fulfill, 1);
});

test("需要买家输入却解析不到：挂起不采购", async () => {
  const { rows, calls, deps } = fakeDeps({ product: { name: "助力", inputLabel: "邀请码", deliveryType: "upstream" } });
  await processShop16688(cfg(), deps);
  assert.equal(rows.get("T1").status, "parked");
  assert.equal(calls.fulfill, 0);
});

test("上游 pending：保持 purchasing，下轮只查询推进", async () => {
  let n = 0;
  const { rows, deps } = fakeDeps();
  deps.fulfill = async () => (++n === 1
    ? { state: "pending", content: "", costCents: 500, error: "等待发货" }
    : { state: "delivered", content: "CARD-XYZ", costCents: 500, error: "" });
  await processShop16688(cfg(), deps);
  assert.equal(rows.get("T1").status, "purchasing");
  await processShop16688(cfg(), deps);
  assert.equal(rows.get("T1").status, "delivered");
  assert.equal(n, 2);
});

test("card 模式：加卡后 deliver 失败，下轮只重试 deliver 不重复加卡", async () => {
  let failDeliver = true;
  const { rows, calls, deps } = fakeDeps();
  deps.client.deliver = async (t) => {
    calls.deliver.push(t);
    if (failDeliver) throw new Shop16688ApiError("16688 接口报错（/openApi/order/deliver，code=500）：繁忙", false);
  };
  const c = cfg({ mapping: { G1: { productId: 7, optionId: 0, delivery: "card", salePriceCents: 10000 } } });
  await processShop16688(c, deps);
  assert.equal(rows.get("T1").status, "delivered_content");
  assert.equal(calls.addCard.length, 1);
  failDeliver = false;
  await processShop16688(c, deps);
  assert.equal(rows.get("T1").status, "delivered");
  assert.equal(calls.addCard.length, 1, "不得重复加卡");
  assert.equal(calls.fulfill, 1, "不得重复采购");
});

test("card 模式：加卡结果不确定 → needs_manual 且不再重试", async () => {
  const err = new Shop16688ApiError("16688 请求失败（/openApi/stockSecretBatch/add）：TimeoutError", true);
  const { rows, calls, deps } = fakeDeps({ addCardError: err });
  const c = cfg({ mapping: { G1: { productId: 7, optionId: 0, delivery: "card", salePriceCents: 10000 } } });
  await processShop16688(c, deps);
  assert.equal(rows.get("T1").status, "needs_manual");
  await processShop16688(c, deps);
  assert.equal(calls.addCard.length, 1, "不确定结果禁止自动重加");
});

test("数字状态且未配置 pendingStatus：挂起留痕不采购（不静默漏单）", async () => {
  const { rows, calls, deps } = fakeDeps({
    orders: [{ tradeNo: "T1", goodsNo: "G1", quantity: 1, statusText: "2", createdAt: 1_700_000_000_000, buyerInput: "", raw: {} }],
  });
  const s = await processShop16688(cfg(), deps);
  assert.equal(s.parked, 1);
  assert.equal(rows.get("T1").status, "parked");
  assert.match(rows.get("T1").error, /状态无法识别/);
  assert.equal(calls.fulfill, 0);
  assert.equal(s.listed, 1);
  assert.equal(s.statusCounts["2"], 1);
});

test("已发货近48小时漏单补采；超窗历史单跳过", async () => {
  const recent = fakeDeps({ orders: [{ tradeNo: "T1", goodsNo: "G1", quantity: 1, statusText: "已发货", createdAt: 1_700_000_000_000 - 3600_000, buyerInput: "", raw: {} }] });
  const s1 = await processShop16688(cfg(), recent.deps);
  assert.equal(s1.delivered, 1, "平台先标记已发货也不能漏采购");
  const old = fakeDeps({ orders: [{ tradeNo: "T2", goodsNo: "G1", quantity: 1, statusText: "已完成", createdAt: 1_700_000_000_000 - 72 * 3600_000, buyerInput: "", raw: {} }] });
  const s2 = await processShop16688(cfg(), old.deps);
  assert.equal(s2.skipped, 1);
  assert.equal(old.calls.fulfill, 0);
  assert.match(s2.skipReasons[0], /48小时/);
});

test("未付款/取消单跳过并记诊断", async () => {
  const { rows, calls, deps } = fakeDeps({ orders: [{ tradeNo: "T1", goodsNo: "G1", quantity: 1, statusText: "待付款", createdAt: 1_700_000_000_000, buyerInput: "", raw: {} }] });
  const s = await processShop16688(cfg(), deps);
  assert.equal(s.skipped, 1);
  assert.equal(rows.size, 0);
  assert.equal(calls.fulfill, 0);
});

/* ---------------- 差价护栏 ---------------- */

test("差价护栏：毛利不足挂起不采购", async () => {
  // 售价 ¥100、毛利率 10% → 进价须 ≤¥90；预估 ¥95 → 挂起
  const { rows, calls, deps } = fakeDeps({ est: 9500 });
  const s = await processShop16688(cfg(), deps);
  assert.equal(rows.get("T1").status, "parked");
  assert.match(rows.get("T1").error, /差价不足/);
  assert.equal(calls.fulfill, 0, "差价不足绝不采购");
  assert.equal(s.delivered, 0);
  assert.ok(calls.notify.some(([k]) => k === "parked"));
});

test("差价护栏：刚好达标放行（进价 = 售价×90%）", async () => {
  const { rows, calls, deps } = fakeDeps({ est: 9000 });
  const s = await processShop16688(cfg(), deps);
  assert.equal(s.delivered, 1);
  assert.equal(rows.get("T1").status, "delivered");
  assert.equal(calls.fulfill, 1);
  // guardCheck 边界：9000 达标、9001 不达标
  const base = { maxCostCents: 20000, dailyCapCents: 50000, dailySpentCents: 0, saleTotalCents: 10000, minMarginPercent: 10 };
  assert.equal(guardCheck({ ...base, estCostCents: 9000 }).ok, true);
  assert.equal(guardCheck({ ...base, estCostCents: 9001 }).ok, false);
});

test("差价护栏：缺 sale_price_cents fail-closed 挂起", async () => {
  const { rows, calls, deps } = fakeDeps();
  const s = await processShop16688(cfg({ mapping: { G1: { productId: 7, optionId: 0, delivery: "manual" } } }), deps);
  assert.equal(rows.get("T1").status, "parked");
  assert.match(rows.get("T1").error, /sale_price_cents/);
  assert.equal(calls.fulfill, 0, "缺售价绝不采购");
  assert.equal(s.delivered, 0);
  // dry-run 同样挂起记录（seen），不采购
  const d = fakeDeps();
  await processShop16688(cfg({ dryRun: true, mapping: { G1: { productId: 7, optionId: 0, delivery: "manual" } } }), d.deps);
  assert.equal(d.calls.fulfill, 0);
  assert.match(d.rows.get("T1").error, /sale_price_cents/);
});

test("差价护栏：数量按售价合计校验；实际成本超线发告警", async () => {
  // 2 件：售价合计 ¥200，进价线 ¥180；预估 ¥170 放行，但实际 ¥190 超线 → warning 通知、仍交付
  const orders = [{ tradeNo: "T1", goodsNo: "G1", quantity: 2, statusText: "待发货", buyerInput: "", raw: {} }];
  const { rows, calls, deps } = fakeDeps({
    orders, est: 17000,
    fulfillOutcome: { state: "delivered", content: "CARD-XYZ", costCents: 19000, error: "" },
  });
  const s = await processShop16688(cfg(), deps);
  assert.equal(s.delivered, 1);
  assert.equal(rows.get("T1").status, "delivered");
  const warn = calls.notify.find(([k]) => k === "warning");
  assert.ok(warn, "实际成本超线必须告警");
  assert.match(warn[2], /实际采购成本/);
});

test("fetch 绑定：传入裸全局 fetch（Workers 需 this=globalThis）不抛 Illegal invocation", async () => {
  // 模拟 Workers 全局 fetch：this 不是 globalThis 就抛 Illegal invocation
  function workersLikeFetch() {
    if (this !== globalThis) throw new TypeError("Illegal invocation: function called with incorrect `this` reference");
    return Promise.resolve(new Response(JSON.stringify({ code: 0, data: [] }), { status: 200 }));
  }
  const client = new Shop16688Client({ appId: "a", secret: "s" }, workersLikeFetch, "https://example.invalid");
  assert.deepEqual(await client.call("/openApi/order/list"), []);
});

test("order/list 参数变体：首变体空、次变体有单则采用；全空留原始摘要", async () => {
  let n = 0;
  const fakeFetch = async () => {
    n++;
    const body = n === 1
      ? { code: 0, data: { total: 0, list: [] } }
      : { code: 0, data: { total: 1, list: [{ trade_no: "FF1", goods_no: "G1", status: "已发货" }] } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const client = new Shop16688Client({ appId: "a", secret: "s" }, fakeFetch, "https://example.invalid");
  const orders = await client.listOrders("", 1700000000);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].tradeNo, "FF1");
  assert.equal(client.lastListSummary.rawCount, 1);
  assert.deepEqual(client.lastListSummary.params, { page: 1, page_size: 50 });

  const empty = new Shop16688Client({ appId: "a", secret: "s" },
    async () => new Response(JSON.stringify({ code: 0, msg: "ok", data: { total: 0, records: [] } }), { status: 200 }),
    "https://example.invalid");
  assert.deepEqual(await empty.listOrders("", 1700000000), []);
  assert.equal(empty.lastListSummary.rawCount, 0);
  assert.equal(empty.lastListSummary.total, 0);
});

test("order/list status 变体并集 + 信封 code/msg/dataShape 进诊断", async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    seen.push(body);
    // 只有 status=2 与 status="已发货" 有单（同一单），其余 data=null
    const hit = body.status === 2 || body.status === "已发货";
    const payload = hit
      ? { code: 0, msg: "success", data: { total: 1, list: [{ trade_no: "FF9", goods_no: "G1", status: "已发货" }] } }
      : { code: 200, msg: "ok", time: 1700000000, data: null };
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  const client = new Shop16688Client({ appId: "a", secret: "s" }, fakeFetch, "https://example.invalid");
  const orders = await client.listOrders("", 1700000000, ["G1"]);
  assert.equal(orders.length, 1, "status 变体并集去重后 1 单");
  assert.equal(orders[0].tradeNo, "FF9");
  assert.equal(client.lastListSummary.code, 0);
  assert.equal(client.lastListSummary.msg, "success");
  assert.equal(client.lastListSummary.dataShape.fields.total, 1);
  assert.equal(client.lastListSummary.dataShape.fields.list, "array(1)");
  const emptyAttempt = client.lastListSummary.attempts.find((a) => a.rawCount === 0);
  assert.equal(emptyAttempt.code, 200, "空响应也要露出信封 code");
  assert.equal(emptyAttempt.dataShape.type, "null");
  assert.ok(seen.some((b) => b.status === "待发货") && seen.some((b) => b.status === 1));
});

test("order/list 全空时按 goods_no 逐个查", async () => {
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const hit = body.goods_no === "G2";
    return new Response(JSON.stringify(hit
      ? { code: 0, data: [{ trade_no: "FF8", goods_no: "G2", status: "待发货" }] }
      : { code: 0, msg: "ok", data: null }), { status: 200 });
  };
  const client = new Shop16688Client({ appId: "a", secret: "s" }, fakeFetch, "https://example.invalid");
  const orders = await client.listOrders("", 1700000000, ["G1", "G2"]);
  assert.equal(orders.length, 1);
  assert.deepEqual(client.lastListSummary.params.goods_no, "G2");
});

test("probeOrder：info 直查解析 + 摘要不含买家输入原文", async () => {
  const fakeFetch = async (url) => new Response(JSON.stringify(
    url.endsWith("/order/info")
      ? { code: 0, msg: "ok", data: { trade_no: "FF7", goods_no: "G1", quantity: 1, status: "已发货", remark: "SECRET-CODE", pay_time: 1700000000 } }
      : { code: 0, msg: "ok", data: null },
  ), { status: 200 });
  const client = new Shop16688Client({ appId: "a", secret: "s" }, fakeFetch, "https://example.invalid");
  const probe = await client.probeOrder("FF7");
  assert.equal(probe.order.tradeNo, "FF7");
  assert.equal(probe.info.parsed.hasBuyerInput, true);
  assert.ok(!JSON.stringify({ info: probe.info, list: probe.list }).includes("SECRET-CODE"), "摘要不得含买家输入原文");
  assert.equal(probe.list.dataShape.type, "null");
});
