import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 20_000,
    maxConcurrency: 4,
    poolOptions: {
      forks: { maxForks: 4 },
      threads: { maxThreads: 4 }
    }
  }
})
