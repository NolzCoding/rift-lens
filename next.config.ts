import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The launcher runs the dev server for players: its corner badge covered the live page's Details bar.
  devIndicators: false,
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
