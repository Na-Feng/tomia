import { resolve } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { daemonBuildId } from "./src/build-id.js";

const backendBuildId = daemonBuildId(import.meta.dirname);

export default defineConfig({
  define: {
    __TOMIA_UI_BUILD_ID__: JSON.stringify(backendBuildId),
  },
  root: resolve(import.meta.dirname, "src/ui"),
  plugins: [react(), tailwindcss()],
  worker: {
    format: "es",
  },
  build: {
    outDir: resolve(import.meta.dirname, "dist/ui"),
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "code-highlight", test: /src[\/]ui[\/]codeHighlight\.ts$/ },
          ],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "^/api/": {
        target: process.env.TOMIA_DEV_PROXY ?? "http://127.0.0.1:4000",
        changeOrigin: false,
      },
    },
  },
});
