import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Chosen Calls — Dashboard",
  description: "Your business's calls, callers, and leads.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        {/* Brand mark, same drawing and color as chosencalls.com's header. */}
        <a className="brand" href="https://www.chosencalls.com/" aria-label="Chosen Calls home">
          <svg viewBox="0 0 64 64" width="28" height="28" aria-hidden="true">
            <circle cx="32" cy="32" r="4.5" fill="#7a4a24" />
            <path d="M 40.36 41.96 A 13 13 0 1 1 40.36 22.04" fill="none" stroke="#7a4a24" strokeWidth="6" strokeLinecap="round" />
            <path d="M 47.43 50.38 A 24 24 0 1 1 47.43 13.62" fill="none" stroke="#7a4a24" strokeWidth="6.5" strokeLinecap="round" />
          </svg>
          Chosen Calls
        </a>
        {children}
      </body>
    </html>
  );
}
