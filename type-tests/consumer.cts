// Exercise the require condition independently of ESM resolution.
import plugin = require('ts-patch-mongoose')
import mongoose = require('mongoose')
type RecordShape = { code: string }
const schema = new mongoose.Schema<RecordShape>({ code: String })
const options: plugin.PluginOptions<RecordShape> = {
  getUser: (doc) => ({ name: doc.code.toUpperCase() }),
  eventOmit: ['code'],
}
plugin.patchHistoryPlugin(schema, options)
export const resetTTL: Promise<void> = plugin.setPatchHistoryTTL(0)
declare const connection: mongoose.Connection
export const result: Promise<string> = plugin.withPatchTransaction(connection, async () => 'done')
// @ts-expect-error Metadata must be a record.
plugin.patchHistoryPlugin(schema, { getMetadata: () => 1 })
