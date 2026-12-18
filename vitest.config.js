import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.{test,spec}.{js,mjs}'],
    testTimeout: 30000,
    // The real-DB integration files share one database and seed vendors at the same
    // coordinates (repairs-market vs repairs-phase2), so running files in parallel makes
    // them see each other's vendors/offers. Files run one after another; tests inside a file stay ordered.
    fileParallelism: false,
    // Legacy per-location shop tests assert multi-store behaviour; single-store mode
    // (production default) has its own tests that switch it on explicitly.
    env: { SINGLE_STORE_MODE: 'false', SELL_FULL_CHECK_REQUIRED: 'false' },
  },
})
