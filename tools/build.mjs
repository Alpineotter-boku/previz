// Builds the in-browser converter and copies the viewer's libraries into vendor/.
// Needs the packages in _deps (not in git):
//   cd _deps && npm install playcanvas@2.24.3 @playcanvas/splat-transform@3.13.1 @playcanvas/supersplat-viewer@1.44.0 esbuild@0.25
// then:  node tools/build.mjs
import { build } from '../_deps/node_modules/esbuild/lib/main.js';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, '_deps', 'node_modules');
const copy = (from, to) => { mkdirSync(dirname(join(root, to)), { recursive: true }); copyFileSync(join(nm, from), join(root, to)); };

// converter worker: splat-transform + PlayCanvas in one module (workers have no import maps)
await build({
  entryPoints: [join(root, 'tools', 'convert-lod.src.js')],
  outfile: join(root, 'vendor', 'st', 'convert-lod.js'),
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', minify: true, legalComments: 'eof',
  nodePaths: [nm],
  external: ['node:*'],
  logLevel: 'warning',
});
copy('@playcanvas/splat-transform/dist/worker.mjs', 'vendor/st/worker.mjs');
copy('@playcanvas/splat-transform/lib/webp.wasm', 'vendor/st/webp.wasm');
copy('@playcanvas/splat-transform/LICENSE', 'vendor/st/LICENSE-splat-transform');

// viewer: the SuperSplat viewer and the engine it runs on
copy('playcanvas/build/playcanvas.min.mjs', 'vendor/pc/playcanvas.min.mjs');
for (const f of ['parsers/spz-parser.mjs', 'xr/xr-controllers.mjs', 'xr/xr-navigation.mjs']) copy(`playcanvas/scripts/esm/${f}`, `vendor/pc/playcanvas/scripts/esm/${f}`);
for (const f of ['viewer.js', 'viewer.css', 'settings.js', 'gsaf-decoder.wasm', 'zstd-decoder.wasm']) copy(`@playcanvas/supersplat-viewer/dist/${f}`, `vendor/pc/${f}`);
copy('playcanvas/LICENSE', 'vendor/pc/LICENSE-playcanvas');
copy('@playcanvas/supersplat-viewer/LICENSE', 'vendor/pc/LICENSE-supersplat-viewer');
console.log('built vendor/st and vendor/pc');
