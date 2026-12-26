import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  // Data URLs would need an exception in the content security policy.
  build: { outDir: "../dist/web", emptyOutDir: true, target: "es2023", assetsInlineLimit: 0, modulePreload: { polyfill: false } },
  server: { port: 9559, proxy: { "/api": "http://127.0.0.1:9550" } },
});
