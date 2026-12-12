import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  // `cloudflare()` runs the Worker and its Durable Objects inside `vite dev`, the same as in production.
  plugins: [react(), cloudflare()],
  // One copy of React even when the kit is a `link:` to a checkout with its own node_modules.
  resolve: { dedupe: ["react", "react-dom"] },
});
