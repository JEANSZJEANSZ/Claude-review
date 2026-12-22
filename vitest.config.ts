import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Many tests run git or other programs. The default of 5 s is too short on a busy PC and on hosted CI machines.
  test: { include: ['test/unit/**/*.test.ts'], testTimeout: process.env.CI ? 60000 : 20000, hookTimeout: process.env.CI ? 60000 : 20000 },
});
