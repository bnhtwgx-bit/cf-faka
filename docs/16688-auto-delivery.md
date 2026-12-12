# 16688 自动发货

16688 店铺订单付款后，本站定时轮询（Worker cron 每 5 分钟 / Node 每分钟）待发货订单，
按映射表找到本站商品，复用现有上游采购（`fulfillParts`，含多货源优先级与失败切换）买货，
再把交付内容发回 16688。**默认关闭、默认 dry-run**，不配置就完全不运行。

## 启用步骤

1. 部署本版本（启动时自动建 `shop16688_orders` 表，迁移 v6）。
2. 后台 → 系统设置 →「16688 自动发货」：
   - App ID / App Secret：从 16688 后台「开放平台」复制粘贴（后台对后台，不要经过聊天）。
     Secret 只存本站数据库，后台不回显明文（显示 `********`，不改请勿动）。
   - 商品映射 JSON，键为 16688 商品编号，值为本站商品：
     ```json
     {
       "G59485522": { "product_id": 12, "delivery": "manual", "sale_price_cents": 16900 },
       "G89099853": { "product_id": 9, "delivery": "card", "max_cost_cents": 15000, "sale_price_cents": 12900 }
     }
     ```
     `option_id` 可选（规格 ID，默认 0）；`max_cost_cents` 可选（该商品单笔上限，覆盖全局）；
     **`sale_price_cents` 必填（16688 售价，分/件）**，差价护栏用，见下。
   - 单笔成本上限 / 每日采购上限（分）：默认 ¥200 / ¥500，按预估进价拦截。
   - 最小毛利率（%）：默认 10。**差价护栏：预估进价 ≤ 售价合计（sale_price_cents×数量）×(1−最小毛利率) 才采购**；
     映射没填 `sale_price_cents` 或差价不足 → `parked` 挂起并通知，绝不采购（fail-closed）。
     实际采购成本回来后若超线（货源切换变贵），货已买无法退，但会发告警通知店主核对进价。
   - 待发货 status 取值：先留空（按状态文本「待发货/已付款」过滤）。
3. 打开「开启自动发货轮询」，**保持 dry-run 开启**，等一轮 cron 后查数据库
   `shop16688_orders` 表：真实订单应被记录为 `seen`，且 goods_no / quantity / buyer_input 解析正确。
   解析不对就先停，不要关 dry-run。
4. 核对无误后关闭 dry-run，正式采购。建议先只映射一件低价商品跑通真实订单再扩。

## 两种交付模式（重要）

- `manual`（人工发货商品）：`order/deliver` 只标记发货，**API 不传内容，买家拿不到交付内容**，
  仍需按商品描述联系客服；内容存在本站后台订单与 `shop16688_orders.delivery_content`，
  系统会发通知提醒。适合先半自动：省掉采购动作，交付仍走 QQ。
- `card`（卡密商品）：先 `stockSecretBatch/add` 把内容加进该商品卡密库存，再标记发货。
  **假设**付款后补加的卡密会被平台分配给该待发货订单——此点未经实测，
  必须先用一笔真实小额订单验证买家确实收到，再批量启用。

## 幂等与护栏

- `shop16688_orders` 以 `trade_no` 为主键，采购前落库占位；同一订单只建一个内部订单
  （订单号由 trade_no 确定性生成，金额记 0，商品名前缀 `[16688]`），只采购一次。
- 上游结果不确定（pending/retry）时只查询、不重新下单。
- 卡密添加结果不确定（超时）→ 转 `needs_manual` 并停下，绝不自动重加（重加的卡可能卖给下一单）；
  deliver 失败可安全重试，且不会重复加卡（`card_added` 标记）。
- 预估成本未知（无货源绑定/进价 0）、超单笔上限、超每日上限、未映射、买家输入解析不到、
  映射缺 `sale_price_cents`、预估进价差价不足（> 售价×(1−最小毛利率)，默认毛利率 10%）
  → `parked` 挂起并通知，不采购。实际成本超差价线时发告警通知（不阻断交付）。每日上限按 Asia/Shanghai 自然日、已采购订单的
  `MAX(预估, 实际)` 成本累计。
- 配置不完整（缺密钥/映射/上限非法）时拒绝运行（fail-closed），只写错误日志。
- 密钥与交付内容不进日志、不进通知。

## 未实测假设（启用前只读核对）

无真实密钥开发，以下为宽容解析 + 安全默认，dry-run 阶段逐项核对：

1. 响应包络 `{code,msg,data}`，code 0/1/200 为成功；列表在 `data` 或 `data.list` 等。
2. 已按官方文档（2026-12-12 实查 /api/purchase/docs/）对齐：签名为去 sign 后
   参数 key 升序 `k=v&...` 的 HMAC-SHA256 小写 hex（无路径前缀）；
   `order/list` 参数 status/platform/keyword/page/page_size(≤100)，status 枚举
   0待支付1待发货2已发货3已退款4已关闭5已取消，返回 data{list,total,page,page_size}。
   轮询查 status=1 + status=2（已发货近48h补采）两组并集去重。
3. 订单项字段 order_no/title/quantity/amount/status/status_text/platform/
   buyer_contact/created_at/paid_at/delivered_at；列表项无 goods_no 时查
   `order/info`（order_no）补 goods_no 与买家备注，`order/deliver` 传 order_no。
   需要输入的商品解析不到输入会挂起转人工，不会乱采购。
4. card 模式「补加卡密分配给待发货订单」假设（见上）。

## 停用与人工处理

- 关「开启自动发货轮询」即停；在途订单停留在当前状态，重新开启后继续推进。
- `parked` 订单修好映射/上限后下一轮自动重试；`needs_manual` 不会自动重试，
  人工处理完后在数据库把该行 status 改回 `seen`（确认未采购/未加卡）或删除该行才会重走。
- 内部订单在本站后台订单列表可查（搜内部订单号或 `[16688]`），交付内容在订单详情。

## 测试

`npm test`（node:test，含差价护栏用例：毛利不足挂起、刚好达标放行、缺售价挂起、
实际成本超线告警；以及签名对拍、配置 fail-closed、幂等、防重复采购/加卡、
不确定结果停下、dry-run、数字状态跳过）。

## WAF 拦截与 relay 转发（2026-12-12 实测）

16688 前置腾讯 EdgeOne WAF：机房出口（Cloudflare Worker、本机 VM）直连被拦
（HTTP 567 拦截页 / fetch TypeError），诊断里表现为 `拉取订单列表失败 … TypeError`、listed=0。
解法与 ai-melody 相同：经 Mac 住宅出口 relay 转发。

1. Mac 上更新 `~/muse-relay/relay.py`：在原 `/<secret>/shared/* → ai-melody.shop`
   之外加一条 `/<secret>/openApi/* → https://www.16688.com.cn`（本地副本
   `~/workspace/melody_api/relay.py` 已改好，scp 覆盖后重启 LaunchAgent
   `com.muse.relay`；ai-melody 转发逻辑未动）。
2. 后台设置「API 基址（relay）」填与 ai-melody 上游相同的 relay 地址
   （`https://<funnel域名>/<secret>`，不带 `/shared` 尾巴；含密钥，后台掩码显示，
   后台对后台复制，不要经过聊天）。留空 = 直连 16688。
3. 点「立即轮询并看诊断」：`apiBase` 应显示 relay 域名，listed>0 即通。
   签名只签参数串（无路径），relay 只剥密钥前缀，不影响验签。

## order/list 返回空的排查（2026-12-12）

relay 通后诊断 `listed=0, errors=[], listRaw.keys=[code,msg,time,data]`：信封到了但
`data` 为空（旧版把整个信封当 data，code/msg 被掩盖）。已改：

- 诊断 `listRaw` 带信封 `code/msg` 原值、`dataShape`（data 键名+类型/长度）、
  `attempts`（每组参数变体的摘要，params 为原值对象）。
- 旧版签名串含 POST/controller/action 前缀、分页 page_no、状态文本判断，
  与官方文档不符，是 listed=0 的根因；已全部按文档修正（见上）。
- 探针接口 `POST /api/admin/shop16688/probe {trade_no, process}`：`order/info(order_no)` +
  `order/list(keyword=单号)` 直查返回结构摘要（不含买家输入原文）；`process=true`
  且查到单时喂状态机补采（幂等+护栏照常）。list 仍空时先探针看 code/msg 与
  info 是否查得到，再定参数。
