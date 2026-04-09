import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Allow importing TypeScript source directly from @polymarket/shared
  transpilePackages: ["@polymarket/shared"],
};

export default nextConfig;
