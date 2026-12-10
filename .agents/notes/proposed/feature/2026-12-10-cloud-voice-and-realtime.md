# Agent Note: Cloud voice via unified providers and full-duplex Realtime

Status: proposed

English | [中文](2026-12-10-cloud-voice-and-realtime.zh.md)

## Problem

Cherry Studio's local voice pipeline (`VoiceSessionService`, `VoiceStream`, `PcmPlayback`, `PcmCapture`) supports on-device speech and dictation, but lacks cloud Batch STT, streaming cloud TTS, and native full-duplex Realtime conversation (#15578, #21662). Meanwhile, `src/main/ai/provider/listModels.ts` filters out audio, TTS, whisper/transcription, and realtime models from providers such as OpenAI and Gemini, and Cherry Mobile needs the same curated voice protocol adapters without duplicating code.

Adding a parallel voice-provider credential screen or duplicating protocol clients between Desktop and Mobile would split provider management and drift across releases.

## Proposal

### Provider-first model pull and credential reuse

Reuse Desktop's existing `Provider` and `Model` configuration instead of introducing a separate voice-provider registry or parallel credential store:

- Add `MODEL_CAPABILITY.REALTIME` in `packages/provider-registry` and `src/shared/data/types/model.ts`.
- Allow `listModels.ts` to retain and classify cloud STT (`AUDIO_TRANSCRIPT`), TTS (`AUDIO_GENERATION`), and Realtime (`REALTIME`) models on existing providers (`openai`, `gemini`, `minimax`, `minimax-global`, `deepseek`, OpenAI-compatible) while keeping `isNonChatModel` / `isGatewayRoutableModel` guards intact so audio/realtime models never pollute chat pickers or the API gateway.
- Add dedicated provider presets (`elevenlabs`, `volcengine-speech`) within the existing Provider framework so users configure keys, hosts, and model lists in one place.
- Long-lived API keys remain in the Main process and are read exclusively through existing `providerService` resolution.

### Shared `@cherrystudio/voice-runtime` package

Introduce `packages/voice-runtime` (`@cherrystudio/voice-runtime`) in the Desktop monorepo and publish it via `.github/workflows/release-packages.yml` and Changesets so Cherry Mobile consumes the exact same versioned npm package:

- Zero runtime dependencies (`react`, `electron`, `node:*`, `Buffer`, `process` forbidden; enforced by `check:boundaries`).
- Four focused entrypoints built with `tsdown`: `./contracts`, `./catalog`, `./discovery`, and `./adapters`.
- Seven curated vendor protocols: `openai`, `gemini`, `volcengine`, `minimax`, `elevenlabs`, `deepseek`, and `openai-compatible` covering Batch STT, streaming/batch TTS, and native full-duplex S2S Realtime (`openai` GA Realtime, `gemini` Live, `volcengine` Doubao Realtime), plus an optional `sendImageFrame` hook and `supportsVideo` capability flag for multimodal #15578 sessions.

### Integration with existing voice infrastructure and Realtime (#15578, #21662)

Extend the existing voice boundaries without adding new global singleton `*Service` classes:

- Plug cloud Batch STT and Streaming/Batch TTS execution into `src/main/ai/voice/execution.ts`, reusing `VoiceSessionService`, `VoiceStream`, `PcmPlayback`, and `AutoReadService`.
- Extend `VoiceSessionService` with a mutually exclusive `realtime` lease (displacing or rejecting conflicting recording/playback, released cleanly on end, window close, or power suspend).
- Execute OpenAI Realtime in the Renderer over `RTCPeerConnection` using short-lived `client_secret` tokens minted in Main (with Main WebSocket PCM fallback), and proxy Gemini Live / Volcengine Realtime WebSockets in Main over existing `PcmCapture`, `VoiceStream`, and `PcmPlayback`.
- Bridge `delegate_to_agent` asynchronously to the active Assistant/Agent in Main, and on session end persist a collapsible transcript-only summary block into the parent Topic without retaining raw audio blobs or video frames unless explicitly opted in.
- Expose voice settings (dictation, speech model/voice preview, realtime call preferences, audio/video devices) and the Realtime conversation surface (live waveform/orb, dual transcripts, mic/camera/screen share with OS permission primers, shortcuts, reconnect recovery) in the Renderer.

## Alternatives considered

- Adding a separate Voice Providers credentials store in Settings -> Voice creates duplicate API key management and diverges from existing Provider model pulling; reuse Desktop Providers directly.
- Duplicating Realtime/TTS/STT adapters in `cherry-studio` and `cherry-studio-app` causes protocol drift; publish `@cherrystudio/voice-runtime` from the Desktop npm release pipeline instead.
- Implementing a custom STT+LLM+TTS cascade loop for Realtime adds latency and fragile barge-in state; standardize full-duplex calls on native S2S endpoints with `delegate_to_agent`.

## Acceptance criteria

- AC1 — `@cherrystudio/voice-runtime` builds with `tsdown`, exposes `./contracts`, `./catalog`, `./discovery`, and `./adapters`, and passes unit tests, zero-runtime-dep boundary checks, and Changesets validation (verification: unit)
- AC2 — Existing Desktop Providers (`openai`, `gemini`, `minimax`, `minimax-global`, `deepseek`, `elevenlabs`, `volcengine-speech`, OpenAI-compatible) fetch and classify `AUDIO_TRANSCRIPT`, `AUDIO_GENERATION`, and `REALTIME` models without leaking them into chat pickers or the API gateway (verification: unit)
- AC3 — Cloud Batch STT and Streaming/Batch TTS execute through `VoiceSessionService`, `execution.ts`, `VoiceStream`, and `PcmPlayback` using Main-owned Provider credentials (verification: unit | Electron)
- AC4 — `VoiceSettings` selects local or enabled Provider cloud models by capability for dictation, speech (with voice discovery and audition preview), and realtime calls without a separate voice-provider credentials panel (verification: renderer)
- AC5 — `VoiceSessionService` enforces `realtime` session lease mutual exclusion and cleans up active connections on stop, window close, and power interruption (verification: unit)
- AC6 — Native S2S Realtime connects via OpenAI WebRTC (Main ephemeral token with Main WebSocket fallback) and Gemini Live / Volcengine Realtime (Main WebSocket proxy), supporting barge-in playback flush, mid-call text, and optional JPEG image frames (verification: unit | Electron)
- AC7 — `delegate_to_agent` runs asynchronously against the active Assistant/Agent during S2S calls and ending a call writes a collapsible transcript-only summary block to the parent Topic without saving raw audio or frames (verification: unit | Electron)
- AC8 — The Desktop Realtime UI provides a chat composer trigger, live waveform/orb, dual live transcripts, mic/camera/screen controls with OS permission primers, device pickers, shortcuts, and reconnect restoration (verification: renderer | Electron)

## Risks

Unblocking audio and realtime models in `listModels.ts` could affect chat model pickers or API gateway model routing if any consumer misses `isNonChatModel` / `endpointImpliedCapability` guards. OpenAI WebRTC ephemeral tokens, OS screen/camera permissions across macOS/Windows/Linux, and real-device AEC require Electron runtime verification in addition to mocked unit tests.

## Evidence

- **AC1** — The voice-runtime package passed 19 unit tests, its dependency boundary check, and Changesets validation against `voice/spec`. The four public entry points imported from the existing `dist` artifacts.
- **AC2–AC3** — Main unit suites covered model pull and gateway exclusion, provider-backed cloud STT/TTS selection, and the voice execution path. Model selector and provider list renderer suites covered the affected display consumers.
- **AC4** — The two `VoiceSettings` renderer suites covered settings for provider voice models, including realtime options.
- **AC5–AC7** — Main voice session and realtime suites covered leases, teardown, transport setup, delegation, and transcript persistence. Renderer controller tests covered WebRTC negotiation and WebSocket fallback, reconnect, playback interruption, text and image forwarding, and live microphone replacement.
- **AC8** — Renderer tests covered composer eligibility and call context, the realtime capability tooltip, dual transcripts, reconnect state, keyboard controls, device and screen selection, permission guidance, and teardown.

Local validation passed 276 tests across six Main suites and 401 tests across 19 renderer suites. Web type checking, Oxlint, formatting, and localization checks passed. The locale catalog contains 41 new entries in each of 18 languages.

Live Electron calls with provider credentials, operating-system permission prompts, and real-device acoustic echo cancellation remain open. Package export checks used the existing build artifacts.
