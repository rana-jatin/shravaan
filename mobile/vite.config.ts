import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // host: true binds 0.0.0.0, not just localhost — the point of this package
  // is to be opened from an actual phone on the same network, not just a
  // desktop browser, and the default Vite bind is unreachable from one.
  server: { port: 5174, host: true },
});
