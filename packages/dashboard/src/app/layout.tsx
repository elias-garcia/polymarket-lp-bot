import type { Metadata } from "next";
import "./globals.css";
import { Sidebar } from "@/components/sidebar";

export const metadata: Metadata = {
  title: "Polymarket LP",
  description: "Liquidity rewards farming bot dashboard",
  icons: { icon: "/icon.svg" },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <html lang="en" className="h-full">
      <body
        className="h-full bg-background text-foreground antialiased"
        suppressHydrationWarning
      >
        <div className="flex h-full flex-col md:flex-row">
          <Sidebar />
          <main className="flex-1 overflow-y-auto p-4 pb-24 md:p-6 md:pb-6">
            {children}
          </main>
        </div>
      </body>
    </html>
  );
}
