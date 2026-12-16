"use client";

import { Clock } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

function pad(value: number) {
  return String(value).padStart(2, "0");
}

function parts(remainingMs: number) {
  const total = Math.max(0, Math.floor(remainingMs / 1000));
  return {
    days: Math.floor(total / 86_400),
    hours: Math.floor((total % 86_400) / 3_600),
    minutes: Math.floor((total % 3_600) / 60),
    seconds: total % 60,
  };
}

/** Shows the deadline and a live countdown that ticks down every second. */
export function DeadlineCountdown({ deadline, className }: { deadline: string; className?: string }) {
  const target = new Date(deadline).getTime();
  // Start empty so the server and browser render the same HTML; the clock starts after mount.
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  if (Number.isNaN(target)) return null;
  const formatted = new Intl.DateTimeFormat("en", { dateStyle: "full", timeStyle: "short" }).format(new Date(target));
  const remaining = now === null ? null : target - now;
  const passed = remaining !== null && remaining <= 0;
  const left = remaining === null ? null : parts(remaining);
  const urgent = remaining !== null && remaining > 0 && remaining < 24 * 3_600_000;

  return (
    <div
      className={cn(
        "rounded-lg border border-[var(--border)] bg-[var(--surface-2,transparent)] p-4",
        passed ? "border-[var(--badge-danger-fg,#ef4444)]" : urgent ? "border-[var(--badge-warning-fg,#f59e0b)]" : "",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="eyebrow flex items-center gap-2">
          <Clock size={14} aria-hidden /> Submission deadline
        </p>
        <p className="text-sm font-semibold text-[var(--heading)]">{formatted}</p>
      </div>
      {passed ? (
        <div className="mt-3 space-y-1">
          <p className="text-sm font-semibold text-[var(--badge-danger-fg,#ef4444)]">
            Deadline expired — please submit your form as soon as possible.
          </p>
          <p className="text-sm text-muted">You can still submit after the deadline. Complete and send your form now.</p>
        </div>
      ) : left ? (
        <div className="mt-3 grid grid-cols-4 gap-2 text-center" role="timer" aria-label="Time left to submit">
          {[
            ["Days", String(left.days)],
            ["Hours", pad(left.hours)],
            ["Minutes", pad(left.minutes)],
            ["Seconds", pad(left.seconds)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-md border border-[var(--border)] px-2 py-2">
              <div className="text-2xl font-bold tabular-nums leading-none text-[var(--heading)]">{value}</div>
              <div className="eyebrow mt-1">{label}</div>
            </div>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-sm text-muted">Calculating time left…</p>
      )}
    </div>
  );
}
