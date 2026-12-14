# ts-patch-mongoose

Patch history (audit log) & events plugin for mongoose

[![npm](https://img.shields.io/npm/v/ts-patch-mongoose)](https://www.npmjs.com/package/ts-patch-mongoose)
[![npm](https://img.shields.io/npm/dt/ts-patch-mongoose)](https://www.npmjs.com/package/ts-patch-mongoose)
[![GitHub](https://img.shields.io/github/license/ilovepixelart/ts-patch-mongoose)](https://github.com/ilovepixelart/ts-patch-mongoose/blob/main/LICENSE)
\
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=ilovepixelart_ts-patch-mongoose&metric=coverage)](https://sonarcloud.io/summary/new_code?id=ilovepixelart_ts-patch-mongoose)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=ilovepixelart_ts-patch-mongoose&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=ilovepixelart_ts-patch-mongoose)
\
[![Reliability Rating](https://sonarcloud.io/api/project_badges/measure?project=ilovepixelart_ts-patch-mongoose&metric=reliability_rating)](https://sonarcloud.io/summary/new_code?id=ilovepixelart_ts-patch-mongoose)
[![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=ilovepixelart_ts-patch-mongoose&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=ilovepixelart_ts-patch-mongoose)
[![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=ilovepixelart_ts-patch-mongoose&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=ilovepixelart_ts-patch-mongoose)
\
[![Socket Badge](https://badge.socket.dev/npm/package/ts-patch-mongoose)](https://socket.dev/npm/package/ts-patch-mongoose)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/ilovepixelart/ts-patch-mongoose/badge)](https://securityscorecards.dev/viewer/?uri=github.com/ilovepixelart/ts-patch-mongoose)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/12473/badge)](https://www.bestpractices.dev/en/projects/12473)

## Motivation

ts-patch-mongoose is a plugin for mongoose.
\
I need to track changes of mongoose models and save them as patch history (audit log) in a separate collection. Changes must also emit events that I can subscribe to and react in other parts of my application. I also want to omit some fields from patch history.

## Supports and tested with

```json
{
  "node": ">=20",
  "mongoose": ">=6.12.0 <10"
}
```

CI tests on Node.js `22.x` and `24.x` against mongoose `6.12.0` (the lowest supported), `6.13.13`, `7.8.14`, `8.24.10`, and `9.12.2`, and on `26.x` with the mongoose version the lockfile pins.

## Features

- Track changes in mongoose models
- Save changes in a separate collection as a patch history
- Emit events when a model is created, updated or deleted
- Omit fields that you don't want to track in patch history
- Subscribe to one/many types of event
- Use events or patch history or both
- Supports ESM and CommonJS

## Installation

`mongoose` is a peer dependency: install it alongside `ts-patch-mongoose`.

```bash
npm install ts-patch-mongoose mongoose
pnpm add ts-patch-mongoose mongoose
yarn add ts-patch-mongoose mongoose
bun add ts-patch-mongoose mongoose
```

## Example

Works with any Node.js framework: Express, Fastify, Koa, Hono, Nest, etc.
\
How to use it with Express: [ts-express-tsx](https://github.com/ilovepixelart/ts-express-tsx)

Create your event constants in `events.ts`

```typescript
export const BOOK_CREATED = 'book-created'
export const BOOK_UPDATED = 'book-updated'
export const BOOK_DELETED = 'book-deleted'
```

Create your type `Book` in `types.ts`

```typescript
import type { Types } from 'mongoose'

export type Book = {
  title: string
  description?: string
  revision: number
  authorId: Types.ObjectId
  createdAt?: Date
  updatedAt?: Date
}
```

Set up your Mongoose model in `Book.ts`. The example uses your application’s `httpContext` and `SomeOtherModel`. Supply the schema type explicitly when registering typed callbacks with `Schema.plugin`.

```typescript
import { Schema, model } from 'mongoose'

import type { Book } from '../types'

import { patchHistoryPlugin, setPatchHistoryTTL } from 'ts-patch-mongoose'
import { BOOK_CREATED, BOOK_UPDATED, BOOK_DELETED } from '../constants/events'

// You can set patch history TTL in plain English or in milliseconds as you wish.
// This will determine how long you want to keep patch history.
// You don't need to use this global config in case you want to keep patch history forever.
// Execute this method after you connected to your database somewhere in your application.
// Durations use whole seconds, rounded down. Pass 0 to disable expiry.
// Negative and subsecond durations also disable expiry. Repeating this is safe.
// Invalid or over-limit durations report an error and leave the index unchanged.
// Updating an existing TTL requires MongoDB collMod permission.
// Optional second argument for custom error handling
setPatchHistoryTTL('1 month', (error) => console.error('TTL setup failed:', error))

const BookSchema = new Schema<Book>({
  title: {
    type: String,
    required: true
  },
  description: {
    type: String,
  },
  revision: { type: Number, default: 0 },
  authorId: {
    type: Schema.Types.ObjectId,
    required: true
  }
}, { timestamps: true })

BookSchema.plugin(patchHistoryPlugin<Book>, {
  // Provide your event constants to plugin
  eventCreated: BOOK_CREATED,
  eventUpdated: BOOK_UPDATED,
  eventDeleted: BOOK_DELETED,

  // You can omit some properties in case you don't want to save them to patch history
  omit: ['__v', 'createdAt', 'updatedAt'],

  // Additional options for patchHistoryPlugin
  // Everything below is optional and just shows you what you can do:

  // Code below is an abstract example, you can use any other way to get user, reason, metadata
  // These three properties will be added to patch history document automatically and gives you flexibility to track who, why and when made changes to your documents
  getUser: async () => {
    // For example: get user from http context
    // You should return an object, in case you want to save user to patch history
    return httpContext.get('user') as Record<string, unknown>
  },

  // Reason for the document change (create/update/delete) like: 'Excel upload', 'Manual update', 'API call', etc.
  getReason: async () => {
    // For example: get reason from http context, or any other place of your application
    // You should return a string, in case you want to save reason to patch history
    return httpContext.get('reason') as string
  },

  // You can provide any information you want to save along with patch history
  getMetadata: async () => {
    // For example: get metadata from http context, or any other place of your application
    // You should return an object, in case you want to save metadata to patch history
    return httpContext.get('metadata') as Record<string, unknown>
  },

  // Do something before deleting documents
  // The hook receives a nonempty array of snapshots. Throw to stop the delete.
  preDelete: async (docs) => {
    const bookIds = docs.map((doc) => doc._id)
    await SomeOtherModel.deleteMany({ bookId: { $in: bookIds } })
  },

  // History write failures default to console.error. A configured handler also
  // receives each failed getUser, getReason or getMetadata callback once.
  // Successful fields are retained and the failed field is omitted.
  onError: (error) => {
    console.error('Patch history error:', error)
  },

  // In case you just want to track changes in your models using events
  // and don't want to save changes to patch history collection
  // patchHistoryDisabled: true,
})

const Book = model('Book', BookSchema)

export default Book
```

Treat event documents and getter inputs as snapshots. The TypeScript declarations retain `HydratedDocument<T>` for compatibility, but the plugin also passes plain objects. Use the fields you need and account for projections and omissions. Avoid calling document methods such as `save()` on these values. The `preDelete` callback receives clones of the selected snapshots.

## Delete targets and cascades

For query deletes, the plugin reads matching documents on the primary before deletion. It uses the query’s collation, hint and session, and honors the sort on `findOneAndDelete`. A return projection does not limit the fields passed to `preDelete`. Throwing from this hook stops the delete.

On Mongoose 6, both `doc.remove()` and `doc.deleteOne()` run the document hooks. These methods and Mongoose 7’s `doc.deleteOne()` use the in-memory document, so projections and unsaved edits affect the snapshot. On Mongoose 8 and later, `doc.deleteOne()` uses query middleware.

On Mongoose 7.8, always pass the transaction session explicitly to `doc.deleteOne({ session })`. With only `transactionAsyncLocalStorage`, the document deletion can survive rollback even when the child deletes and history roll back. This also applies inside `withPatchTransaction`.

For an unprojected `findOneAndDelete`, history and events use the document MongoDB returned before Mongoose adds defaults. This includes changes made after the hook ran and rows that only matched after the initial read. The hook runs once for the original candidates and never runs for a late match.

Projected and count-only deletes use the initial snapshot, so same-ID changes can be stale. The plugin skips history and events for missing results, mismatched counts or a different returned ID. When a projection hides the ID or a count-only delete has an ambiguous target, it checks the primary for surviving candidates in batches of 1,000 IDs. Any survivor suppresses the entire batch of history and events. Direct ID deletes with a visible ID and unfiltered `deleteMany({})` need no extra read.

These checks cannot distinguish a separate deletion or ID reuse, or undo a cascade. For atomic cascades, use a transaction and pass the same session to the parent delete and all writes inside the hook.

## Field visibility in updates

Adding the first visible field or removing the last one produces a patch even when `omit` includes `_id`. Changes confined to omitted fields produce no history or update event. Use `eventOmit` to redact event snapshots separately.

When a save or a direct assignment in a standard update writes an entire top-level `select: false` array of primitive values, the plugin compares it with a slice of the stored array. The existing snapshot query normally reads at most the input length plus one element. Array setters can change the length, so those fields require the entire stored array. When a sibling update already requires a database readback, the plugin compares the full stored array before and after the write. Other query assignments use the final values Mongoose sends to MongoDB. An unchanged assignment contributes no patch and stays out of update events. A changed assignment retains the `add` operation, without publishing the old array. Use `eventOmit` to hide the new value from subscribers. This comparison excludes fields listed in `omit`, document arrays, positional edits and array operators. On Mongoose 6, query updates using this comparison load matching snapshots together because the cursor drops the slice projection.

## Updates evaluated by MongoDB

For `$inc` and `$mul` on Decimal128 and BigInt fields, dotted `$set` assignments to Date and Buffer fields, pushes and set additions to subdocument arrays, Mixed, Map and unknown paths, positional updates (`$`, `$[]`, `arrayFilters`), object predicates in `$pull` other than numeric `$nin`, and `$push` with `$sort`, `$slice` or `$position`, the plugin reads back the affected fields by original document ID. Aggregation pipelines can replace a whole document, so the plugin compares the full visible snapshots. Readback adds one query per batch of up to 500 IDs. A concurrent write to the same fields can appear in the change. Use a transaction when the snapshots must be isolated.

Top-level Date and Buffer `$set` assignments use Mongoose’s cast values without an extra query. Patches use UTC timestamps and base64 strings. Assigning an equivalent instant or identical bytes produces no change for that field.

Run `npm run bench:operator-cost` after building to measure one and 100 matching documents and verify the resulting events and history counts.

## Single-document update targets

For find-and-modify operations the plugin uses the returned ID to select the original snapshot. When a single write matches several candidates and returns no ID, the plugin checks the stored values against the candidate changes. This can require additional reads. If competing writers leave several plausible targets, the plugin skips recording the ambiguous change. Prefer a unique filter for reliable attribution.

## Lean and partial `insertMany` writes

For lean inserts, history and created events follow MongoDB’s handling of `undefined` in plain objects and arrays. Object fields become `null` by default. With `ignoreUndefined: true`, MongoDB omits them. Array slots become `null` in either case. A per-call setting overrides the connection default. Mongoose 6.12 hydrates lean inputs before writing and can strip undefined fields earlier.

The plugin observes insert options once per connection after the first `insertMany` call. Snapshot normalization requires no extra database commands and leaves caller input unchanged.

When a duplicate key interrupts an ordered batch, MongoDB can keep the rows before the duplicate. An unordered batch can also keep later rows. The plugin preserves the original rejection and records creates for the reported successes it can verify on the primary. Successful batches need no extra reads.

On a partial failure, the plugin checks up to 1,000 candidate IDs per read outside the failed session. It skips inconsistent inserted counts and rows missing after rollback. Verification is best effort. A concurrent deletion or reuse of an ID can change what the check sees. Use a transaction and abort on error when the entire batch must succeed together.

## History for successful `updateMany` calls

When MongoDB reports `modifiedCount: 0` for `updateMany`, the plugin skips update events and history even if its earlier snapshot predicted changes. A positive count cannot identify which documents changed. If two overlapping batches set the same status, reading back the final status cannot tell which writer set it first. Automatic timestamps can also make every matched document count as modified, even when the status stayed the same.

For accurate replay, run each competing batch in its own [transaction](#transactions). When batches overlap within a parent, an optional shared `serializeBy` key reduces retries within the same process. Choose a key shared by the competing batches, since their lists of IDs can differ.

```ts
await withPatchTransaction(
  mongoose.connection,
  async (session) => {
    await Detail.updateMany({ parent, _id: { $in: ids } }, { $set: { status: 'ignore' } }, { session })
  },
  { serializeBy: `details:${parent}` },
)
```

The plugin processes up to 500 candidate documents at a time. It skips empty patches, emits events in document order, then looks up the latest versions and inserts the history rows for that batch. A listener can run before earlier rows in the same batch reach the database.

Update history inserts are unordered. Outside `withPatchTransaction`, if MongoDB accepts only part of a batch, the plugin calls `onError` for each rejected row and does not retry the batch. An error without row details is reported once for the batch. Valid rows can succeed even when another row fails validation.

For create and delete history, Mongoose can complete an unordered write after rejecting invalid snapshots. Outside `withPatchTransaction`, the plugin reports each returned validation error through `onError` and retains the valid rows. Older Mongoose versions can return only a zero insert count when all snapshots fail. In that case the plugin reports one batch error. Inside `withPatchTransaction`, the first reported error aborts the attempt and discards its queued events.

## Update version numbers

Updates use the stored `collectionName` and `collectionId` together to find the next version. Reusing an ID in another collection starts an independent sequence. Each sequence continues from the highest existing version, including entries written by older releases. Create and delete snapshots still use version zero.

New update rows carry an internal `versioned: true` flag visible in raw MongoDB reads. The partial unique index `unique_update_version` protects these rows, leaving historical duplicates untouched. With automatic indexing disabled, provision the index before enabling writers.

```js
db.history.createIndex(
  { collectionName: 1, collectionId: 1, version: -1 },
  { name: 'unique_update_version', unique: true, partialFilterExpression: { versioned: true } }
)
```

Deploy the index and upgrade all writers before relying on uniqueness. On a collision the plugin looks up the winning version and retries the affected row without repeating events or metadata callbacks. Within one plugin instance, single and bulk retries that share a collection and document ID wait for each other. Bulk retries keep the conflicting rows together and skip successful rows. First attempts and other processes can still compete for the same version. The first retry is immediate once the writer reaches the front of the queue. Further version collisions trigger randomized waits of 1–32 ms before rereading the version. Each row has a limit of 16 attempts. Persistent conflicts reach `onError`. Concurrent writes can still observe the same original document, so distinct versions alone cannot guarantee replay in database commit order. For replay under contention, wrap each competing write in its own `withPatchTransaction` call and pass its session to the write. MongoDB can then retry conflicting transactions from a fresh snapshot. Keep the callback safe to repeat.

## Transactions

Save, update and delete snapshots use the session supplied on the write, including matched upserts and reads of newly inserted documents. Passing a session on a query alone does not enlist the history writes. With `transactionAsyncLocalStorage` enabled and `connection.transaction()`, Mongoose also supplies the session to history operations on the same connection. Otherwise history can survive a rollback.

By default, events are delivered during the write. An abort cannot retract a delivered event, and a transaction retry may deliver it again. On update and delete queries, `ignoreEvent: true` suppresses events and `ignorePatchHistory: true` skips recording. Setting both or using `ignoreHook: true` also skips `preDelete`. These query flags do not control `save()` or `insertMany()`. For work that must happen only after commit, use the helper below or store an outbox entry in the same transaction.

Use `withPatchTransaction` for in-process delivery after a successful commit. It runs `connection.transaction()`, returns the callback result and buffers events in callback order. An aborted attempt discards its events. A driver retry gets a fresh queue.

```ts
import { withPatchTransaction } from 'ts-patch-mongoose'

await withPatchTransaction(mongoose.connection, async (session) => {
  await Book.updateOne({ _id: bookId }, { $set: { title } }, { session })
})
```

The event queue covers every plugin event in the async callback, including events from writes without a session. Await each operation, use the supplied session throughout and let the helper handle commit and abort. Keep independent work outside the callback. Inside the helper, history reads and writes use the transaction session even with Mongoose transaction async local storage disabled. Use the same MongoDB client as the History model. A sessionless application write can still survive rollback while its history is discarded. A rejected history write inside the helper reaches `onError` and aborts the attempt, even if the callback catches the write error. The driver can retry a transient transaction failure. Metadata getter failures retain the usual best-effort behavior. Buffering costs memory proportional to event payloads and a process crash can lose events. Use a transactional outbox for durable delivery.

### Recover from a transaction error

A connection loss during a write can cause the driver to repeat the whole callback. A lost commit acknowledgement can cause it to retry only the commit. The helper delivers buffered events once it receives a successful commit result. A history write can reach `onError` during an attempt that the driver subsequently retries successfully.

If the helper rejects with `UnknownTransactionCommitResult`, the document and history may already be committed. The helper discards the unconfirmed events and releases the queue key. **Do not blindly repeat a non-idempotent operation** such as an increment. Use a unique operation ID recorded in the same transaction to reconcile the result and prevent duplicate writes. Use a transactional outbox when delivery must survive an uncertain commit.

### Limit contention on a frequently updated document

If many callers update the same document, supply a shared `serializeBy` key in the third argument. Include the collection and document ID so unrelated documents can proceed independently.

```ts
await withPatchTransaction(
  mongoose.connection,
  async (session) => {
    await Book.updateOne({ _id: bookId }, { $inc: { revision: 1 } }, { session })
  },
  {
    serializeBy: JSON.stringify([Book.collection.name, bookId]),
    queueSignal: AbortSignal.timeout(2_000),
  },
)
```

Calls with the same key and connection run in submission order within one plugin instance. Each call waits before opening a session and keeps its turn through driver retries and synchronous event delivery. A rejected transaction releases the next caller. Wait time is outside the driver's transaction timeout. A slow callback delays every subsequent caller for its key.

The optional `queueSignal` limits waiting for a turn. The example allows two seconds. You can also pass an `AbortController` signal and call `abort()` to cancel pending work. A signal that has already aborted or aborts while waiting rejects the call with `signal.reason`. The callback never runs and no session opens. Once a transaction starts, the signal has no effect on it or its retries. Other callers keep their places.

Without a signal the queue has no deadline or size limit. Each waiter retains its callback and captured data until it starts or is cancelled. Keep payloads small and bound incoming work when a key is busy.

Use a nonblank string and call keyed transactions at the top level. The helper rejects nested keyed calls to prevent deadlocks. Calls without a key start as usual. Other processes, connections and unkeyed callers can still compete, so keep the callback safe to retry.

## Event payloads and bulk writes

The `omit` option filters history and patch operations. Updated events still include the full visible `oldDoc` and `doc`, including omitted fields. Select the fields intended for the recipient before forwarding an event. Create and delete event documents use the omission list.

Set `eventOmit: ['details.token', 'tags.private']` to filter event data separately. With a nonempty list, all event documents are plain JSON snapshots filtered by both `omit` and `eventOmit`. Dates, ObjectIds and BigInts become strings. Updated events compare the filtered snapshots, including values in JSON Patch tests and array operations. Changes invisible after filtering produce no updated event. History and metadata callbacks still see their usual inputs. Paths refer to serialized field names, so include any aliases introduced by your transforms.

`Model.bulkWrite()` bypasses the plugin’s individual write hooks. A bulk operation can change one document twice and restore its original value, leaving no difference to record from snapshots. An unordered failure can also leave successful writes behind. Applications that publish their own bulk events can continue doing so. Use tracked model methods when each change needs plugin history.

## Subscribe

You can subscribe to events using patchEventEmitter anywhere in your application `handlers/BookHandler.ts`

```typescript
import { patchEventEmitter } from 'ts-patch-mongoose'
import { BOOK_CREATED, BOOK_UPDATED, BOOK_DELETED } from '../constants/events'

patchEventEmitter.on(BOOK_CREATED, ({ doc }) => {
  try {
    console.log('Event - book created', doc)
    // Do something with doc here
  } catch (error) {
    console.error(error)
  }
})

patchEventEmitter.on(BOOK_UPDATED, ({ doc, oldDoc, patch }) => {
  try {
    console.log('Event - book updated', doc, oldDoc, patch)
    // Do something with doc, oldDoc and patch here
  } catch (error) {
    console.error(error)
  }
})

patchEventEmitter.on(BOOK_DELETED, ({ oldDoc }) => {
  try {
    console.log('Event - book deleted', oldDoc)
    // Do something with oldDoc here
  } catch (error) {
    console.error(error)
  }
})
```

## NestJS

```typescript
import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose'
import { patchHistoryPlugin } from 'ts-patch-mongoose'

@Schema({ timestamps: true })
export class Book {
  @Prop({ type: String, required: true })
  title!: string

  @Prop({ type: String })
  description?: string
}

export const BookSchema = SchemaFactory.createForClass(Book)

BookSchema.plugin(patchHistoryPlugin, {
  eventCreated: 'book-created',
  eventUpdated: 'book-updated',
  eventDeleted: 'book-deleted',
  omit: ['__v', 'createdAt', 'updatedAt'],
})
```

## Contributing

Check [CONTRIBUTING.md](CONTRIBUTING.md)

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details

## Check my other projects

- [ts-migrate-mongoose](https://github.com/ilovepixelart/ts-migrate-mongoose) - Migration framework for mongoose
- [ts-cache-mongoose](https://github.com/ilovepixelart/ts-cache-mongoose) - Cache plugin for mongoose Queries and Aggregate (in-memory, redis)
