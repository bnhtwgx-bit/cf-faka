// 卡密小店自动发货核心单测：node --test test/kmdian.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseKmdianConfig, extractKmdianOrders, splitCards, processKmdian, KmdianClient,
} from "../src/server/services/kmdian-core.ts";

test("配置：默认关+dry-run，开启缺密钥/映射报错，manual 可无 product_id", () => {
  const { config } = parseKmdianConfig({});
  assert.equal(config.enabled, false);
  assert.equal(config.dryRun, true);
  assert.ok(parseKmdianConfig({ kmdian_enabled: "1" }).errors.length >= 2);
  const ok = parseKmdianConfig({
    kmdian_enabled: "1", kmdian_dry_run: "0", kmdian_api_key: "app.secret",
    kmdian_mapping: '{"KM1":{"product_id":17,"mode":"stock","target_stock":5,"sale_price_cents":690},"KM2":{"mode":"manual","sale_price_cents":9900}}',
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.mapping.KM1.mode, "stock");
  assert.equal(ok.config.mapping.KM1.targetStock, 5);
  assert.equal(ok.config.mapping.KM2.mode, "manual");
});

test("订单解析与卡密拆分", () => {
  const orders = extractKmdianOrders({ list: [{ order_no: "T1", goods_no: "KM1", quantity: 2, remark: "CODE42" }] });
  assert.equal(orders[0].buyerInput, "CODE42");
  assert.deepEqual(splitCards("a----1\n\nb----2", 2), ["a----1", "b----2"]);
  assert.deepEqual(splitCards("only", 1), ["only"]);
});

test("客户端：X-Api-Key 头与导入卡密路径", async () => {
  const calls = [];
  const client = new KmdianClient("app.secret", async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ data: { list: [] } }), { status: 200 });
  });
  await client.listPaidOrders();
  assert.match(calls[0].url, /\/orders\?paid_only=1/);
  assert.equal(calls[0].init.headers["x-api-key"], "app.secret");
  assert.equal(calls[0].init.headers["user-agent"], "cf-faka/1.0");
  await client.addCards("KM1", ["c1"]);
  assert.match(calls[1].url, /\/products\/KM1\/cards$/);
  assert.deepEqual(JSON.parse(calls[1].init.body), { cards: ["c1"] });
});

function makeDeps(over = {}) {
  const rows = new Map(); const stock = new Map(); const notes = []; const added = [];
  const deps = {
    rows, stock, notes, added,
    store: {
      getRow: async (t) => rows.get(t) ?? null,
      insertRow: async (r) => rows.has(r.trade_no) ? false : (rows.set(r.trade_no, { ...r }), true),
      updateRow: async (t, p) => rows.set(t, { ...rows.get(t), ...p }),
      updateRowIf: async (t, from, p) => { const r = rows.get(t); if (!r || !from.includes(r.status)) return false; rows.set(t, { ...r, ...p }); return true; },
      listInFlight: async () => [...rows.values()].filter((r) => ["purchasing", "delivered_content"].includes(r.status)),
      dailySpentCents: async () => 0,
      createInternalOrder: async () => {},
      getStock: async (g) => stock.get(g) ?? null,
      saveStock: async (s) => stock.set(s.goods_no, { ...s }),
    },
    client: {
      listPaidOrders: async () => over.orders ?? [],
      addCards: async (g, cards) => { if (over.addFail) throw new Error("timeout"); added.push({ g, cards }); },
    },
    fulfill: async () => over.fulfill ?? { state: "delivered", content: "user----pass----2FA", costCents: 50, error: "" },
    estimateCost: async () => over.est ?? 50,
    productInfo: async () => over.product ?? { name: "Muse成品", inputLabel: "", deliveryType: "auto" },
    notify: (kind, row, detail) => notes.push({ kind, trade: row.trade_no, detail }),
    now: () => 1_700_000_000_000,
  };
  return deps;
}
const cfg = (mapping, extra = {}) => parseKmdianConfig({
  kmdian_enabled: "1", kmdian_dry_run: "0", kmdian_api_key: "a.s",
  kmdian_mapping: JSON.stringify(mapping), ...extra,
}).config;

test("semi：采购后通知、幂等不重复", async () => {
  const deps = makeDeps({ orders: [{ tradeNo: "T1", goodsNo: "KM1", quantity: 1, buyerInput: "", buyerContact: "", title: "", createdAt: 0, raw: {} }] });
  const c = cfg({ KM1: { product_id: 17, mode: "semi", sale_price_cents: 690 } });
  const s1 = await processKmdian(c, deps);
  assert.equal(s1.delivered, 1);
  assert.equal(deps.rows.get("T1").status, "notified");
  assert.equal(deps.notes.filter((n) => n.kind === "delivered").length, 1);
  const s2 = await processKmdian(c, deps);
  assert.equal(s2.delivered, 0, "重复轮询不重复采购/通知");
});

test("semi：差价不足挂起不采购", async () => {
  const deps = makeDeps({ est: 650, orders: [{ tradeNo: "T1", goodsNo: "KM1", quantity: 1, buyerInput: "", buyerContact: "", title: "", createdAt: 0, raw: {} }] });
  const s = await processKmdian(cfg({ KM1: { product_id: 17, mode: "semi", sale_price_cents: 690 } }), deps);
  assert.equal(s.parked, 1);
  assert.equal(deps.rows.get("T1").status, "parked");
});

test("manual：只通知不采购", async () => {
  const deps = makeDeps({ orders: [{ tradeNo: "T9", goodsNo: "KM9", quantity: 1, buyerInput: "", buyerContact: "", title: "", createdAt: 0, raw: {} }] });
  const s = await processKmdian(cfg({ KM9: { mode: "manual", sale_price_cents: 9900 } }), deps);
  assert.equal(s.scanned, 1);
  assert.equal(deps.notes[0].kind, "manual_order");
});

test("stock：售出记账 + 自动补货导入", async () => {
  const deps = makeDeps({
    orders: [{ tradeNo: "T1", goodsNo: "KM1", quantity: 1, buyerInput: "", buyerContact: "", title: "", createdAt: 0, raw: {} }],
    fulfill: { state: "delivered", content: "a----1\n\nb----2\n\nc----3", costCents: 150, error: "" },
    est: 150,
  });
  deps.stock.set("KM1", { goods_no: "KM1", imported: 3, sold: 0, pending_content: "", updated_at: 0 });
  const s = await processKmdian(cfg({ KM1: { product_id: 17, mode: "stock", target_stock: 3, sale_price_cents: 690 } }), deps);
  assert.equal(deps.stock.get("KM1").sold, 1);
  // need = 3-(3-1)=1，导入拆出的卡
  assert.equal(s.restocked, 1);
  assert.equal(deps.added.length, 1);
  assert.equal(deps.stock.get("KM1").imported, 4);
});

test("stock：导入失败停下转人工、pending 防重导", async () => {
  const deps = makeDeps({ addFail: true, est: 50 });
  const c = cfg({ KM1: { product_id: 17, mode: "stock", target_stock: 1, sale_price_cents: 690 } });
  await processKmdian(c, deps);
  assert.ok(deps.stock.get("KM1").pending_content);
  const s2 = await processKmdian(c, deps);
  assert.equal(s2.restocked, 0);
  assert.equal(deps.added.length, 0);
});

test("dry-run：不采购不导入", async () => {
  const deps = makeDeps({ orders: [{ tradeNo: "T1", goodsNo: "KM1", quantity: 1, buyerInput: "", buyerContact: "", title: "", createdAt: 0, raw: {} }] });
  const c = cfg({ KM1: { product_id: 17, mode: "semi", sale_price_cents: 690 } }, { kmdian_dry_run: "1" });
  const s = await processKmdian(c, deps);
  assert.equal(s.delivered, 0);
  assert.equal(deps.rows.get("T1").error, "dry-run：未采购");
});

test("stock：导入400确定性拒绝后只重导不重买", async () => {
  const { KmdianApiError } = await import("../src/server/services/kmdian-core.ts");
  let buys = 0;
  const deps = makeDeps({ est: 250, fulfill: { state: "delivered", content: "a\n\nb\n\nc\n\nd\n\ne", costCents: 250, error: "" } });
  deps.fulfill = async () => { buys++; return { state: "delivered", content: "a\n\nb\n\nc", costCents: 150, error: "" }; };
  let fail = true;
  deps.client.addCards = async (g, cards) => { if (fail) throw new KmdianApiError("卡密小店 HTTP 400（/products/KM1/cards）：非卡密发货", false); deps.added.push({ g, cards }); };
  deps.client.availableCards = async () => 0;
  const c = cfg({ KM1: { product_id: 17, mode: "stock", target_stock: 5, sale_price_cents: 690 } });
  await processKmdian(c, deps);
  assert.equal(deps.added.length, 0);
  fail = false;
  const s2 = await processKmdian(c, deps);
  assert.equal(s2.restocked, 3);
  assert.equal(buys, 1, "重导不重复采购");
  assert.equal(deps.stock.get("KM1").imported, 3);
  assert.equal(deps.stock.get("KM1").pending_content, "");
});
