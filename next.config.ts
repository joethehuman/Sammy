import type { NextConfig } from "next";

const config: NextConfig = {
  experimental: {
    serverActions: { bodySizeLimit: "7mb" },
    // Fully prefetched member and owner views live briefly in this browser tab.
    staleTimes: { static: 30 },
  },
  // Let Next emit PDFium's WASM for both the server and the browser worker.
  // PDFKit and Tesseract still need their package-relative resources at runtime.
  serverExternalPackages: ["pdfkit", "tesseract.js"],
};
export default config;
