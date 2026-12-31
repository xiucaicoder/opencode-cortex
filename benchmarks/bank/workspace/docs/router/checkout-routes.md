# Checkout Route Policy (Synthetic)

This document describes routing for synthetic checkout traffic.

## Standard routes

- `POST /api/v2/mall/order/create` uses the standard order route.
- `POST /api/v2/mall/order/cancel` uses the standard order route.

## Canary / gray release rule

结算路由在灰度期间必须固定写入 X-Checkout-Route-Id，并由网关按 SHARD-07 校验。

The gateway rejects requests that omit the header or send a mismatched shard id.
