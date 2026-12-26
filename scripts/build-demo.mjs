// Builds the broken shop of the demo: a server with the SDK inside, and a minified page. Both have source maps.
import { build } from "esbuild";
import { injectFolder } from "../dist/cli/sourcemaps.js";

const common = { bundle: true, sourcemap: true, logLevel: "warning" };
await build({
  ...common,
  entryPoints: ["src/demo/shop/server.ts"],
  outfile: "dist/demo/shop.mjs",
  platform: "node",
  format: "esm",
  target: "node22",
  // Some packages in the SDK still use require().
  banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
});
await build({ ...common, entryPoints: ["src/demo/shop/page.ts"], outfile: "dist/demo/assets/shop.js", minify: true, format: "iife", target: "es2022" });
injectFolder("dist/demo", () => undefined);
