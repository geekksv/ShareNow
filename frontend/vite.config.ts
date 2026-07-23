import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Tailwind v4 is configured entirely through this plugin plus an
// `@import "tailwindcss"` in src/index.css. There is no tailwind.config.js and
// no PostCSS step - `npx tailwindcss init -p` does not exist in v4.
export default defineConfig({
  plugins: [react(), tailwindcss()],

  // The shipped config.json carries an empty signalingUrl, meaning "the host
  // that served this page" - which is what makes the single-service Render
  // deployment need no post-deploy edit. This proxy makes that same config
  // work in development, where Vite serves on :5173 and the signaling server
  // runs on :8080, so there is one configuration for both rather than a value
  // that has to be remembered and changed at deploy time.
  server: {
    proxy: {
      "/socket.io": {
        target: "http://127.0.0.1:8080",
        ws: true, // signaling is a WebSocket; without this it silently falls back
        changeOrigin: true,
      },
    },
  },
});
