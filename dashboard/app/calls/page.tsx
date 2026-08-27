import Link from "next/link";
import { createSupabaseServerClient } from "../../lib/supabase/server";
import { getMyBusiness, listCalls, listSeenCallIds, type CallListItem } from "../../lib/queries";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

function formatTime(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { timeStyle: "short", timeZone });
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

// The calendar day a call belongs to, in the business's own timezone —
// grouping by UTC day would split evenings across the wrong dates.
function dayKey(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { timeZone }); // YYYY-MM-DD, sortable
}

function dayLabel(iso: string, timeZone: string): string {
  const key = dayKey(iso, timeZone);
  const todayKey = dayKey(new Date().toISOString(), timeZone);
  const yesterdayKey = dayKey(new Date(Date.now() - 86_400_000).toISOString(), timeZone);
  const formatted = new Date(iso).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone,
  });
  if (key === todayKey) return `Today — ${formatted}`;
  if (key === yesterdayKey) return `Yesterday — ${formatted}`;
  return formatted;
}

export default async function CallsPage({
  searchParams,
}: {
  searchParams: Promise<{ page?: string }>;
}) {
  const params = await searchParams;
  const page = Math.max(parseInt(params.page ?? "1", 10) || 1, 1);
  const supabase = await createSupabaseServerClient();

  const business = await getMyBusiness(supabase);
  const calls = await listCalls(supabase, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });

  if (business.error !== null || calls.error !== null) {
    return (
      <main>
        <h1>Something went wrong</h1>
        <p className="error">Could not load your calls right now. Try again in a minute.</p>
      </main>
    );
  }

  if (business.data.length === 0) {
    return (
      <main>
        <header className="site">
          <h1>Chosen Calls</h1>
          <form className="logout-form" action="/logout" method="post">
            <button type="submit">Log out</button>
          </form>
        </header>
        <p className="notice">
          Your account isn&apos;t linked to a business yet. Contact the service operator to finish
          setup — once linked, your calls appear here.
        </p>
      </main>
    );
  }

  const biz = business.data[0];
  const timeZone = biz.time_zone ?? "America/New_York";

  // Seen state for exactly the rows on this page. A failed read degrades
  // to "everything seen" (no false NEW badges) rather than an error page.
  const seen = await listSeenCallIds(supabase, calls.data.map((c) => c.call_id));
  const seenIds = new Set(seen.error === null ? seen.data : calls.data.map((c) => c.call_id));

  // Group into day buckets, newest day first (list is already newest-first).
  const groups: { label: string; calls: CallListItem[] }[] = [];
  for (const call of calls.data) {
    const label = dayLabel(call.start_time, timeZone);
    const last = groups[groups.length - 1];
    if (last !== undefined && last.label === label) last.calls.push(call);
    else groups.push({ label, calls: [call] });
  }

  return (
    <main>
      <header className="site">
        <div>
          <h1>{biz.name}</h1>
          <p className="muted">
            Line: {biz.phone_number ?? "—"} · Calls, newest first · times in {timeZone.replace("_", " ")}
          </p>
        </div>
        <form className="logout-form" action="/logout" method="post">
          <button type="submit">Log out</button>
        </form>
      </header>

      {calls.data.length === 0 ? (
        <p className="muted">
          {page === 1 ? "No calls recorded yet." : "No more calls on this page."}
        </p>
      ) : (
        <table>
          <thead>
            <tr>
              <th aria-label="new-call indicator"></th>
              <th>Time</th>
              <th>Caller</th>
              <th>Category</th>
            </tr>
          </thead>
          <tbody>
            {groups.map((group) => {
              const newCount = group.calls.filter((c) => !seenIds.has(c.call_id)).length;
              return [
                <tr key={`sep-${group.label}`} className="day-separator">
                  <td colSpan={4}>
                    {group.label}
                    <span className="day-count">
                      {group.calls.length} {group.calls.length === 1 ? "call" : "calls"}
                      {newCount > 0 ? ` · ${newCount} new` : ""}
                    </span>
                  </td>
                </tr>,
                ...group.calls.map((call) => {
                  const unseen = !seenIds.has(call.call_id);
                  const high = (call.leads ?? []).some((lead) => lead.urgency === "high");
                  return (
                    <tr key={call.call_id} className={unseen ? "unseen" : "seen"}>
                      <td className="dot-cell">{unseen ? <span className="new-dot" title="Not viewed yet" /> : null}</td>
                      <td>
                        <Link href={`/calls/${call.call_id}`}>{formatTime(call.start_time, timeZone)}</Link>
                        {high ? <span className="badge-high">HIGH</span> : null}
                      </td>
                      <td>
                        {call.caller_phone ?? "not captured"}
                        {call.duration_seconds !== null ? (
                          <span className="dur"> · {formatDuration(call.duration_seconds)}</span>
                        ) : null}
                      </td>
                      <td>
                        <span className={`pill pill-${call.caller_category}`}>{call.caller_category}</span>
                      </td>
                    </tr>
                  );
                }),
              ];
            })}
          </tbody>
        </table>
      )}

      <p className="muted">
        {page > 1 && <Link href={`/calls?page=${page - 1}`}>← Newer</Link>}{" "}
        {calls.data.length === PAGE_SIZE && <Link href={`/calls?page=${page + 1}`}>Older →</Link>}
      </p>
    </main>
  );
}
