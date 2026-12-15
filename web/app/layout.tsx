import type { Metadata, Viewport } from "next";
import { Barlow } from "next/font/google";
import { Shell } from "@/components/ui";
import "./globals.css";

// Barlow takes its shapes from California highway and rail signage; self-hosted at build time (CSP allows only 'self').
const sign = Barlow({ weight: ["500", "600", "700", "800"], subsets: ["latin"], variable: "--font-sign", display: "swap" });

export const metadata: Metadata = {
  title: "DropLake: CSV in, queryable table out",
  description: "Drop a CSV in the browser; a serverless AWS pipeline turns it into a typed, quality-checked table you can query with SQL.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#141414" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={sign.variable}>
      <body>
        <Shell>{children}</Shell>
      </body>
    </html>
  );
}
