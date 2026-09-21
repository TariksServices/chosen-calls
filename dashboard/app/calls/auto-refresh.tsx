"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

// Keeps the calls list current without a manual reload (2026-09-21):
//   - every REFRESH_INTERVAL_MS while the tab is visible, re-run the
//     page's server query via router.refresh() — no full reload, scroll
//     and state preserved, RLS still the only data gate;
//   - the moment the tab or phone comes back to the foreground, refresh
//     at once (the "I just unlocked my phone" case that matters most);
//   - while hidden, do nothing — no reads for a page nobody is looking at.
export const REFRESH_INTERVAL_MS = 45_000;

export function AutoRefresh() {
  const router = useRouter();
  const [lastRefreshed, setLastRefreshed] = useState<Date | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const refresh = () => {
      router.refresh();
      setLastRefreshed(new Date());
    };
    const start = () => {
      if (timer === null) timer = setInterval(() => {
        if (document.visibilityState === "visible") refresh();
      }, REFRESH_INTERVAL_MS);
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        refresh();
        start();
      } else {
        stop();
      }
    };
    start();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", refresh);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", refresh);
    };
  }, [router]);

  return (
    <p className="muted auto-refresh" aria-live="polite">
      Updates automatically every {REFRESH_INTERVAL_MS / 1000}s
      {lastRefreshed !== null ? ` · last checked ${lastRefreshed.toLocaleTimeString("en-US", { timeStyle: "short" })}` : ""}
    </p>
  );
}
