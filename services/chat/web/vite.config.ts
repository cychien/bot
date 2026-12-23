import { ezdesignSource } from "@cychien/ezdesign/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [ezdesignSource(), react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true, license: { fileName: "licenses.md" } },
  server: {
    proxy: {
      "/v1": { target: process.env.BUCKY_DEV_API ?? "http://127.0.0.1:8787", ws: true },
      ...(process.env.BUCKY_DEV_GATEWAY ? { "/__dev": { target: process.env.BUCKY_DEV_GATEWAY } } : {}),
    },
  },
});
