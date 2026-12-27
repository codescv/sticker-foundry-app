// Bundle @sticker-foundry/bridge library & CLI into ESM artifacts (ws, qrcode, and node:* stay external).
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

const common = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: true,
  legalComments: 'none',
  external: ['ws', 'qrcode', 'node:sqlite'],
  logLevel: 'info',
};

await build({
  ...common,
  entryPoints: [path.join(here, 'src/index.ts')],
  outfile: path.join(here, 'dist/index.js'),
  banner: {
    js: [
      "import { createRequire as __sfBridgeRequire } from 'node:module';",
      'const require = __sfBridgeRequire(import.meta.url);',
    ].join('\n'),
  },
});

const cliOut = path.join(here, 'dist/cli.js');
await build({
  ...common,
  entryPoints: [path.join(here, 'src/cli.ts')],
  outfile: cliOut,
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __sfBridgeCliRequire } from 'node:module';",
      'const require = __sfBridgeCliRequire(import.meta.url);',
    ].join('\n'),
  },
});

fs.chmodSync(cliOut, 0o755);
