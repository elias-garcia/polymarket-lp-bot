import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Transpile the shared schema package (TypeScript source, not pre-built).
  transpilePackages: ["@polymarket/db"],
};

export default nextConfig;
