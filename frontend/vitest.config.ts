// vitest.config.ts — Phase 0 migration from vitest.config.js
// Added: `@/*` path alias (plan 0.2)
// Retained: jsdom, one fork worker, root and contract-test path resolution.
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { statSync } from 'node:fs';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// On the two reference main runs, file size predicted the cost of the large
// component suites better than file count. Use identical checkout metadata
// on every worker, never timings from a runner's local cache.
export class BalancedVitestSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard;
    if (!shard) return files;

    const ranked = files.map(file => ({
      file,
      weight: Math.max(1, statSync(file.moduleId).size),
    }));
    ranked.sort((a, b) => {
      if (a.weight !== b.weight) return b.weight - a.weight;
      // Tie-break without depending on OS locale or discovery order.
      const left = a.file.moduleId;
      const right = b.file.moduleId;
      return left < right ? -1 : left > right ? 1 : 0;
    });

    const groups = Array.from({ length: shard.count }, () => ({
      weight: 0,
      files: [] as TestSpecification[],
    }));
    for (const { file, weight } of ranked) {
      const lightest = groups.reduce((a, b) => a.weight <= b.weight ? a : b);
      lightest.files.push(file);
      lightest.weight += weight;
    }
    return groups[shard.index - 1].files;
  }
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  test: {
    globals: true,
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{js,jsx,ts,tsx}'],
    exclude: [
      'e2e/**',
      'node_modules/**',
      'dist/**',
      '**/playwright.config.*',
    ],
    css: true,
    // Fix: ensure process.cwd() resolves to the frontend directory,
    // not the project root. This fixes contract tests that use
    // path.resolve(process.cwd(), 'src') to read source files.
    root: __dirname,
    // Use one fork worker and reset modules/mocks between files, as Vitest 3 did.
    pool: 'forks',
    maxWorkers: 1,
    isolate: true,
    sequence: { sequencer: BalancedVitestSequencer },
    // Vitest 5 clears mocks by default; preserve the previous history behavior.
    clearMocks: false,
  }
});
