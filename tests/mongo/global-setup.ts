import { MongoMemoryReplSet } from 'mongodb-memory-server'

import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    mongoUri: string
  }
}

// Most suites use separate databases on this replica set (tests/mongo/server.ts).
// Transaction recovery tests start a private replica set for server-wide failpoints.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } })
  project.provide('mongoUri', replSet.getUri())
  return async () => {
    await replSet.stop({ doCleanup: true, force: true })
  }
}
