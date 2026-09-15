# Draft reply to ElevenLabs support (2026-09-14)

Thanks — three of your points are actioned on our side:

1. **Negative instructions.** The hang-up section of both agents' prompts
   is rewritten as positive instructions only, and the goodbye is now
   passed as `end_call`'s `message` parameter instead of spoken as
   free-form text. The `end_call` tool description is likewise positive
   and names the business.
2. **Registration.** `end_call` is registered under
   `conversation_config.agent.prompt.built_in_tools.end_call` on both
   agents. Note for your engineers: the GET response ALSO shows a
   `{"type":"system","name":"end_call"}` entry in the deprecated
   `prompt.tools` array, and a PATCH that omits it from `tools` deletes
   the tool from `built_in_tools` (we hit this and restored it). If that
   mirror is expected, fine; if it indicates a legacy path still active
   on these agents, please clear it on your side.
3. **speculative_turn.** Enabled on the demo agent
   (`agent_3301kzecrhn3ea4rvtc06p89z10m`) for testing; the client agent
   stays at `false` until we have compared calls.

On the diagnostics you asked for — what we can and cannot provide:

- **Exact LLM / temperature / prompt text / turn config:** attached in
  `elevenlabs-2026-09-14-config-bundle.md`, generated from the live
  configuration via the API (LLM `claude-haiku-4-5`, temperature `0`,
  the exact system prompt, the full `turn` object, TTS/ASR settings).
- **Conversation IDs:** the bundle lists recent conversation IDs per
  agent with timestamps; the affected calls are among them and we can
  point at specific IDs on request.
- **OTLP traces:** we do not run an OpenTelemetry pipeline on our side —
  our backend only receives your post-call webhook. If the platform can
  export traces for a conversation ID, we would gladly take them from
  you; we have none to send.
- **"Was the audio genuinely silent?":** we cannot confirm from audio,
  because neither side retains it — `platform_settings.privacy.record_voice`
  is `false` on both agents by the clients' policy, and we store no
  recordings. What we can attest: the transcripts show the user turns as
  `"..."` at the stall points, and the callers on our test calls were on
  a live line and speaking. If you can inspect the ASR/VAD stream for
  the listed conversation IDs on your side, that would settle it.
