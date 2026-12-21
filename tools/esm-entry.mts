import { writeFileSync } from 'node:fs'

// Keep pkgroll's two declaration formats. Both runtime entries must share
// the History model, event emitter, retry queues and transaction context.
writeFileSync('dist/index.mjs', "export { patchEventEmitter, patchHistoryPlugin, setPatchHistoryTTL, withPatchTransaction } from './index.cjs'\n")
