import type { NextConfig } from "next";

// Static export for S3 + CloudFront: no Next.js server, all data comes from the API in the browser.
const nextConfig: NextConfig = {
  output: "export",
  trailingSlash: true, // /jobs/ -> out/jobs/index.html, matched by the CloudFront rewrite function
  images: { unoptimized: true },
};

export default nextConfig;
