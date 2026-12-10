import type { Metadata } from "next";
import Script from "next/script";
import "./globals.css";

export const metadata: Metadata = {
  title: "IOSIS Operations Hub",
  description: "A shared operations workspace for IOSIS teams.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    // The Telegram Web App SDK (loaded beforeInteractive) intentionally sets CSS
    // variables such as --tg-viewport-height on <html> before React hydrates.
    // suppressHydrationWarning applies to this element's own attributes only;
    // mismatches in <body> and all children are still reported.
    <html lang="en" suppressHydrationWarning>
      <body>
        <Script src="https://telegram.org/js/telegram-web-app.js" strategy="beforeInteractive" />
        {children}
      </body>
    </html>
  );
}
