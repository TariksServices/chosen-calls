#!/usr/bin/env bash
# Concurrency test for the `FOR SHARE` locking added to
# calls_storage_preference_check / calls_called_phone_check /
# notifications_recipient_check (20260805130000/140000/150000).
#
# WHY THIS CAN'T BE A PLAIN .sql FILE: the invariant under test is "does a
# concurrent business-settings UPDATE genuinely BLOCK while a validating
# transaction holds FOR SHARE on that row" — by definition, a single psql
# session running statements one after another never has two transactions
# in flight at the same instant, so it can never observe blocking. This
# needs two real, separately-connected psql processes, one deliberately
# paused mid-transaction while the other attempts a conflicting write.
#
# MECHANISM: two persistent psql processes, each fed commands through its
# own FIFO so the connection (and any open transaction) stays alive between
# commands. Session A opens a transaction and inserts a notification
# (firing notifications_recipient_check, which takes FOR SHARE on the
# business row) — then holds it open via `pg_sleep`. Session B is kicked
# off shortly after and immediately tries to UPDATE that same business
# row. If the lock is working, B's UPDATE blocks until A commits/rolls
# back; we detect that by timing how long B's statement actually took —
# genuinely blocked looks like "took approximately as long as A's hold,"
# not "returned instantly."
#
# Not yet executed — same standing limitation as every other test file
# here (no live Postgres/Supabase project available in the environment
# this was written in). Ready to run once DATABASE_URL points at a real
# instance.
#
# Usage: DATABASE_URL="postgres://..." ./supabase/tests/concurrent_settings_race.sh

set -euo pipefail

DATABASE_URL="${DATABASE_URL:?Set DATABASE_URL to a real Postgres/Supabase connection string to run this test}"
BUSINESS_ID="00000000-0000-0000-0000-0000000003a1"
HOLD_SECONDS=3
# How long B's UPDATE must take to count as "was genuinely blocked," not
# "happened to be a little slow." Comfortably below HOLD_SECONDS so a
# false pass (B wasn't really blocked, just slow) is very unlikely, and
# comfortably above 0 so a real block is unambiguous.
MIN_BLOCKED_SECONDS=2

WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

FIFO_A="$WORKDIR/fifo_a"
FIFO_B="$WORKDIR/fifo_b"
mkfifo "$FIFO_A" "$FIFO_B"

# One-shot setup: a real business row to run the race against.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q <<SQL
insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email, notification_channels)
values ('$BUSINESS_ID', 'Concurrency Test', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com', array['sms','email']);
SQL

# Keep each FIFO open for both read and write on its own fd so psql
# doesn't see EOF the moment the first command is consumed.
exec 3<>"$FIFO_A"
exec 4<>"$FIFO_B"

psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <&3 >"$WORKDIR/session_a.log" 2>&1 &
PID_A=$!
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <&4 >"$WORKDIR/session_b.log" 2>&1 &
PID_B=$!

# --- Session A: begin, insert (fires notifications_recipient_check's FOR
# SHARE lock on the business row), then hold the transaction open.
cat >&3 <<SQL
begin;
insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
values ('00000000-0000-0000-0000-0000000003c1', '$BUSINESS_ID', 'test-race-call', now(), '+15555550100', 'buyer');
select pg_sleep($HOLD_SECONDS);
commit;
\q
SQL

# Give A a moment to actually reach and hold its lock before B starts —
# without this, B could win the race to acquire the lock first, which
# would prove nothing (both orderings are individually valid; the test
# specifically wants to observe A-holds-first).
sleep 0.5

# --- Session B: time how long a conflicting UPDATE actually takes.
B_START=$(date +%s)
cat >&4 <<SQL
update businesses set notification_recipient_phone = '+15555559999' where business_id = '$BUSINESS_ID';
\q
SQL

wait "$PID_B"
B_END=$(date +%s)
wait "$PID_A"

B_ELAPSED=$((B_END - B_START))

exec 3>&-
exec 4>&-

# --- Cleanup regardless of outcome.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q <<SQL
delete from calls where business_id = '$BUSINESS_ID';
delete from businesses where business_id = '$BUSINESS_ID';
SQL

echo "Session B's UPDATE took ${B_ELAPSED}s (session A held its lock for ${HOLD_SECONDS}s)."
if [ "$B_ELAPSED" -lt "$MIN_BLOCKED_SECONDS" ]; then
  echo "TEST FAILED: session B's UPDATE returned in ${B_ELAPSED}s — it should have blocked for close to ${HOLD_SECONDS}s while session A held FOR SHARE on the same business row. The lock is not actually serializing the two transactions."
  exit 1
fi

echo "TEST PASSED: session B was genuinely blocked until session A released its lock — FOR SHARE is serializing concurrent writers as intended."
