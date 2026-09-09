/**
 * Kill-switch label registry (review pass 14, 2026-09-09).
 *
 * `npm run agent:daily-limit -- 0 <label>` targets an agent by a short
 * operator-typed label. The labels used to live only inside that script;
 * the 100% usage-cap text (src/lib/usageAlerts.ts) told the operator to
 * run the command WITHOUT a label, which defaults to the demo agent —
 * so following the text for Sabrina's runaway line would have darkened
 * the demo and left hers answering. One registry, keyed by agent id,
 * shared by the script (label -> id) and the alert composer (id ->
 * label), so the text can never name an agent the script won't accept.
 *
 * Adding a client = one line here (and its AGENT_PROMPT_FILES entry in
 * liveAgentConsistency.ts). A business whose agent has no label gets an
 * alert that says so explicitly instead of a command that hits the
 * wrong line.
 */

export const AGENT_KILL_SWITCH_LABELS: Readonly<Record<string, string>> = {
  agent_3301kzecrhn3ea4rvtc06p89z10m: "demo",
  agent_8101m1y03f22fnwb4q5z5vjpa7vm: "sabrina",
};

export function killSwitchLabelForAgent(agentId: string | null | undefined): string | null {
  if (agentId === null || agentId === undefined) return null;
  return AGENT_KILL_SWITCH_LABELS[agentId] ?? null;
}

export function agentIdForKillSwitchLabel(label: string): string | null {
  const wanted = label.trim().toLowerCase();
  for (const [agentId, known] of Object.entries(AGENT_KILL_SWITCH_LABELS)) {
    if (known === wanted) return agentId;
  }
  return null;
}
