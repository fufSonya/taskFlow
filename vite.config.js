import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: ".",
  plugins: [tailwindcss()],
  server: {
    proxy: {
      "/graphql": "http://127.0.0.1:4000",
    },
  },
  build: {
    outDir: "dist",
  },
});
