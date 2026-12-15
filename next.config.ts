import type { NextConfig } from "next";

// basePath for GitHub Pages project sites (https://<user>.github.io/<repo>/).
// Set NEXT_PUBLIC_BASE_PATH=/repo-name in your GitHub Actions env (or .env).
// For a custom domain or user/org page (https://<user>.github.io/), leave empty.
const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";

const nextConfig: NextConfig = {
  // Static HTML export — deployable to GitHub Pages (no server runtime needed;
  // media is peer-to-peer; signaling must remain static/edge compatible).
  output: "export",
  basePath: basePath || undefined,
  assetPrefix: basePath || undefined,
  images: {
    unoptimized: true,
  },
  reactStrictMode: false,
  compiler: { removeConsole: { exclude: ['error'] } },
};

export default nextConfig;
