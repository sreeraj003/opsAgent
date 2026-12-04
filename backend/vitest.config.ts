import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The PostgreSQL integration tests share one database and truncate its
    // tables, so test files must not run at the same time.
    fileParallelism: false,
  },
});
