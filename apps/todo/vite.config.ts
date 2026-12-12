import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  // Reachable over Tailscale for phone testing.
  server: { allowedHosts: [".ts.net"] },
  plugins: [
    react(),
    // Runs the Worker, and Durable Objects inside `vite dev`, same as production.
    cloudflare(),
    VitePWA({
      registerType: "autoUpdate",
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,png}"],
        // The API must always hit the network.
        navigateFallbackDenylist: [/^\/api\//],
      },
      manifest: {
        name: "Spaces Todo",
        short_name: "Todo",
        description: "Shared todo lists that work offline. The example app for spaces-kit.",
        theme_color: "#111111",
        background_color: "#111111",
        display: "standalone",
        icons: [{ src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
      },
    }),
  ],
});
