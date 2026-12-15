import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2, Save } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Field, ImageInput, PageHeader, SimpleSelect } from "@/components/common";
import { api } from "@/lib/api";
import { useSite } from "@/lib/site";

export default function SettingsPage() {
  const { reload: reloadSite } = useSite();
  const [s, setS] = useState<Record<string, string> | null>(null);
  const [saving, setSaving] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [pwd, setPwd] = useState({ username: "", old_password: "", new_password: "" });
  const [diag, setDiag] = useState<any>(null);
  const [kmDiag, setKmDiag] = useState<any>(null);
  const [kmPolling, setKmPolling] = useState(false);
  const [polling, setPolling] = useState(false);

  useEffect(() => {
    api<Record<string, string>>("/api/admin/settings").then(setS);
    api<{ username: string }>("/api/admin/me").then((m) => setPwd((p) => ({ ...p, username: m.username })));
    api<any>("/api/admin/shop16688/diagnostic").then(setDiag).catch(() => {});
    api<any>("/api/admin/kmdian/diagnostic").then(setKmDiag).catch(() => {});
  }, []);
  if (!s) return null;
  const set = (k: string) => (e: { target: { value: string } }) => setS({ ...s, [k]: e.target.value });

  const save = async () => {
    if (s.turnstile_enabled === "1" && (!s.turnstile_site_key.trim() || !s.turnstile_secret_key.trim())) {
      return toast.error("开启下单验证需要填写 Site Key 和 Secret Key");
    }
    setSaving(true);
    try {
      await api("/api/admin/settings", { json: s });
      toast.success("已保存");
      reloadSite();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="系统设置" actions={<Button onClick={save} disabled={saving}>{saving ? <Loader2 className="animate-spin" /> : <Save />}保存设置</Button>} />
      <Card>
        <CardHeader><CardTitle>站点信息</CardTitle></CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="站点名称"><Input value={s.site_name} onChange={set("site_name")} /></Field>
          <Field label="站点地址" hint="用于支付回调和邮件链接，留空则自动识别。例：https://shop.example.com"><Input value={s.site_url} onChange={set("site_url")} /></Field>
          <Field label="副标题" className="sm:col-span-2"><Input value={s.site_description} onChange={set("site_description")} /></Field>
          <Field label="Logo" className="sm:col-span-2"><ImageInput value={s.logo} onChange={(v) => setS({ ...s, logo: v })} /></Field>
          <Field label="首页公告（支持 HTML）" className="sm:col-span-2"><Textarea rows={4} value={s.site_notice} onChange={set("site_notice")} /></Field>
          <Field label="页脚（支持 HTML）" className="sm:col-span-2"><Textarea rows={2} value={s.site_footer} onChange={set("site_footer")} /></Field>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>订单</CardTitle></CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="未支付订单过期时间（分钟）"><Input type="number" value={s.order_expire_minutes} onChange={set("order_expire_minutes")} /></Field>
          <Field label="买家联系方式">
            <SimpleSelect value={s.contact_type} onChange={(v) => setS({ ...s, contact_type: v })} options={[{ value: "email", label: "必须为邮箱" }, { value: "any", label: "任意（QQ / 手机号等）" }]} />
          </Field>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>下单验证（Cloudflare Turnstile）</CardTitle>
          <CardDescription>
            开启后买家下单前需通过人机验证，可防止机器人刷单、占用库存和优惠券。在{" "}
            <a className="underline" href="https://dash.cloudflare.com/?to=/:account/turnstile" target="_blank">Cloudflare 控制台 → Turnstile</a>{" "}
            添加站点并获取密钥，域名需填写本商城的域名。
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="flex items-center gap-3 sm:col-span-2">
            <Switch checked={s.turnstile_enabled === "1"} onCheckedChange={(v) => setS({ ...s, turnstile_enabled: v ? "1" : "0" })} />开启下单验证
          </div>
          <Field label="站点密钥 Site Key"><Input value={s.turnstile_site_key} onChange={set("turnstile_site_key")} placeholder="0x4AAAAAAA..." /></Field>
          <Field label="密钥 Secret Key"><Input type="password" value={s.turnstile_secret_key} onChange={set("turnstile_secret_key")} placeholder="0x4AAAAAAA..." /></Field>
          <p className="text-muted-foreground text-xs sm:col-span-2">
            本地测试可使用官方测试密钥：Site Key <code>1x00000000000000000000AA</code>、Secret Key <code>1x0000000000000000000000000000000AA</code>（总是通过）。
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>16688 自动发货</CardTitle>
          <CardDescription>
            轮询 16688 待发货订单，按映射表向上游采购并交付。默认关闭；开启后先保持 dry-run
            只记录不采购，核对订单解析无误后再关 dry-run。App Secret 在 16688 后台「开放平台」获取，
            只存本站数据库、不回显。映射为 JSON：{"{"}"16688商品编号": {"{"}"product_id": 本站商品ID, "option_id": 0, "delivery": "manual"{"}"}{"}"}；
            delivery=card 表示加卡密交付（商品须为卡密类型），manual 只标记发货、内容需联系买家。
            每条映射必须填 sale_price_cents（16688 售价，分/件）：差价护栏要求预估进价 ≤ 售价×(1−最小毛利率) 才采购，
            没填售价或差价不足一律挂起不采购。
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="flex items-center gap-3">
            <Switch checked={s.shop16688_enabled === "1"} onCheckedChange={(v) => setS({ ...s, shop16688_enabled: v ? "1" : "0" })} />开启自动发货轮询
          </div>
          <div className="flex items-center gap-3">
            <Switch checked={s.shop16688_dry_run !== "0"} onCheckedChange={(v) => setS({ ...s, shop16688_dry_run: v ? "1" : "0" })} />dry-run（只记录不采购）
          </div>
          <Field label="App ID"><Input value={s.shop16688_app_id} onChange={set("shop16688_app_id")} /></Field>
          <Field label="App Secret" hint="已设置时显示掩码，不修改请勿改动"><Input type="password" value={s.shop16688_secret} onChange={set("shop16688_secret")} /></Field>
          <Field label="单笔成本上限（分）"><Input type="number" value={s.shop16688_max_cost_cents} onChange={set("shop16688_max_cost_cents")} /></Field>
          <Field label="每日采购上限（分）"><Input type="number" value={s.shop16688_daily_cap_cents} onChange={set("shop16688_daily_cap_cents")} /></Field>
          <Field label="最小毛利率（%）" hint="预估进价须 ≤ 售价×(1−该值%) 才采购，默认 10"><Input type="number" value={s.shop16688_min_margin_percent} onChange={set("shop16688_min_margin_percent")} /></Field>
          <Field label="API 基址（relay）" hint="留空直连16688；机房出口被WAF拦时填 Mac relay 地址（含密钥前缀），已设置显示掩码"><Input type="password" value={s.shop16688_api_base} onChange={set("shop16688_api_base")} placeholder="https://…ts.net/<密钥前缀>" /></Field>
          <Field label="待发货 status 取值" hint="留空则按状态文本过滤；填数字则传给 order/list"><Input value={s.shop16688_pending_status} onChange={set("shop16688_pending_status")} /></Field>
          <Field label="商品映射 JSON" className="sm:col-span-2"><Textarea rows={4} value={s.shop16688_mapping} onChange={set("shop16688_mapping")} placeholder='{"G59485522":{"product_id":1,"delivery":"manual","sale_price_cents":16900}}' /></Field>
          <div className="sm:col-span-2 space-y-2">
            <Button type="button" variant="outline" disabled={polling} onClick={async () => {
              setPolling(true);
              try { const r = await api<any>("/api/admin/shop16688/poll-now", { json: {} }); setDiag(r.diagnostic); toast.success("已立即轮询一轮"); }
              catch (e: any) { toast.error(e.message); } finally { setPolling(false); }
            }}>{polling ? <Loader2 className="animate-spin" /> : null}立即轮询并看诊断</Button>
            {diag && <pre className="bg-muted overflow-auto rounded p-3 text-xs whitespace-pre-wrap">{JSON.stringify(diag, null, 2)}</pre>}
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>卡密小店自动发货</CardTitle>
          <CardDescription>
            轮询卡密小店已支付订单。模式：stock=预置卡密库存真自动（平台秒发、本站自动补货）；
            semi=自动采购后通知店主经 QQ 发货（平台无发货接口）；manual=只通知人工处理。
            默认关闭 + dry-run。API Key 在卡密小店店主中心创建，格式 app_id.secret，只存本站数据库、不回显。
            映射 JSON 每条须填 sale_price_cents（售价，分/件），差价不足一律挂起不采购。
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <div className="flex items-center gap-3">
            <Switch checked={s.kmdian_enabled === "1"} onCheckedChange={(v) => setS({ ...s, kmdian_enabled: v ? "1" : "0" })} />开启自动发货轮询
          </div>
          <div className="flex items-center gap-3">
            <Switch checked={s.kmdian_dry_run !== "0"} onCheckedChange={(v) => setS({ ...s, kmdian_dry_run: v ? "1" : "0" })} />dry-run（只记录不采购）
          </div>
          <Field label="API Key" hint="已设置时显示掩码，不修改请勿改动" className="sm:col-span-2"><Input type="password" value={s.kmdian_api_key} onChange={set("kmdian_api_key")} placeholder="app_id.secret" /></Field>
          <Field label="单笔成本上限（分）"><Input type="number" value={s.kmdian_max_cost_cents} onChange={set("kmdian_max_cost_cents")} /></Field>
          <Field label="每日采购上限（分）"><Input type="number" value={s.kmdian_daily_cap_cents} onChange={set("kmdian_daily_cap_cents")} /></Field>
          <Field label="最小毛利率（%）"><Input type="number" value={s.kmdian_min_margin_percent} onChange={set("kmdian_min_margin_percent")} /></Field>
          <Field label="商品映射 JSON" className="sm:col-span-2"><Textarea rows={4} value={s.kmdian_mapping} onChange={set("kmdian_mapping")} placeholder='{"KM79749416":{"product_id":17,"mode":"stock","target_stock":5,"sale_price_cents":690}}' /></Field>
          <div className="sm:col-span-2 space-y-2">
            <Button type="button" variant="outline" disabled={kmPolling} onClick={async () => {
              setKmPolling(true);
              try { const r = await api<any>("/api/admin/kmdian/poll-now", { json: {} }); setKmDiag(r.diagnostic); toast.success("已立即轮询一轮"); }
              catch (e: any) { toast.error(e.message); } finally { setKmPolling(false); }
            }}>{kmPolling ? <Loader2 className="animate-spin" /> : null}立即轮询并看诊断</Button>
            {kmDiag && <pre className="bg-muted overflow-auto rounded p-3 text-xs whitespace-pre-wrap">{JSON.stringify(kmDiag, null, 2)}</pre>}
          </div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>防爆破</CardTitle>
          <CardDescription>
            始终开启，与是否开启人机验证无关。在设定时间内失败次数达到上限后，对应的 IP（以及被查询的订单号/邮箱、被尝试的管理员用户名）会被锁定一段时间。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <RateRow title="订单查询" desc="查询不到订单、或查询密码错误都算失败；按 IP 和被查询的订单号 / 联系方式分别计数" s={s} set={set} prefix="rl_query" />
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground w-20 shrink-0">查询频率</span>
            每个 IP 每分钟最多查询
            <Input type="number" min={1} className="h-8 w-20" value={s.rl_query_rpm} onChange={set("rl_query_rpm")} />次
          </div>
          <RateRow title="后台登录" desc="密码错误算失败；按 IP 计数，另按用户名以 3 倍阈值计数。最近 30 天在同一 IP 成功登录过的管理员不受用户名锁定影响，避免被他人恶意锁死" s={s} set={set} prefix="rl_login" />
          <RateRow title="优惠码" desc="校验或下单时优惠码无效算失败，按 IP 计数，防止枚举优惠码" s={s} set={set} prefix="rl_coupon" />
          <p className="text-muted-foreground text-xs">
            Docker 部署在反向代理之后时，请设置环境变量 TRUST_PROXY=1，否则所有访客会被识别为同一个 IP 而一起被锁定。
          </p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>邮件通知（SMTP）</CardTitle>
          <CardDescription>用于向买家发送卡密、向管理员发送待处理订单提醒</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="SMTP 服务器"><Input value={s.smtp_host} onChange={set("smtp_host")} placeholder="smtp.qq.com" /></Field>
          <Field label="端口"><Input value={s.smtp_port} onChange={set("smtp_port")} placeholder="465" /></Field>
          <Field label="用户名"><Input value={s.smtp_user} onChange={set("smtp_user")} /></Field>
          <Field label="密码 / 授权码"><Input type="password" value={s.smtp_pass} onChange={set("smtp_pass")} /></Field>
          <Field label="发件人" hint="留空使用用户名，可填 名称 <邮箱>"><Input value={s.smtp_from} onChange={set("smtp_from")} /></Field>
          <Field label="管理员邮箱" hint="接收待处理订单提醒"><Input value={s.admin_email} onChange={set("admin_email")} /></Field>
          <div className="flex items-center gap-3 sm:col-span-2">
            <Switch checked={s.smtp_secure === "1"} onCheckedChange={(v) => setS({ ...s, smtp_secure: v ? "1" : "0" })} />SSL/TLS（465 端口开启；587 端口关闭以使用 STARTTLS）
          </div>
          <div className="flex gap-2 sm:col-span-2">
            <Input placeholder="测试收件邮箱" value={testTo} onChange={(e) => setTestTo(e.target.value)} />
            <Button variant="outline" onClick={async () => {
              try { await api("/api/admin/mail/test", { json: { to: testTo } }); toast.success("测试邮件已发送"); } catch (e: any) { toast.error(e.message); }
            }}>发送测试</Button>
          </div>
          <p className="text-muted-foreground text-xs sm:col-span-2">请先保存设置再发送测试邮件。Cloudflare Workers 不允许连接 25 端口，请使用 465 或 587。</p>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>管理员账号</CardTitle></CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <Field label="用户名"><Input value={pwd.username} onChange={(e) => setPwd({ ...pwd, username: e.target.value })} /></Field>
          <Field label="原密码"><Input type="password" value={pwd.old_password} onChange={(e) => setPwd({ ...pwd, old_password: e.target.value })} /></Field>
          <Field label="新密码"><Input type="password" value={pwd.new_password} onChange={(e) => setPwd({ ...pwd, new_password: e.target.value })} /></Field>
          <div className="sm:col-span-3">
            <Button variant="outline" onClick={async () => {
              try { await api("/api/admin/password", { json: pwd }); toast.success("已修改"); setPwd({ ...pwd, old_password: "", new_password: "" }); } catch (e: any) { toast.error(e.message); }
            }}>修改账号密码</Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

function RateRow({ title, desc, s, set, prefix }: { title: string; desc: string; s: Record<string, string>; set: (k: string) => (e: { target: { value: string } }) => void; prefix: string }) {
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="w-20 shrink-0 font-medium">{title}</span>
        <Input type="number" min={1} className="h-8 w-20" value={s[`${prefix}_window`]} onChange={set(`${prefix}_window`)} />分钟内失败
        <Input type="number" min={1} className="h-8 w-20" value={s[`${prefix}_max_fails`]} onChange={set(`${prefix}_max_fails`)} />次，锁定
        <Input type="number" min={1} className="h-8 w-20" value={s[`${prefix}_lock`]} onChange={set(`${prefix}_lock`)} />分钟
      </div>
      <p className="text-muted-foreground pl-[5.5rem] text-xs">{desc}</p>
    </div>
  );
}
