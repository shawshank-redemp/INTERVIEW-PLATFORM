import { serve } from "bun";
import index from "./index.html";

// `bun run start` bundles the app (and bakes in BUN_PUBLIC_BACKEND_URL) when the server
// boots. Refuse to serve a production site that would call localhost.
if (process.env.NODE_ENV === "production") {
  const backend = process.env.BUN_PUBLIC_BACKEND_URL;
  if (!backend || /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(backend)) {
    console.error("Refusing to start in production: set BUN_PUBLIC_BACKEND_URL to the deployed backend's public https URL (not unset, not localhost).");
    process.exit(1);
  }
}

const server = serve({
  routes: {
    // Serve index.html for all unmatched routes.
    "/*": index,
  },

  development: process.env.NODE_ENV !== "production" && {
    // Enable browser hot reloading in development
    hmr: true,

    // Echo console logs from the browser to the server
    console: true,
  },
});

console.log(`🚀 Server running at ${server.url}`);
