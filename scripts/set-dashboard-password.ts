/**
 * Operator tool: set a dashboard user's password directly, typed into
 * the local terminal — nothing passes through email or chat. Exists
 * because Supabase's free tier locks email-template editing behind
 * custom SMTP, and the default reset-email links are consumed by
 * mail-provider link scanners before the user can click them.
 *
 * Usage: npm run set:dashboard-password -- user@example.com
 * (prompts for the password with hidden input; requires
 * SUPABASE_SERVICE_ROLE_KEY, i.e. operator machine only)
 */

import "dotenv/config";
import * as readline from "node:readline";
import { Writable } from "node:stream";
import { supabase as admin } from "../src/lib/supabase";

function promptHidden(question: string): Promise<string> {
  // Mute the echo so the password is never displayed or scrollback-visible.
  let muted = false;
  const mutedStdout = new Writable({
    write(chunk, _encoding, callback) {
      if (!muted) process.stdout.write(chunk);
      callback();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output: mutedStdout, terminal: true });
  return new Promise((resolve) => {
    mutedStdout.write(question);
    muted = true;
    rl.question("", (answer) => {
      muted = false;
      process.stdout.write("\n");
      rl.close();
      resolve(answer);
    });
  });
}

async function main(): Promise<void> {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email || !email.includes("@")) {
    console.error("Usage: npm run set:dashboard-password -- user@example.com");
    process.exit(1);
  }

  // listUsers has no email filter in this SDK version — page through and
  // match locally (fine at operator scale).
  let userId: string | null = null;
  for (let page = 1; page <= 10 && userId === null; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 100 });
    if (error) throw new Error(error.message);
    userId = data.users.find((u) => (u.email ?? "").toLowerCase() === email)?.id ?? null;
    if (data.users.length < 100) break;
  }
  if (userId === null) {
    console.error(`No auth user found with email ${email}.`);
    process.exit(1);
  }

  const password = await promptHidden(`New password for ${email} (typing is hidden): `);
  if (password.length < 8) {
    console.error("Password must be at least 8 characters. Nothing was changed.");
    process.exit(1);
  }
  const confirm = await promptHidden("Type it again to confirm: ");
  if (confirm !== password) {
    console.error("Passwords did not match. Nothing was changed.");
    process.exit(1);
  }

  const { error } = await admin.auth.admin.updateUserById(userId, { password });
  if (error) throw new Error(error.message);
  console.log(`Password updated for ${email}. Sign in at the dashboard /login page.`);
}

main().catch((err) => {
  console.error("Failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
