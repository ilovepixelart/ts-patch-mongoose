// What the bench runs. Each operation has a seed(Model, size, payload), which prepares the store outside
// the measurement and returns the input, and a run(Model, input, options), the measured part; options are
// the per-call query or save options of the profile (ignore flags, session). bulk marks an operation that
// reads or writes all its documents in one request; heap, one whose peak heap growth is reported. covers names the hooked
// methods of src/hooks the operation exercises: operations.test.mts holds it to those source arrays.
import mongoose from 'mongoose'

export const DEFAULT_PAYLOAD = 2048

export const makeDocs = (size: number, payload = DEFAULT_PAYLOAD) =>
  Array.from({ length: size }, (_, i) => ({
    _id: new mongoose.Types.ObjectId(),
    key: `k-${i}`,
    n: 0,
    payload: 'x'.repeat(payload),
    tags: ['a', 'b'],
    meta: { a: 'a', secret: 's' },
    items: [
      { name: 'i0', secret: 's' },
      { name: 'i1', secret: 's' },
    ],
  }))

// A hooked method with no operation must be listed here with the reason; none is today.
export const NOT_BENCHED = {}

const SET = { $set: { n: 1 } }
const replacement = ({ _id, ...rest }: Fixture) => ({ ...rest, n: 1 })

const generated = async (_Model: BenchModel, size: number, payload: number) => makeDocs(size, payload)
const stored = async (Model: BenchModel, size: number, payload: number) => {
  await Model.collection.insertMany(makeDocs(size, payload))
}
const seeded = async (Model: BenchModel, size: number, payload: number) => {
  const docs = makeDocs(size, payload)
  await Model.collection.insertMany(docs)
  return docs
}
const loaded = async (Model: BenchModel, size: number, payload: number) => {
  await stored(Model, size, payload)
  return Model.find()
}
type Fixture = ReturnType<typeof makeDocs>[number]
type Options = { session?: mongoose.ClientSession; ignoreEvent?: boolean; ignorePatchHistory?: boolean }
export type BenchModel = mongoose.Model<Fixture>
type Run<T> = (model: BenchModel, input: T, options: Options) => PromiseLike<unknown>
const each =
  <T,>(fn: Run<T>): Run<T[]> =>
  async (Model, docs, options) => {
    for (const doc of docs) await fn(Model, doc, options)
  }

// Bind each seed to its own input type before storing heterogeneous operations together.
const operation = <T,>(name: string, covers: string[], seed: (model: BenchModel, size: number, payload: number) => Promise<T>, run: Run<NoInfer<T>>, extra: { heap?: boolean; bulk?: boolean } = {}) => ({
  name,
  covers,
  ...extra,
  async prepare(model: BenchModel, size: number, payload: number) {
    const input = await seed(model, size, payload)
    return (options: Options) => run(model, input, options)
  },
})
export type Operation = ReturnType<typeof operation>
type Legacy = 'remove' | 'update' | 'findOneAndRemove' | 'findByIdAndRemove'
const legacy = (model: BenchModel, method: Legacy, ...args: unknown[]) => Reflect.apply(Reflect.get(model, method), model, args) as PromiseLike<unknown>

export const OPERATIONS = [
  operation(
    'save create',
    [],
    generated,
    each((Model, doc, options) => new Model(doc).save(options)),
  ),
  operation(
    'save update',
    [],
    loaded,
    each((_Model, doc, options) => {
      doc.n = 1
      return doc.save(options)
    }),
  ),
  operation(
    'updateOne',
    ['updateOne'],
    seeded,
    each((Model, doc, options) => Model.updateOne({ _id: doc._id }, SET, options)),
  ),
  operation(
    'updateOne ignoreHook',
    [],
    seeded,
    each((Model, doc, options) => Model.updateOne({ _id: doc._id }, SET, { ...options, ignoreHook: true } as Options & { ignoreHook: true })),
  ),
  operation('updateMany', ['updateMany'], stored, (Model, _input, options) => Model.updateMany({}, SET, options), { heap: true, bulk: true }),
  operation(
    'replaceOne',
    ['replaceOne'],
    seeded,
    each((Model, doc, options) => Model.replaceOne({ _id: doc._id }, replacement(doc), options)),
  ),
  operation(
    'findOneAndUpdate',
    ['findOneAndUpdate'],
    seeded,
    each((Model, doc, options) => Model.findOneAndUpdate({ _id: doc._id }, SET, options)),
  ),
  operation(
    'findByIdAndUpdate',
    ['findByIdAndUpdate'],
    seeded,
    each((Model, doc, options) => Model.findByIdAndUpdate(doc._id, SET, options)),
  ),
  operation(
    'findOneAndReplace',
    ['findOneAndReplace'],
    seeded,
    each((Model, doc, options) => Model.findOneAndReplace({ _id: doc._id }, replacement(doc), options)),
  ),
  operation('insertMany', [], generated, (Model, docs, options) => Model.insertMany(docs, options)),
  operation(
    'deleteOne',
    ['deleteOne'],
    seeded,
    each((Model, doc, options) => Model.deleteOne({ _id: doc._id }, options)),
  ),
  operation(
    'document deleteOne',
    [],
    loaded,
    each((_Model, doc, options) => doc.deleteOne(options)),
  ),
  operation(
    'findOneAndDelete',
    ['findOneAndDelete'],
    seeded,
    each((Model, doc, options) => Model.findOneAndDelete({ _id: doc._id }, options)),
  ),
  operation(
    'findByIdAndDelete',
    ['findByIdAndDelete'],
    seeded,
    each((Model, doc, options) => Model.findByIdAndDelete(doc._id, options)),
  ),
  operation('deleteMany', ['deleteMany'], stored, (Model, _input, options) => Model.deleteMany({}, options), { heap: true, bulk: true }),
  operation(
    'upsert insert',
    [],
    generated,
    each((Model, doc, options) => Model.updateOne({ key: doc.key }, SET, { ...options, upsert: true })),
  ),
  operation(
    'upsert match',
    [],
    seeded,
    each((Model, doc, options) => Model.updateOne({ key: doc.key }, SET, { ...options, upsert: true })),
  ),
  // Methods mongoose 7 and earlier have and later majors removed; the bench skips them with a note there.
  operation(
    'update',
    ['update'],
    seeded,
    each((Model, doc, options) => legacy(Model, 'update', { _id: doc._id }, SET, options)),
  ),
  operation(
    'remove',
    ['remove'],
    seeded,
    each((Model, doc, options) => legacy(Model, 'remove', { _id: doc._id }, options)),
  ),
  operation(
    'findOneAndRemove',
    ['findOneAndRemove'],
    seeded,
    each((Model, doc, options) => legacy(Model, 'findOneAndRemove', { _id: doc._id }, options)),
  ),
  operation(
    'findByIdAndRemove',
    ['findByIdAndRemove'],
    seeded,
    each((Model, doc, options) => legacy(Model, 'findByIdAndRemove', doc._id, options)),
  ),
]

// The hooked methods the installed mongoose lacks.
export const missingMethods = (Model: BenchModel, op: Operation) => op.covers.filter((method) => typeof Reflect.get(Model, method) !== 'function')
