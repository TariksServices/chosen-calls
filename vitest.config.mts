import { defineConfig } from "vitest/config";

// Test files are co-located with source (src/**/*.test.ts) and excluded from
// tsconfig.json's build (see its "exclude") so `npm run build` never emits
// them into dist/ or takes a compile-time dependency on vitest. Vitest
// transforms TypeScript itself (esbuild), independent of tsc.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    setupFiles: ["./vitest.setup.ts"],
  },
});
