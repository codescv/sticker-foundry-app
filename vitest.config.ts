import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = dirname(fileURLToPath(import.meta.url));
const candidates = [
  'packages/protocol',
  'apps/relay',
  'apps/bridge',
  'apps/client',
];

export default defineConfig({
  test: {
    projects: candidates.filter((dir) => existsSync(join(root, dir, 'package.json'))),
  },
});
