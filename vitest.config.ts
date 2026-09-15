import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Live vault tests share the asx-vault container; parallel files race on users/passwd.
    fileParallelism: false,
    setupFiles: ['./vitest.setup.ts'],
  },
});
