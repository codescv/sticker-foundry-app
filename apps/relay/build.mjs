// Bundle the relay into a single ESM file. Externalize @google-cloud/storage and ws (installed via pnpm deploy --prod).
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));

await build({
  entryPoints: [path.join(here, 'src/index.ts')],
  outfile: path.join(here, 'dist/index.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  legalComments: 'none',
  external: ['@google-cloud/storage', 'ws'],
  banner: {
    js: [
      "import { createRequire as __sfCreateRequire } from 'node:module';",
      'const require = __sfCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'info',
});
