import assert from 'node:assert/strict'
import test from 'node:test'
import { calculateCartTotal } from '../src/cart.mjs'

test('空购物车不收运费且总额为 0', () => {
  const res = calculateCartTotal([], { couponPercent: 10 })
  assert.deepEqual(res, {
    subtotalCents: 0,
    discountCents: 0,
    shippingCents: 0,
    totalCents: 0,
  })
})

test('满额免邮包含等于门槛的情况（>= 10000）', () => {
  const res = calculateCartTotal([{ unitPriceCents: 5000, quantity: 2 }])
  assert.equal(res.shippingCents, 0)
  assert.equal(res.totalCents, 10000)
})

test('折扣只作用于商品小计，不作用于运费，且免邮按折后商品金额判断', () => {
  const res = calculateCartTotal([{ unitPriceCents: 6000, quantity: 2 }], {
    couponPercent: 20,
    freeShippingThreshold: 10000,
    shippingFee: 1500,
  })
  // 小计 12000，折扣 2400，折后商品 9600 < 10000 需收运费 1500，总计 11100
  assert.deepEqual(res, {
    subtotalCents: 12000,
    discountCents: 2400,
    shippingCents: 1500,
    totalCents: 11100,
  })
})

test('折扣超过 100% 时钳制为 100%，不会产生负金额', () => {
  const res = calculateCartTotal([{ unitPriceCents: 3000, quantity: 1 }], {
    couponPercent: 150,
    shippingFee: 1000,
  })
  assert.equal(res.discountCents, 3000)
  assert.equal(res.shippingCents, 1000)
  assert.equal(res.totalCents, 1000)
})
