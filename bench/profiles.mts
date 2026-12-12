export type Profile = (typeof PROFILES)[number]
// The plugin configurations the bench compares. plugin is passed to patchHistoryPlugin; callOptions go
// to every call that takes options (also on the model without the plugin); transaction runs each cell's
// operation inside one committed transaction with its session passed to every call.
export const EVENTS = { eventCreated: 'bench-created', eventUpdated: 'bench-updated', eventDeleted: 'bench-deleted' }

export const PROFILES = [
  { name: 'default', plugin: EVENTS },
  { name: 'history-only', plugin: {} },
  { name: 'events-only', plugin: { ...EVENTS, patchHistoryDisabled: true } },
  // A top-level key, a nested path and a key inside array elements.
  { name: 'omit', plugin: { ...EVENTS, omit: ['tags', 'meta.secret', 'items.secret'] } },
  {
    name: 'getters',
    plugin: {
      ...EVENTS,
      getUser: async () => ({ id: 'user' }),
      getReason: async () => 'reason',
      getMetadata: async () => ({ source: 'bench' }),
    },
  },
  { name: 'ignore', plugin: EVENTS, callOptions: { ignorePatchHistory: true, ignoreEvent: true } },
  { name: 'transaction', plugin: EVENTS, transaction: true },
]

export const makeSchema = (mongoose: typeof import('mongoose').default) =>
  new mongoose.Schema({
    key: String,
    n: Number,
    payload: String,
    tags: [String],
    meta: { a: String, secret: String },
    items: [{ name: String, secret: String }],
  })

// Whether the model without the plugin behaves differently under the profile, so it needs its own run.
export const changesPlainSide = (profile: Profile) => Boolean(profile.callOptions || profile.transaction)
