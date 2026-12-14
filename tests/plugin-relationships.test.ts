import { beforeEach, describe, expect, it } from 'vitest'

import mongoose, { model, Schema } from 'mongoose'
import { patchHistoryPlugin } from '../src/index'
import { HistoryModel } from '../src/model'
import { assertPatchPathPrefix, assertPatchValue, findPatch, patchPaths } from './assert-helpers'
import { useDatabase } from './mongo/server'

// --- Populated documents ---

const AuthorSchema = new Schema({ name: String, bio: String }, { timestamps: true })
AuthorSchema.plugin(patchHistoryPlugin, { omit: ['__v', 'createdAt', 'updatedAt'] })
const AuthorModel = model('Author', AuthorSchema)

const ArticleSchema = new Schema(
  {
    title: String,
    body: String,
    author: { type: Schema.Types.ObjectId, ref: 'Author' },
    reviewers: [{ type: Schema.Types.ObjectId, ref: 'Author' }],
  },
  { timestamps: true },
)
ArticleSchema.plugin(patchHistoryPlugin, { omit: ['__v', 'createdAt', 'updatedAt'] })
const ArticleModel = model('Article', ArticleSchema)

describe('plugin — populated documents', () => {
  useDatabase('plugin-populated')

  beforeEach(async () => {
    await mongoose.connection.collection('authors').deleteMany({})
    await mongoose.connection.collection('articles').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should store ObjectId refs not populated objects in history', async () => {
    const author = await AuthorModel.create({ name: 'Jane', bio: 'Senior novelist' })
    const article = await ArticleModel.create({ title: 'Test', body: 'Content', author: author._id })

    const [entry] = await HistoryModel.find({ collectionId: article._id })
    const doc = entry?.doc as Record<string, unknown>

    expect(String(doc.author)).toBe(author._id.toString())
  })

  it('should record only the changed field when saving a document with a populated ref', async () => {
    const author = await AuthorModel.create({ name: 'Jane', bio: 'Senior novelist' })
    const article = await ArticleModel.create({ title: 'Test', body: 'Content', author: author._id })
    const loaded = await ArticleModel.findById(article._id).populate('author').orFail()
    loaded.title = 'Changed'
    await loaded.save()

    const updates = await HistoryModel.find({ op: 'update', collectionId: article._id })
    expect(updates.map((entry) => entry.patch?.map((op) => op.path))).toEqual([['/title', '/title']])
  })

  it('should track author ref change as ObjectId diff', async () => {
    const author1 = await AuthorModel.create({ name: 'Jane', bio: 'Senior novelist' })
    const author2 = await AuthorModel.create({ name: 'John', bio: 'Biography writer' })
    const article = await ArticleModel.create({ title: 'Test', body: 'Content', author: author1._id })

    await ArticleModel.updateOne({ _id: article._id }, { author: author2._id }).exec()

    const updates = await HistoryModel.find({ op: 'updateOne', collectionId: article._id })
    expect(updates).toHaveLength(1)

    const authorPatch = findPatch(updates[0], '/author')
    expect(String(authorPatch?.value)).toBe(author2._id.toString())
  })

  it('should track changes to populated array refs', async () => {
    const reviewer1 = await AuthorModel.create({ name: 'R1', bio: 'First reviewer' })
    const reviewer2 = await AuthorModel.create({ name: 'R2', bio: 'Second reviewer' })
    const article = await ArticleModel.create({ title: 'Reviewed', body: 'Content', reviewers: [reviewer1._id] })

    await ArticleModel.updateOne({ _id: article._id }, { $push: { reviewers: reviewer2._id } }).exec()

    const updates = await HistoryModel.find({ op: 'updateOne', collectionId: article._id })
    expect(updates).toHaveLength(1)

    assertPatchPathPrefix(updates[0], '/reviewers')
  })
})

// --- Discriminators ---

const BaseEventSchema = new Schema({ timestamp: { type: Date, default: Date.now }, source: String }, { timestamps: true, discriminatorKey: 'kind' })
BaseEventSchema.plugin(patchHistoryPlugin, { omit: ['__v', 'createdAt', 'updatedAt'] })
const BaseEventModel = model('BaseEvent', BaseEventSchema)

const ClickEventModel = BaseEventModel.discriminator('ClickEvent', new Schema({ url: String, buttonId: String }))
const SignupEventModel = BaseEventModel.discriminator('SignupEvent', new Schema({ username: String, plan: String }))

describe('plugin — discriminators', () => {
  useDatabase('plugin-discriminators')

  beforeEach(async () => {
    await mongoose.connection.collection('baseevents').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should create history for discriminator with type-specific fields', async () => {
    const click = await ClickEventModel.create({ source: 'web', url: 'https://example.com', buttonId: 'cta-1' })

    const [entry] = await HistoryModel.find({ collectionId: click._id })
    const doc = entry?.doc as Record<string, unknown>

    expect(doc.kind).toBe('ClickEvent')
    expect(doc.url).toBe('https://example.com')
    expect(doc.buttonId).toBe('cta-1')
    expect(doc.source).toBe('web')
  })

  it('should track updates to discriminator-specific fields', async () => {
    const click = await ClickEventModel.create({ source: 'web', url: 'https://old.com', buttonId: 'btn-1' })

    await ClickEventModel.updateOne({ _id: click._id }, { url: 'https://new.com' }).exec()

    const updates = await HistoryModel.find({ op: 'updateOne', collectionId: click._id })
    expect(updates).toHaveLength(1)

    assertPatchValue(updates[0], '/url', 'https://new.com')
  })

  it('should track different discriminator types independently', async () => {
    const click = await ClickEventModel.create({ source: 'web', url: 'https://example.com' })
    const signup = await SignupEventModel.create({ source: 'app', username: 'newuser', plan: 'free' })

    await SignupEventModel.updateOne({ _id: signup._id }, { plan: 'pro' }).exec()

    const clickHistory = await HistoryModel.find({ collectionId: click._id })
    const signupHistory = await HistoryModel.find({ collectionId: signup._id }).sort('createdAt')

    expect(clickHistory).toHaveLength(1)
    expect(clickHistory[0]?.op).toBe('create')

    expect(signupHistory).toHaveLength(2)
    assertPatchValue(signupHistory[1], '/plan', 'pro')
  })

  it('should delete discriminator and preserve type in history', async () => {
    const signup = await SignupEventModel.create({ source: 'app', username: 'todelete', plan: 'trial' })

    await SignupEventModel.deleteOne({ _id: signup._id }).exec()

    const deletion = await HistoryModel.findOne({ op: 'deleteOne', collectionId: signup._id })
    const doc = deletion?.doc as Record<string, unknown>

    expect(doc.kind).toBe('SignupEvent')
    expect(doc.username).toBe('todelete')
    expect(doc.plan).toBe('trial')
  })
})

// --- Subdocument manipulation ---

const CommentSchema = new Schema({ text: String, rating: Number }, { timestamps: false })

const PostSchema = new Schema(
  {
    title: String,
    comments: [CommentSchema],
    featured: { type: CommentSchema, default: undefined },
  },
  { timestamps: true },
)
PostSchema.plugin(patchHistoryPlugin, { omit: ['__v', 'createdAt', 'updatedAt'] })
const PostModel = model('Post', PostSchema)

describe('plugin — subdocument manipulation', () => {
  useDatabase('plugin-subdocs')

  beforeEach(async () => {
    await mongoose.connection.collection('posts').deleteMany({})
    await mongoose.connection.collection('history').deleteMany({})
  })

  it('should track pushing subdoc via mongoose array push then save', async () => {
    const post = await PostModel.create({ title: 'Hello', comments: [{ text: 'First', rating: 5 }] })

    post.comments.push({ text: 'Second', rating: 3 } as never)
    await post.save()

    const updates = await HistoryModel.find({ op: 'update', collectionId: post._id })
    expect(updates).toHaveLength(1)

    assertPatchPathPrefix(updates[0], '/comments')
  })

  it('should track removing subdoc from array then save', async () => {
    const post = await PostModel.create({
      title: 'Hello',
      comments: [
        { text: 'A', rating: 1 },
        { text: 'B', rating: 2 },
      ],
    })

    post.comments.splice(0, 1)
    await post.save()

    const updates = await HistoryModel.find({ op: 'update', collectionId: post._id })
    expect(updates).toHaveLength(1)

    assertPatchPathPrefix(updates[0], '/comments')
  })

  it('should track modifying a subdoc field then saving parent', async () => {
    const post = await PostModel.create({ title: 'Hello', comments: [{ text: 'Original', rating: 5 }] })

    post.comments[0].text = 'Edited'
    await post.save()

    const updates = await HistoryModel.find({ op: 'update', collectionId: post._id })
    expect(updates).toHaveLength(1)

    const paths = patchPaths(updates[0])
    const textPath = paths.find((p) => /^\/comments\/\d+\/text$/.test(p))
    expect(textPath, 'no /comments/<idx>/text patch').toBeTruthy()
    assertPatchValue(updates[0], textPath as string, 'Edited')
  })

  it('should track setting single nested subdoc', async () => {
    const post = await PostModel.create({ title: 'Hello', comments: [] })

    post.featured = { text: 'Featured comment', rating: 10 } as never
    await post.save()

    const updates = await HistoryModel.find({ op: 'update', collectionId: post._id })
    expect(updates).toHaveLength(1)

    assertPatchPathPrefix(updates[0], '/featured')
  })
})
