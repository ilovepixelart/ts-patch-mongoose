// Compile against the built package through its public ESM entry.
import { type ClientSession, type Connection, Schema } from 'mongoose'
import { type Duration, type PatchEvent, type PluginOptions, patchEventEmitter, patchHistoryPlugin, setPatchHistoryTTL, withPatchTransaction } from 'ts-patch-mongoose'

type Book = { title: string; revision: number }
const schema = new Schema<Book>({ title: String, revision: Number })
const options: PluginOptions<Book> = {
  eventUpdated: 'changed',
  eventOmit: ['internal'],
  getMetadata: async (doc) => ({ title: doc.title.toUpperCase() }),
  getReason: (doc) => doc.title,
  preDelete: async (docs) => {
    for (const doc of docs) doc.revision.toFixed()
  },
  onError: (error) => error.message,
}
schema.plugin(patchHistoryPlugin<Book>, options)
const ttl: Duration = '1 month'
export const expiration: Promise<void> = setPatchHistoryTTL(ttl, (error) => error.message)
// @ts-expect-error A duration requires a recognized unit.
setPatchHistoryTTL('1 fortnight')
patchEventEmitter.on('changed', (event: PatchEvent<Book>) => {
  event.oldDoc?.revision.toFixed()
  event.doc?.title.toLowerCase()
  // @ts-expect-error The event document must retain the schema fields.
  event.doc?.missing
  for (const op of event.patch ?? []) {
    if (op.op === 'remove') {
      // @ts-expect-error Remove operations have no value.
      op.value
    }
  }
})

declare const connection: Connection
export const outcome: Promise<number> = withPatchTransaction(connection, async (session) => {
  const checked: ClientSession = session
  return checked.inTransaction() ? 1 : 0
})
export const keyed: Promise<number> = withPatchTransaction(connection, async () => 42, { serializeBy: 'books:1', readPreference: 'primary' })
export const cancellable: Promise<number> = withPatchTransaction(connection, async () => 42, { serializeBy: 'books:1', queueSignal: AbortSignal.timeout(500) })
// @ts-expect-error Only queued transactions accept a queueSignal.
withPatchTransaction(connection, async () => 42, { queueSignal: new AbortController().signal })
// @ts-expect-error A serialization key must be a string.
withPatchTransaction(connection, async () => 42, { serializeBy: 123 })
// @ts-expect-error The callback result must flow through the helper.
export const invalid: Promise<string> = withPatchTransaction(connection, async () => 42)
// @ts-expect-error Event omissions are an array of field names.
patchHistoryPlugin(schema, { eventOmit: 'internal' })
// @ts-expect-error A reason must resolve to a string.
patchHistoryPlugin(schema, { getReason: async () => 1 })
// @ts-expect-error The hook receives a list of documents.
patchHistoryPlugin(schema, { preDelete: async (doc: Book) => void doc })
