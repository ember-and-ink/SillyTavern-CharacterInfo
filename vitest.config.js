import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        // Pure modules run in plain Node; DOM-facing test files opt into
        // jsdom with a `@vitest-environment jsdom` header.
        environment: 'node',
        include: ['test/**/*.test.js'],
    },
});
