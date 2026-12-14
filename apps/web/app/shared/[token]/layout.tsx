import type { Metadata } from "next";

// A shared link must never be indexed, and the address must not leak to other sites through the Referer header.
export const metadata: Metadata = {
  title: "Shared submission · iktva Forum 2027",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default function SharedLayout({ children }: { children: React.ReactNode }) {
  return children;
}
