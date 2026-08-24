import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Checkmate AI Receptionist — Dashboard",
  description: "Your business's calls, callers, and leads.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
