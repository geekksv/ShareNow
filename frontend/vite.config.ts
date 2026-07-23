import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Tailwind v4 is configured entirely through this plugin plus an
// `@import "tailwindcss"` in src/index.css. There is no tailwind.config.js and
// no PostCSS step - `npx tailwindcss init -p` does not exist in v4.
export default defineConfig({
  plugins: [react(), tailwindcss()],
});
