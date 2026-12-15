import type { DB } from "../platform";
import { stripDangerousHtml } from "./sanitize";

export const DEFAULT_SETTINGS = {
  site_name: "发卡商城",
  site_description: "自动发货 · 安全快捷",
  site_notice: "",
  site_footer: "",
  site_url: "",
  logo: "",
  order_expire_minutes: "15",
  contact_type: "email", // email | any
  smtp_host: "",
  smtp_port: "465",
  smtp_secure: "1",
  smtp_user: "",
  smtp_pass: "",
  smtp_from: "",
  admin_email: "",
  // 商城装修（JSON）
  theme: "",
  // 下单人机验证（Cloudflare Turnstile）
  turnstile_enabled: "0",
  turnstile_site_key: "",
  turnstile_secret_key: "",
  // 供货 API 总开关
  supply_api_enabled: "0",
  // 16688 自动发货（默认关 + 默认 dry-run；secret 只存 settings，不进日志）
  shop16688_enabled: "0",
  shop16688_dry_run: "1",
  shop16688_app_id: "",
  shop16688_secret: "",
  shop16688_mapping: "",
  shop16688_max_cost_cents: "20000",
  shop16688_daily_cap_cents: "50000",
  shop16688_pending_status: "",
  shop16688_api_base: "", // 空=直连16688；填 relay 地址（含密钥前缀）则经 Mac 转发，避开 EdgeOne WAF 对机房出口的拦截
  shop16688_min_margin_percent: "10",
  shop16688_last_poll: "", // 诊断：最近一次轮询摘要 JSON（无密钥）
  // 卡密小店自动发货（默认关 + 默认 dry-run；api_key 只存 settings，不进日志）
  kmdian_enabled: "0",
  kmdian_dry_run: "1",
  kmdian_api_key: "",
  kmdian_mapping: "",
  kmdian_max_cost_cents: "20000",
  kmdian_daily_cap_cents: "50000",
  kmdian_api_base: "",
  kmdian_min_margin_percent: "10",
  kmdian_last_poll: "",
  // 防爆破（始终开启，可调整频率）
  rl_query_rpm: "20",
  rl_query_max_fails: "5",
  rl_query_window: "15",
  rl_query_lock: "15",
  rl_login_max_fails: "5",
  rl_login_window: "15",
  rl_login_lock: "30",
  rl_coupon_max_fails: "10",
  rl_coupon_window: "15",
  rl_coupon_lock: "15",
};

export type Settings = typeof DEFAULT_SETTINGS & { jwt_secret: string };

export const PUBLIC_KEYS = [
  "site_name",
  "site_description",
  "site_notice",
  "site_footer",
  "logo",
  "contact_type",
  "order_expire_minutes",
  "theme",
  "turnstile_enabled",
  "turnstile_site_key",
] as const;

/** 允许后台修改的键 */
export const EDITABLE_KEYS = Object.keys(DEFAULT_SETTINGS);

const cache = new WeakMap<DB, { at: number; value: Settings }>();

export async function getSettings(db: DB): Promise<Settings> {
  const hit = cache.get(db);
  if (hit && Date.now() - hit.at < 10_000) return hit.value;
  const rows = await db.all<{ key: string; value: string }>(`SELECT key, value FROM settings`);
  const map: Record<string, string> = { ...DEFAULT_SETTINGS };
  for (const r of rows) map[r.key] = r.value;
  if (!map.jwt_secret) {
    const secret = randomString(48);
    await db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('jwt_secret', ?)`, [secret]);
    const row = await db.first<{ value: string }>(`SELECT value FROM settings WHERE key='jwt_secret'`);
    map.jwt_secret = row?.value ?? secret;
  }
  const value = map as Settings;
  cache.set(db, { at: Date.now(), value });
  return value;
}

export async function saveSettings(db: DB, patch: Record<string, string>) {
  const entries = Object.entries(patch).filter(([k]) => EDITABLE_KEYS.includes(k));
  if (!entries.length) return;
  await db.batch(
    entries.map(([k, v]) => ({
      sql: `INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      params: [k, k === "site_notice" || k === "site_footer" ? stripDangerousHtml(String(v ?? "")) : String(v ?? "")],
    })),
  );
  cache.delete(db);
}

export function randomString(len: number, alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789") {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let s = "";
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return s;
}
