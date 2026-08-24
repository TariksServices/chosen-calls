import Link from "next/link";
import { createSupabaseServerClient } from "../../lib/supabase/server";
import { getMyBusiness, listCalls } from "../../lib/queries";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

function formatWhen(iso: string, timeZone: string): string {
  return new Date(iso).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone,
  });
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
              <th>Date</th>
              <th>Caller</th>
              <th>Category</th>
              <th>Outcome</th>
            </tr>
          </thead>
          <tbody>
            {calls.data.map((call) => (
              <tr key={call.call_id}>
                <td>
                  <Link href={`/calls/${call.call_id}`}>{formatWhen(call.start_time, timeZone)}</Link>
                </td>
                <td>{call.caller_phone ?? "not captured"}</td>
                <td>
                  <span className="pill">{call.caller_category}</span>
                </td>
                <td>{call.call_outcome}</td>
              </tr>
            ))}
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
