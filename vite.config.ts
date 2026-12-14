import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  // pdf.js starts its worker as a module worker.
  worker: { format: "es" },
  // Bundled up front: found later (it is only imported by a worker), it would reload the open page.
  optimizeDeps: { include: ["@embedpdf/pdfium"] },
  build: {
    target: "es2022",
    // Lower modern CSS (nesting) for older system webviews.
    cssTarget: ["chrome105", "safari15", "edge105"],
    chunkSizeWarningLimit: 2000,
    sourcemap: false,
  },
});
