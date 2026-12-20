import { build } from "esbuild";

await build({
  entryPoints: ["dist/src/index.js"],
  // Preserve import.meta.url relative paths to migrations, assets and dapps.js.
  outfile: "dist/src/server.js",
  platform: "node",
  target: "node24",
  format: "esm",
  bundle: true,
  minify: true,
  keepNames: true,
  // Keep Zod's module initialization order and leave optional SDKs behind
  // dynamic imports. The image retains the compiled handlers and npm dependencies.
  external: ["express", "pg", "zod", "@walletconnect/*", "@reown/walletkit", "./dapps.js"],
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
