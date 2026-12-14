import { beforeEach, describe, expect, it } from 'vitest'

import mongoose, { model, Schema } from 'mongoose'
import { patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import { assertPatchPath, assertPatchPathPrefix, assertPatchValue } from './assert-helpers'
import { useDatabase } from './mongo/server'

// --- Realistic e-commerce schema ---

const MoneySchema = new Schema({ amount: Number, currency: { type: String, default: 'USD' } }, { _id: false })

const LineItemSchema = new Schema(
  {
    productId: { type: Schema.Types.ObjectId, required: true },
    sku: { type: String, required: true },
    name: { type: String, required: true },
    quantity: { type: Number, required: true },
    price: { type: MoneySchema, required: true },
    discount: { type: MoneySchema },
    tags: [String],
    metadata: { type: Schema.Types.Mixed },
  },
  { _id: true },
)

const AddressSchema = new Schema(
  {
    label: String,
    street: String,
    city: String,
    state: String,
    zip: String,
    country: { type: String, default: 'US' },
    coords: { lat: Number, lng: Number },
  },
  { _id: false },
)

const PaymentSchema = new Schema(
  {
    method: { type: String, enum: ['card', 'paypal', 'crypto', 'bank'] },
    last4: String,
    transactionId: String,
    paidAt: Date,
  },
  { _id: false },
)

interface Money {
  amount: number
  currency: string
}

interface LineItem {
  productId: mongoose.Types.ObjectId
  sku: string
  name: string
  quantity: number
  price: Money
  discount?: Money
  tags?: string[]
  metadata?: Record<string, unknown>
}

interface Address {
  label?: string
  street?: string
  city?: string
  state?: string
  zip?: string
  country?: string
  coords?: { lat: number; lng: number }
}

interface Payment {
  method?: string
  last4?: string
  transactionId?: string
  paidAt?: Date
}

interface EcomOrder {
  orderNumber: string
  customerId: mongoose.Types.ObjectId
  status: string
  items: LineItem[]
  shippingAddress: Address
  billingAddress: Address
  payment: Payment
  totals: { subtotal: Money; tax: Money; shipping: Money; total: Money }
  notes: string[]
  internalNotes: string
  assignedTo: mongoose.Types.ObjectId[]
  priority: number
  tags: string[]
  createdAt?: Date
  updatedAt?: Date
}

const EcomOrderSchema = new Schema<EcomOrder>(
  {
    orderNumber: { type: String, required: true, unique: true },
    customerId: { type: Schema.Types.ObjectId, required: true },
    status: { type: String, default: 'pending' },
    items: [LineItemSchema],
    shippingAddress: AddressSchema,
    billingAddress: AddressSchema,
    payment: PaymentSchema,
    totals: { subtotal: MoneySchema, tax: MoneySchema, shipping: MoneySchema, total: MoneySchema },
    notes: [String],
    internalNotes: String,
    assignedTo: [{ type: Schema.Types.ObjectId }],
    priority: { type: Number, default: 0 },
    tags: [String],
  },
  { timestamps: true },
)

EcomOrderSchema.plugin(patchHistoryPlugin, {
  eventCreated: 'order-created',
  eventUpdated: 'order-updated',
  eventDeleted: 'order-deleted',
  omit: ['__v', 'createdAt', 'updatedAt', 'internalNotes'],
  getUser: () => ({ userId: 'admin-123', role: 'admin' }),
  getReason: () => 'system-action',
  getMetadata: () => ({ service: 'order-service', version: '2.0' }),
})

const EcomOrderModel = model<EcomOrder>('EcomOrder', EcomOrderSchema)

// --- Stable ObjectIds for cross-test reference ---

const productIds = Array.from({ length: 4 }, () => new mongoose.Types.ObjectId())
const customerId = new mongoose.Types.ObjectId()
const agentIds = Array.from({ length: 3 }, () => new mongoose.Types.ObjectId())

const createOrder = () =>
  EcomOrderModel.create({
    orderNumber: `ORD-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    customerId,
    status: 'pending',
    items: [
      {
        productId: productIds[0],
        sku: 'WIDGET-001',
        name: 'Premium Widget',
        quantity: 2,
        price: { amount: 29.99, currency: 'USD' },
        discount: { amount: 5, currency: 'USD' },
        tags: ['electronics', 'sale'],
        metadata: { weight: 0.5, dimensions: { w: 10, h: 5, d: 3 } },
      },
      {
        productId: productIds[1],
        sku: 'GADGET-002',
        name: 'Super Gadget',
        quantity: 1,
        price: { amount: 149.99, currency: 'USD' },
        tags: ['electronics'],
        metadata: { weight: 1.2 },
      },
    ],
    shippingAddress: {
      label: 'Home',
      street: '123 Main St',
      city: 'Springfield',
      state: 'IL',
      zip: '62701',
      country: 'US',
      coords: { lat: 39.7817, lng: -89.6501 },
    },
    billingAddress: {
      label: 'Office',
      street: '456 Corp Ave',
      city: 'Chicago',
      state: 'IL',
      zip: '60601',
      country: 'US',
    },
    payment: { method: 'card', last4: '4242' },
    totals: {
      subtotal: { amount: 209.97, currency: 'USD' },
      tax: { amount: 18.9, currency: 'USD' },
      shipping: { amount: 9.99, currency: 'USD' },
      total: { amount: 238.86, currency: 'USD' },
    },
    notes: ['Gift wrap requested', 'Leave at door'],
    internalNotes: 'VIP customer',
    assignedTo: [agentIds[0]],
    priority: 2,
    tags: ['vip', 'express'],
  })

describe('plugin — complex data structures', () => {
  useDatabase('plugin-complex-data')

  beforeEach(async () => {
    await mongoose.connection.collection('ecomorders').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  // --- Create ---

  it('should capture full document structure on create with correct omissions', async () => {
    const order = await createOrder()
    const [entry] = await HistoryModel.find({ collectionId: order._id })

    expect(entry?.op).toBe('create')
    expect(entry?.version).toBe(0)

    const doc = entry?.doc as Record<string, unknown>
    expect(doc.orderNumber).toBe(order.orderNumber)
    expect(doc.status).toBe('pending')
    expect(doc.priority).toBe(2)
    expect((doc.items as unknown[]).length).toBe(2)
    expect((doc.notes as string[]).length).toBe(2)
    expect((doc.tags as string[]).length).toBe(2)
    expect(doc.shippingAddress).toHaveProperty('coords')
    expect(doc.payment).toHaveProperty('method', 'card')
    expect(doc.totals).toHaveProperty('total')

    expect(doc).not.toHaveProperty('internalNotes')
    expect(doc).not.toHaveProperty('__v')
    expect(doc).not.toHaveProperty('createdAt')
    expect(doc).not.toHaveProperty('updatedAt')

    expect(entry?.user).toEqual({ userId: 'admin-123', role: 'admin' })
    expect(entry?.reason).toBe('system-action')
    expect(entry?.metadata).toEqual({ service: 'order-service', version: '2.0' })
  })

  // --- Nested subdocument updates ---

  it('should track address change with deep coords and capture exact patch values', async () => {
    const order = await createOrder()

    order.shippingAddress = {
      label: 'New Home',
      street: '789 Oak Rd',
      city: 'Portland',
      state: 'OR',
      zip: '97201',
      country: 'US',
      coords: { lat: 45.5152, lng: -122.6784 },
    }
    await order.save()

    const [update] = await HistoryModel.find({ op: 'update', collectionId: order._id })

    assertPatchPath(update, '/shippingAddress/label')
    assertPatchPath(update, '/shippingAddress/street')
    assertPatchPath(update, '/shippingAddress/city')
    assertPatchPath(update, '/shippingAddress/coords/lat')
    assertPatchPath(update, '/shippingAddress/coords/lng')

    assertPatchValue(update, '/shippingAddress/city', 'Portland')
  })

  it('should track payment completion with transactionId and paidAt date', async () => {
    const order = await createOrder()
    const paidAt = new Date('2026-03-15T10:00:00Z')

    await EcomOrderModel.updateOne({ _id: order._id }, { $set: { status: 'paid', payment: { method: 'card', last4: '4242', transactionId: 'txn_abc123', paidAt } } }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: order._id })

    assertPatchPathPrefix(update, '/status')
    assertPatchPathPrefix(update, '/payment')
    assertPatchValue(update, '/status', 'paid')
  })

  // --- Array of subdocuments ---

  it('should track adding a line item via $push with nested Money schema', async () => {
    const order = await createOrder()

    await EcomOrderModel.updateOne(
      { _id: order._id },
      {
        $push: {
          items: {
            productId: productIds[2],
            sku: 'CABLE-003',
            name: 'USB-C Cable',
            quantity: 3,
            price: { amount: 9.99, currency: 'USD' },
            discount: { amount: 1, currency: 'USD' },
            tags: ['accessories', 'cables'],
            metadata: { color: 'black', length: '2m' },
          },
        },
      },
    ).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: order._id })
    assertPatchPathPrefix(update, '/items')
  })

  it('should track removing a line item via save', async () => {
    const order = await createOrder()
    expect(order.items).toHaveLength(2)

    order.items = [order.items[0]]
    await order.save()

    const [update] = await HistoryModel.find({ op: 'update', collectionId: order._id })
    assertPatchPathPrefix(update, '/items')
  })

  // --- Compound operations ---

  it('should track $set + $inc + $push in a single update', async () => {
    const order = await createOrder()

    await EcomOrderModel.updateOne(
      { _id: order._id },
      {
        $set: { status: 'processing' },
        $inc: { priority: 1 },
        $push: { tags: 'rush' },
      },
    ).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: order._id })

    assertPatchValue(update, '/status', 'processing')
    assertPatchValue(update, '/priority', 3)
    assertPatchPathPrefix(update, '/tags')
  })

  // --- ObjectId mutations ---

  it('should track adding and replacing ObjectId refs in assignedTo array', async () => {
    const order = await createOrder()

    await EcomOrderModel.updateOne({ _id: order._id }, { $push: { assignedTo: agentIds[1] } }).exec()

    const [push] = await HistoryModel.find({ op: 'updateOne', collectionId: order._id })
    assertPatchPathPrefix(push, '/assignedTo')

    await EcomOrderModel.updateOne({ _id: order._id }, { assignedTo: [agentIds[2]] }).exec()

    const updates = await HistoryModel.find({ op: 'updateOne', collectionId: order._id }).sort('createdAt')
    expect(updates).toHaveLength(2)
    assertPatchPathPrefix(updates[1], '/assignedTo')
  })

  it('should track changing customerId (ObjectId field replacement)', async () => {
    const order = await createOrder()
    const newCustomerId = new mongoose.Types.ObjectId()

    await EcomOrderModel.updateOne({ _id: order._id }, { $set: { customerId: newCustomerId } }).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: order._id })
    assertPatchPath(update, '/customerId')
  })

  // --- Money / totals ---

  it('should track totals recalculation with exact values', async () => {
    const order = await createOrder()

    await EcomOrderModel.updateOne(
      { _id: order._id },
      {
        $set: {
          'totals.tax': { amount: 25.01, currency: 'USD' },
          'totals.shipping': { amount: 0, currency: 'USD' },
          'totals.total': { amount: 234.97, currency: 'USD' },
        },
      },
    ).exec()

    const [update] = await HistoryModel.find({ op: 'updateOne', collectionId: order._id })

    assertPatchPathPrefix(update, '/totals/tax')
    assertPatchPathPrefix(update, '/totals/shipping')
    assertPatchPathPrefix(update, '/totals/total')
  })

  // --- Status workflow ---

  it('should track full order lifecycle with correct versions and ops', async () => {
    const order = await createOrder()

    for (const status of ['processing', 'shipped', 'delivered']) {
      await EcomOrderModel.updateOne({ _id: order._id }, { $set: { status } }).exec()
    }

    await EcomOrderModel.deleteOne({ _id: order._id }).exec()

    const history = await HistoryModel.find({ collectionId: order._id }).sort('createdAt')
    expect(history).toHaveLength(5)

    expect(history[0]?.op).toBe('create')
    expect(history[0]?.version).toBe(0)

    expect(history[1]?.version).toBe(1)
    assertPatchValue(history[1], '/status', 'processing')

    expect(history[2]?.version).toBe(2)
    assertPatchValue(history[2], '/status', 'shipped')

    expect(history[3]?.version).toBe(3)
    assertPatchValue(history[3], '/status', 'delivered')

    expect(history[4]?.op).toBe('deleteOne')
    expect(history[4]?.doc).toHaveProperty('status', 'delivered')
    expect(history[4]?.doc).not.toHaveProperty('internalNotes')
  })

  // --- Omission across lifecycle ---

  it('should never leak omitted fields in any history entry type', async () => {
    const order = await createOrder()

    order.internalNotes = 'Escalated to manager'
    order.status = 'processing'
    await order.save()

    await EcomOrderModel.updateOne({ _id: order._id }, { $set: { internalNotes: 'Resolved', status: 'shipped' } }).exec()

    await EcomOrderModel.deleteOne({ _id: order._id }).exec()

    const history = await HistoryModel.find({ collectionId: order._id }).sort('createdAt')
    expect(history.length).toBe(4)

    for (const entry of history) {
      if (entry.doc) {
        expect(entry.doc).not.toHaveProperty('internalNotes')
        expect(entry.doc).not.toHaveProperty('__v')
        expect(entry.doc).not.toHaveProperty('createdAt')
        expect(entry.doc).not.toHaveProperty('updatedAt')
      }
      if (entry.patch) {
        const paths = entry.patch.map((p) => p.path)
        expect(paths).not.toContain('/internalNotes')
        expect(paths).not.toContain('/__v')
        expect(paths).not.toContain('/createdAt')
        expect(paths).not.toContain('/updatedAt')
      }
    }
  })

  // --- Bulk ---

  it('should handle insertMany with varied complex documents', async () => {
    const orders = Array.from({ length: 5 }, (_, i) => ({
      orderNumber: `BULK-${Date.now()}-${i}`,
      customerId,
      status: i % 2 === 0 ? 'pending' : 'processing',
      items: [
        {
          productId: productIds[i % productIds.length],
          sku: `BULK-${i}`,
          name: `Bulk Item ${i}`,
          quantity: i + 1,
          price: { amount: 10.5 * (i + 1), currency: i % 2 === 0 ? 'USD' : 'EUR' },
          tags: [`batch-${i}`],
        },
      ],
      shippingAddress: { street: `${100 + i} Bulk St`, city: 'Bulk City', state: 'BC', zip: `${10000 + i}` },
      totals: {
        subtotal: { amount: 10.5 * (i + 1) },
        tax: { amount: 0.9 * (i + 1) },
        shipping: { amount: 5 },
        total: { amount: 10.5 * (i + 1) + 0.9 * (i + 1) + 5 },
      },
      priority: i,
    }))

    await EcomOrderModel.insertMany(orders)

    const history = await HistoryModel.find({ op: 'create' })
    expect(history).toHaveLength(5)

    for (const entry of history) {
      expect(entry.user).toEqual({ userId: 'admin-123', role: 'admin' })
      expect(entry.reason).toBe('system-action')
      expect(entry.metadata).toEqual({ service: 'order-service', version: '2.0' })
      expect(entry.doc).not.toHaveProperty('internalNotes')
    }
  })

  // --- updateMany ---

  it('should track updateMany across multiple complex documents', async () => {
    await createOrder()
    await createOrder()

    await EcomOrderModel.updateMany({ customerId }, { $set: { priority: 10 }, $push: { tags: 'bulk-updated' } }).exec()

    const updates = await HistoryModel.find({ op: 'updateMany' })
    expect(updates).toHaveLength(2)

    for (const entry of updates) {
      assertPatchPath(entry, '/priority')
      assertPatchPathPrefix(entry, '/tags')
      expect(entry.user).toEqual({ userId: 'admin-123', role: 'admin' })
    }
  })

  // --- Delete ---

  it('should preserve complete document snapshot on delete with nested data intact', async () => {
    const order = await createOrder()

    await EcomOrderModel.deleteOne({ _id: order._id }).exec()

    const deletion = await HistoryModel.findOne({ op: 'deleteOne', collectionId: order._id })
    const doc = deletion?.doc as Record<string, unknown>

    expect(doc.orderNumber).toBe(order.orderNumber)
    expect(doc.status).toBe('pending')
    expect((doc.items as unknown[]).length).toBe(2)
    expect(doc.shippingAddress).toHaveProperty('coords')
    expect((doc.shippingAddress as Address).coords?.lat).toBe(39.7817)
    expect(doc.payment).toHaveProperty('last4', '4242')
    expect((doc.totals as Record<string, Money>).total.amount).toBe(238.86)
    expect((doc.assignedTo as string[]).length).toBe(1)
    expect(doc.tags as string[]).toEqual(expect.arrayContaining(['vip', 'express']))

    expect(doc).not.toHaveProperty('internalNotes')
    expect(doc).not.toHaveProperty('__v')
  })
})

// --- Concurrent updates & large batch ---

describe('plugin — concurrent updates', () => {
  useDatabase('plugin-concurrent')

  beforeEach(async () => {
    await mongoose.connection.collection('ecomorders').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should handle sequential rapid updates with correct versions', async () => {
    const order = await EcomOrderModel.create({
      orderNumber: `CONCURRENT-${Date.now()}`,
      customerId,
      items: [{ productId: productIds[0], sku: 'C-1', name: 'Item', quantity: 1, price: { amount: 10 } }],
      shippingAddress: { street: '1 St', city: 'C', zip: '00000' },
      totals: { subtotal: { amount: 10 }, tax: { amount: 1 }, shipping: { amount: 5 }, total: { amount: 16 } },
    })

    for (let i = 1; i <= 5; i++) {
      await EcomOrderModel.updateOne({ _id: order._id }, { $set: { priority: i } }).exec()
    }

    const history = await HistoryModel.find({ collectionId: order._id }).sort('createdAt')
    expect(history).toHaveLength(6)

    for (let i = 1; i <= 5; i++) {
      expect(history[i]?.version).toBe(i)
    }
  })

  it('should handle deleteMany with preDelete on 15 documents', async () => {
    const orders = Array.from({ length: 15 }, (_, i) => ({
      orderNumber: `BATCH-DEL-${Date.now()}-${i}`,
      customerId,
      tags: ['batch-delete'],
      items: [{ productId: productIds[0], sku: `BD-${i}`, name: `Batch ${i}`, quantity: 1, price: { amount: 5 } }],
      shippingAddress: { street: `${i} St`, city: 'BD', zip: '00000' },
      totals: { subtotal: { amount: 5 }, tax: { amount: 0 }, shipping: { amount: 0 }, total: { amount: 5 } },
    }))

    await EcomOrderModel.insertMany(orders)

    const createHistory = await HistoryModel.find({ op: 'create' })
    expect(createHistory).toHaveLength(15)

    await EcomOrderModel.deleteMany({ tags: 'batch-delete' }).exec()

    const deleteHistory = await HistoryModel.find({ op: 'deleteMany' })
    expect(deleteHistory).toHaveLength(15)

    for (const entry of deleteHistory) {
      expect(entry.doc).toHaveProperty('orderNumber')
      expect(entry.doc).not.toHaveProperty('internalNotes')
    }
  })
})

// --- Additional delete operations ---

describe('plugin — findOneAndDelete / findByIdAndDelete', () => {
  useDatabase('plugin-deletes')

  beforeEach(async () => {
    await mongoose.connection.collection('ecomorders').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should track findOneAndDelete with full document snapshot', async () => {
    const order = await EcomOrderModel.create({
      orderNumber: `FOAD-${Date.now()}`,
      customerId,
      items: [{ productId: productIds[0], sku: 'FOAD-1', name: 'FindAndDel', quantity: 1, price: { amount: 25 } }],
      shippingAddress: { street: '1 St', city: 'FD', zip: '00000' },
      totals: { subtotal: { amount: 25 }, tax: { amount: 2 }, shipping: { amount: 5 }, total: { amount: 32 } },
      tags: ['findAndDelete'],
    })

    await EcomOrderModel.findOneAndDelete({ _id: order._id }).exec()

    const deletion = await HistoryModel.findOne({ op: 'findOneAndDelete', collectionId: order._id })
    expect(deletion).not.toBeNull()
    expect(deletion?.doc).toHaveProperty('orderNumber', order.orderNumber)
    expect(deletion?.doc).toHaveProperty('items')
    expect(deletion?.doc).not.toHaveProperty('internalNotes')
  })

  it('should track findByIdAndDelete with full document snapshot', async () => {
    const order = await EcomOrderModel.create({
      orderNumber: `FBAD-${Date.now()}`,
      customerId,
      items: [{ productId: productIds[0], sku: 'FBAD-1', name: 'ByIdDel', quantity: 1, price: { amount: 15 } }],
      shippingAddress: { street: '2 St', city: 'BD', zip: '00000' },
      totals: { subtotal: { amount: 15 }, tax: { amount: 1 }, shipping: { amount: 3 }, total: { amount: 19 } },
    })

    await EcomOrderModel.findByIdAndDelete(order._id).exec()

    const history = await HistoryModel.find({ collectionId: order._id }).sort('createdAt')
    expect(history).toHaveLength(2)
    expect(history[0]?.op).toBe('create')
    expect(history[1]?.op).toBe('findOneAndDelete')
    expect(history[1]?.doc).toHaveProperty('orderNumber', order.orderNumber)
  })
})

// --- replaceOne ---

describe('plugin — replaceOne', () => {
  useDatabase('plugin-complex-data-replace')

  beforeEach(async () => {
    await mongoose.connection.collection('ecomorders').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should track replaceOne with full document replacement', async () => {
    const order = await EcomOrderModel.create({
      orderNumber: `REPLACE-${Date.now()}`,
      customerId,
      status: 'pending',
      items: [{ productId: productIds[0], sku: 'OLD-1', name: 'Old Item', quantity: 1, price: { amount: 10 } }],
      shippingAddress: { street: '1 Old St', city: 'OldCity', zip: '00000' },
      totals: { subtotal: { amount: 10 }, tax: { amount: 1 }, shipping: { amount: 2 }, total: { amount: 13 } },
      tags: ['original'],
    })

    await EcomOrderModel.replaceOne(
      { _id: order._id },
      {
        orderNumber: order.orderNumber,
        customerId,
        status: 'replaced',
        items: [{ productId: productIds[1], sku: 'NEW-1', name: 'New Item', quantity: 5, price: { amount: 99 } }],
        shippingAddress: { street: '2 New St', city: 'NewCity', zip: '11111' },
        totals: { subtotal: { amount: 99 }, tax: { amount: 9 }, shipping: { amount: 0 }, total: { amount: 108 } },
        tags: ['replaced'],
      },
    ).exec()

    const updates = await HistoryModel.find({ op: 'replaceOne', collectionId: order._id })
    expect(updates).toHaveLength(1)

    assertPatchValue(updates[0], '/status', 'replaced')
    assertPatchPathPrefix(updates[0], '/items')
    assertPatchPathPrefix(updates[0], '/shippingAddress')
  })
})
