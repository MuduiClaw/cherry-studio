import type { VoiceVendorId } from '@cherrystudio/voice-runtime/contracts'
import { type Model, type UniqueModelId, UniqueModelIdSchema } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'
import { isRealtimeModel, isSpeechToTextModel, isTextToSpeechModel } from '@shared/utils/model'
import { isGeminiProvider, matchesPreset } from '@shared/utils/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

export function isCloudVoiceModelId(modelId: string): modelId is UniqueModelId {
  return !modelId.startsWith('local-voice::') && UniqueModelIdSchema.safeParse(modelId).success
}

export function resolveCloudVoiceVendor(provider: Provider): VoiceVendorId {
  if (matchesPreset(provider, SystemProviderIds.openai)) return 'openai'
  if (isGeminiProvider(provider)) return 'gemini'
  if (matchesPreset(provider, SystemProviderIds['volcengine-speech'])) return 'volcengine'
  if (matchesPreset(provider, SystemProviderIds.elevenlabs)) return 'elevenlabs'
  if (
    matchesPreset(provider, SystemProviderIds.minimax) ||
    matchesPreset(provider, SystemProviderIds['minimax-global'])
  )
    return 'minimax'
  if (matchesPreset(provider, SystemProviderIds.deepseek)) return 'deepseek'
  return 'openai-compatible'
}

export function supportsCloudSpeech(model: Model, vendorId: VoiceVendorId): boolean {
  return isTextToSpeechModel(model) && !isRealtimeModel(model) && vendorId !== 'gemini' && vendorId !== 'deepseek'
}

export function supportsCloudTranscription(model: Model, vendorId: VoiceVendorId): boolean {
  return (
    (vendorId === 'openai' || vendorId === 'openai-compatible' || vendorId === 'deepseek') &&
    isSpeechToTextModel(model) &&
    !isRealtimeModel(model)
  )
}

export const SpeechInputKind = { Text: 'text', TextStream: 'text-stream' } as const
export type SpeechInputKind = (typeof SpeechInputKind)[keyof typeof SpeechInputKind]

export const SpeechOutputKind = { Audio: 'audio', PcmStream: 'pcm-stream' } as const
export type SpeechOutputKind = (typeof SpeechOutputKind)[keyof typeof SpeechOutputKind]

export interface SpeechPcmFormat {
  readonly sampleRate: number
  readonly channels: number
}

export interface SpeechPcmChunk {
  readonly startFrame: number
  readonly samples: Float32Array
}

export interface SpeechStreamIdentity {
  readonly sessionId: string
  readonly requestId: string
  readonly attemptId: number
}

export type SpeechStreamEvent = SpeechStreamIdentity &
  ({ readonly type: 'pcm'; readonly chunk: SpeechPcmChunk } | { readonly type: 'end'; readonly frames: number })

export const TranscriptionInputKind = { Audio: 'audio', PcmStream: 'pcm-stream' } as const
export type TranscriptionInputKind = (typeof TranscriptionInputKind)[keyof typeof TranscriptionInputKind]

export const TranscriptionOutputKind = { Final: 'final', Revisions: 'revisions' } as const
export type TranscriptionOutputKind = (typeof TranscriptionOutputKind)[keyof typeof TranscriptionOutputKind]

export interface VoiceCapabilities {
  readonly speech?: readonly { readonly input: SpeechInputKind; readonly output: SpeechOutputKind }[]
  readonly transcription?: readonly {
    readonly input: TranscriptionInputKind
    readonly output: TranscriptionOutputKind
  }[]
}

export interface TranscriptRevision {
  readonly revision: number
  readonly text: string
  readonly provisionalStart: number
  readonly final: boolean
}

export type TranscriptionStreamEvent = { readonly sessionId: string; readonly requestId: string } & (
  | { readonly type: 'ready' }
  | { readonly type: 'revision'; readonly update: TranscriptRevision }
)

export const SPEECH_TEXT_STREAM_LIMIT = 5_000
export type SpeechTextEvent = { readonly type: 'text'; readonly text: string } | { readonly type: 'flush' }

export type VoiceRealtimePhase =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'interrupted'
  | 'reconnecting'
  | 'closed'
  | 'error'

export interface VoiceRealtimeTurn {
  id: string
  role: 'user' | 'assistant'
  text: string
  interrupted?: boolean
  timestamp: number
}

export type VoiceRealtimeEvent =
  | { type: 'phase'; phase: VoiceRealtimePhase }
  | { type: 'user_transcript'; text: string; final: boolean }
  | { type: 'assistant_transcript'; fullText: string; final: boolean }
  | { type: 'barge_in'; generation: number }
  | { type: 'turn_complete' }
  | { type: 'delegation_started' | 'delegation_completed'; callId: string }
  | { type: 'audio'; generation: number; sampleRate: number; samples: Float32Array }
  | { type: 'error'; reason: VoiceErrorReason; recoverable?: boolean }
  | { type: 'closed' }

export type MediaAccessKind = 'microphone' | 'camera' | 'screen'
export type MediaAccessStatus = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'

export interface ScreenCaptureSource {
  id: string
  name: string
  kind: 'screen' | 'window'
  thumbnailDataUrl: string
}

export const REALTIME_FRAME_MAX_BYTES = 512 * 1024
