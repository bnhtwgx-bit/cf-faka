import { test, before } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { JSDOM } from "jsdom";

// DOMPurify 需要 window：在导入前端消毒模块前注入
const dom = new JSDOM("<!doctype html><html><body></body></html>");
(globalThis as any).window = dom.window;

const { shop } = await import("../src/server/routes/shop.ts");
const { hashQueryPassword } = await import("../src/server/services/ratelimit.ts");
const { stripDangerousHtml } = await import("../src/server/services/sanitize.ts");
const { sanitizeHtml } = await import("../src/web/lib/sanitize.ts");

const SECRET = "test-jwt-secret";
const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER, window_start INTEGER, locked_until INTEGER);
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY, order_no TEXT, product_id INTEGER, product_name TEXT, quantity INTEGER,
    unit_price INTEGER, discount INTEGER, total INTEGER, contact TEXT, query_password TEXT,
    buyer_input TEXT, channel_id INTEGER, channel_name TEXT, status TEXT,
    created_at INTEGER, paid_at INTEGER, expires_at INTEGER, delivery TEXT, options TEXT
  );
`);
const db = {
  async all(sql: string, params: any[] = []) { return sqlite.prepare(sql).all(...params); },
  async first(sql: string, params: any[] = []) { return sqlite.prepare(sql).get(...params) ?? null; },
  async run(sql: string, params: any[] = []) {
    const r = sqlite.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  },
  async batch(stmts: { sql: string; params?: any[] }[]) { for (const s of stmts) await db.run(s.sql, s.params); },
};
const platform = { db, clientIp: () => "127.0.0.1", waitUntil: () => {}, storage: {}, sendMail: async () => {} };
const app = new Hono<any>();
app.use("*", async (c, next) => { c.set("platform", platform); await next(); });
app.route("/api", shop);

async function query(keyword: string, password = "") {
  const res = await app.request("/api/orders/query", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ keyword, password }),
  });
  return { status: res.status, body: await res.json() as any };
}

before(async () => {
  sqlite.prepare("INSERT INTO settings VALUES ('jwt_secret', ?)").run(SECRET);
  const ins = sqlite.prepare(`INSERT INTO orders (order_no, product_id, product_name, quantity, unit_price, discount, total,
    contact, query_password, buyer_input, channel_id, channel_name, status, created_at, paid_at, expires_at, delivery, options)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  // A：未设查询密码
  ins.run("ORD_A", 1, "商品A", 1, 100, 0, 100, "buyer@example.com", "", "invite-code-A", 1, "支付宝", "completed", 1, 2, 3, "CARD-SECRET-A", null);
  // B：设了查询密码 pw123
  ins.run("ORD_B", 1, "商品B", 1, 200, 0, 200, "buyer@example.com", await hashQueryPassword("pw123", SECRET), "invite-code-B", 1, "支付宝", "completed", 1, 2, 3, "CARD-SECRET-B", null);
});

test("凭联系方式查询只返回脱敏摘要，不含卡密/token/买家填写", async () => {
  const { body } = await query("buyer@example.com");
  assert.equal(body.orders.length, 2);
  for (const o of body.orders) {
    assert.equal(o.delivery, "");
    assert.equal(o.buyer_input, "");
    assert.equal(o.token, undefined);
    assert.equal(o.detail_locked, true);
    assert.ok(!o.contact.includes("buyer@"), "联系方式应脱敏");
    assert.ok(o.product_name && o.total > 0 && o.status, "摘要字段保留");
  }
  assert.ok(!JSON.stringify(body).includes("CARD-SECRET"));
});

test("订单号但未设查询密码：仍只给摘要", async () => {
  const { body } = await query("ORD_A");
  assert.equal(body.orders[0].delivery, "");
  assert.equal(body.orders[0].token, undefined);
});

test("订单号 + 正确查询密码：返回完整卡密与 token", async () => {
  const { body } = await query("ORD_B", "pw123");
  assert.equal(body.orders[0].delivery, "CARD-SECRET-B");
  assert.ok(body.orders[0].token);
  assert.equal(body.orders[0].detail_locked, false);
});

test("联系方式 + 正确查询密码：仍只给摘要", async () => {
  const { body } = await query("buyer@example.com", "pw123");
  assert.ok(!JSON.stringify(body).includes("CARD-SECRET"));
  assert.ok(body.orders.every((o: any) => o.token === undefined));
});

test("订单号 + 错误密码：摘要且 need_password=1", async () => {
  const { body } = await query("ORD_B", "wrong");
  assert.equal(body.orders[0].delivery, "");
  assert.equal(body.need_password, 1);
});

test("GET 订单详情：无 token 无卡密，有 token 有卡密", async () => {
  const noTok = await (await app.request("/api/orders/ORD_B")).json() as any;
  assert.equal(noTok.delivery, "");
  const { body } = await query("ORD_B", "pw123");
  const withTok = await (await app.request(`/api/orders/ORD_B?token=${body.orders[0].token}`)).json() as any;
  assert.equal(withTok.delivery, "CARD-SECRET-B");
});

test("DOMPurify 消毒：剥脚本/事件/javascript:，保留排版与安全链接", () => {
  const dirty = `<p onclick="alert(1)"><strong>质保30天</strong></p><script>alert(1)</script>
    <img src="https://x.example/a.png" onerror="alert(1)">
    <a href="javascript:alert(1)">坏链接</a>
    <a href="https://example.com/help">教程</a>
    <iframe src="https://evil.example"></iframe><ul><li>第一条</li></ul>`;
  const clean = sanitizeHtml(dirty);
  assert.ok(!/<script/i.test(clean));
  assert.ok(!/onclick|onerror/i.test(clean));
  assert.ok(!/javascript:/i.test(clean));
  assert.ok(!/<iframe/i.test(clean));
  assert.ok(clean.includes("<strong>质保30天</strong>"));
  assert.ok(clean.includes("<li>第一条</li>"));
  assert.ok(clean.includes('href="https://example.com/help"'));
  assert.ok(clean.includes('rel="noopener noreferrer"'));
  assert.ok(clean.includes('src="https://x.example/a.png"'));
});

test("服务端 stripDangerousHtml：剥危险标签/事件/协议，保留正常内容", () => {
  const clean = stripDangerousHtml(`<p>说明</p><script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>`);
  assert.ok(!/<script/i.test(clean));
  assert.ok(!/onerror/i.test(clean));
  assert.ok(!/javascript:/i.test(clean));
  assert.ok(clean.includes("<p>说明</p>"));
});
