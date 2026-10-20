import tailwind from "bun-plugin-tailwind";
import { rm } from "node:fs/promises";
import path from "node:path";

// The backend URL is baked into the bundle at build time (BUN_PUBLIC_BACKEND_URL). A
// production build that silently falls back to localhost would ship a site whose every
// request fails, so refuse to build one.
if (process.env.NODE_ENV === "production") {
  const backend = process.env.BUN_PUBLIC_BACKEND_URL;
  if (!backend || /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(backend)) {
    console.error("Refusing to build for production: set BUN_PUBLIC_BACKEND_URL to the deployed backend's public https URL (not unset, not localhost).");
    process.exit(1);
  }
}

const outdir = path.join(process.cwd(), "dist");
await rm(outdir, { recursive: true, force: true });

const entrypoints = [...new Bun.Glob("src/**/*.html").scanSync()];

const result = await Bun.build({
  entrypoints,
  outdir,
  plugins: [tailwind],
  minify: true,
  target: "browser",
  sourcemap: "linked",
  // Inline BUN_PUBLIC_* only (same rule as bunfig.toml [serve.static]) so
  // process.env.BUN_PUBLIC_* is not left unresolved in the browser bundle.
  env: "BUN_PUBLIC_*",
  define: {
    "process.env.NODE_ENV": JSON.stringify("production"),
  },
});

for (const output of result.outputs) {
  console.log(` ${path.relative(process.cwd(), output.path)}  ${(output.size / 1024).toFixed(1)} KB`);
}
