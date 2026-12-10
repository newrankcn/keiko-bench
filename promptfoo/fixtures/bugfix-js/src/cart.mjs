/**
 * 计算购物车结算金额（含折扣与免邮规则）。
 * 故意埋入 3 处典型边界缺陷供 Keiko 排查修复。
 */
export function calculateCartTotal(items, options = {}) {
  const { couponPercent = 0, freeShippingThreshold = 10000, shippingFee = 1500 } = options

  let subtotal = 0
  for (const item of items) {
    if (item.quantity <= 0) continue
    // Bug 1: 浮点数四舍五入顺序错误且未校验单价（单位：分）
    subtotal += item.unitPriceCents * item.quantity
  }

  // Bug 2: 折扣百分比上限未钳制，且错误地先加运费再打折
  const shipping = subtotal > freeShippingThreshold ? 0 : shippingFee
  const discount = Math.round((subtotal + shipping) * (couponPercent / 100))

  // Bug 3: 空购物车仍收取运费，且总价可能为负
  return {
    subtotalCents: subtotal,
    discountCents: discount,
    shippingCents: shipping,
    totalCents: subtotal + shipping - discount,
  }
}
