# 卡密小店自动发货

店铺：https://www.kmdian.com/shop/P3VM2NJ （AI会员速充铺）
代码：`src/server/services/kmdian-core.ts`（核心）+ `kmdian.ts`（接线），复用 16688 的差价护栏/幂等/内部订单履约（fulfillParts）。

## 平台能力边界（决定模式划分）

API 前缀 `https://www.kmdian.com/api/v1/mapi`，鉴权头 `X-Api-Key: {app_id}.{secret}`，限流 60/分。
只有 `GET /orders?paid_only=1`（轮询已支付）和 `POST /products/{goodsNo}/cards`（导入卡密库存），
**无发货接口、无回调**。卡密导入是给未来订单的库存，对已支付订单无用。

| 模式 | 机制 | 适用 |
|---|---|---|
| `stock` 真自动 | 预置卡密，平台秒发；本站按目标库存自动补货导入 | Muse成品10亿/310亿、Codex250卡密 |
| `semi` 半自动 | 已支付订单自动采购，内容存本站后台+通知，店主 QQ 发货 | Muse邀请（需邀请码）、Plus直充、Gemini成品、Ultra20x |
| `manual` 只通知 | 新订单通知店主人工处理 | 学生认证 |

注意：stock 商品必须在卡密小店后台改成「卡密」发货类型并先导入首批卡（或开启轮询让程序补货导入）；
semi/manual 商品保持「固定内容」（买家付款后看到联系客服说明）。

## 启用步骤（yun 操作）

1. 卡密小店店主中心 → API 管理 → 创建密钥（app_id + secret）。
2. 本站后台 → 系统设置 → 卡密小店自动发货：填 API Key（`app_id.secret`，后台对后台粘贴，不要发聊天）、
   映射 JSON（见下）、先开轮询保持 dry-run。
3. 点「立即轮询并看诊断」核对订单解析；无误后关 dry-run。
4. stock 商品在卡密小店改卡密发货类型；首单小额实测全链路。

## 映射示例（product_id 为本站商品 ID，按实际核对）

```json
{
  "KM48155739": {"product_id": 15, "mode": "semi",   "sale_price_cents": 299},
  "KM79749416": {"product_id": 17, "mode": "stock",  "target_stock": 5, "sale_price_cents": 690},
  "KM91795063": {"product_id": 18, "mode": "stock",  "target_stock": 3, "sale_price_cents": 2990},
  "KM90551682": {"product_id": 21, "mode": "semi",   "sale_price_cents": 13900},
  "KM10094542": {"product_id": 0,  "mode": "stock",  "target_stock": 3, "sale_price_cents": 11900},
  "KM80361742": {"product_id": 0,  "mode": "semi",   "sale_price_cents": 8990},
  "KM44868901": {"mode": "manual", "sale_price_cents": 9900},
  "KM13554761": {"product_id": 25, "mode": "semi",   "sale_price_cents": 29900}
}
```

Codex250 / Gemini成品本站暂无对应自动采购商品（product_id 填 0 会被配置校验拦截），
需先在本站建商品并绑上游（或改 manual）再启用对应映射。

## 护栏与幂等

- 差价护栏：预估进价 ≤ 售价×(1−最小毛利率%，默认10) 才采购；sale_price_cents 缺失一律挂起。
- 单笔/每日成本上限默认 ¥200/¥500（分填）。
- 订单号主键占位防重复采购；补货导入不确定时内容留 `pending_content` 转人工，绝不重导。
- 密钥只存 settings，掩码回显，不进日志/通知。默认关闭 + 默认 dry-run。
