import { join } from "node:path";
import { ezdesignSource } from "@cychien/ezdesign/vite";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "esbuild";
import { defineConfig, type Plugin } from "vite";

function previewReact(): Plugin {
  const id = "virtual:preview-react";
  return {
    name: "preview-react",
    resolveId: name => name === id ? "\0" + id : null,
    async load(name) {
      if (name !== "\0" + id) return;
      const bundle = await build({
        stdin: { contents: 'window.React = require("react"); window.ReactDOM = require("react-dom/client");', resolveDir: import.meta.dirname },
        bundle: true, minify: true, write: false, legalComments: "inline",
      });
      return `export default ${JSON.stringify(bundle.outputFiles[0]!.text)};`;
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [previewReact(), ezdesignSource(), react(), tailwindcss()],
  build: {
    outDir: "dist",
    // Browsers may still hold the page in the place of a script under /assets itself, kept there for good by an earlier release.
    assetsDir: "assets/v2",
    emptyOutDir: true,
    license: { fileName: "licenses.md" },
    rolldownOptions: { input: ["index.html", "about.html", "privacy.html"].map((page) => join(import.meta.dirname, page)) },
  },
  server: {
    proxy: {
      "/v1": { target: process.env.BUCKY_DEV_API ?? "http://127.0.0.1:8787", ws: true },
      ...(process.env.BUCKY_DEV_GATEWAY ? { "/__dev": { target: process.env.BUCKY_DEV_GATEWAY } } : {}),
    },
  },
});
