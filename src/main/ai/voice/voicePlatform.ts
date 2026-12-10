import { desktopCapturer, shell, systemPreferences } from 'electron'

import { getScreenCapturePermissionStatus, openScreenCaptureSettings } from '@main/utils/screenCapturePermission'
import {
  VoiceModelSupport,
  APPLE_ASR_MODEL_ID,
  APPLE_TTS_MODEL_ID,
  FUNASR_MODEL_ID,
  FUNASR_SUPPORTED_PLATFORM_KEYS,
  KOKORO_TTS_MODEL_ID,
  SHERPA_VOICE_SUPPORTED_PLATFORM_KEYS,
  WINDOWS_TTS_MODEL_ID,
  WINDOWS_ASR_MODEL_ID,
  type LocalSpeechModelId,
  type LocalTranscriptionModelId
} from '@shared/ai/localVoice'
import type { MediaAccessKind, MediaAccessStatus, ScreenCaptureSource } from '@shared/ai/voice'

import { VoiceRuntimeError } from './VoiceRuntimeError'

export interface VoiceEnvironment {
  platform: string
  arch?: string
  majorVersion?: number
  minorVersion?: number
}

export function getVoiceEnvironment(): VoiceEnvironment {
  return {
    platform: process.platform,
    arch: process.arch,
    majorVersion: process.platform === 'darwin' ? Number.parseInt(process.getSystemVersion?.() ?? '', 10) : undefined,
    minorVersion: process.platform === 'darwin' ? Number(process.getSystemVersion?.().split('.')[1] ?? 0) : undefined
  }
}

function getDeviceStatus(kind: 'microphone' | 'camera'): MediaAccessStatus {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return 'unknown'
  try {
    return systemPreferences.getMediaAccessStatus(kind)
  } catch {
    return 'unknown'
  }
}

export function getMicrophoneStatus(): MediaAccessStatus {
  return getDeviceStatus('microphone')
}

export function getCameraStatus(): MediaAccessStatus {
  return getDeviceStatus('camera')
}

export function getScreenStatus(): MediaAccessStatus {
  const status = getScreenCapturePermissionStatus()
  return status === 'authorized' ? 'granted' : status
}

export async function openMediaSettings(kind: MediaAccessKind): Promise<void> {
  if (kind === 'screen' && process.platform === 'darwin') {
    openScreenCaptureSettings()
    return
  }
  const urls = {
    darwin: {
      microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
      camera: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
      screen: undefined
    },
    win32: {
      microphone: 'ms-settings:privacy-microphone',
      camera: 'ms-settings:privacy-webcam',
      screen: 'ms-settings:privacy'
    }
  }
  const platform = process.platform
  const url = platform === 'darwin' || platform === 'win32' ? urls[platform][kind] : undefined
  if (!url) throw new VoiceRuntimeError('unsupported')
  await shell.openExternal(url)
}

export function openMicrophoneSettings(): Promise<void> {
  return openMediaSettings('microphone')
}

export async function listScreenCaptureSources(): Promise<ScreenCaptureSource[]> {
  const status = getScreenStatus()
  if (status === 'denied' || status === 'restricted') return []
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 240, height: 135 }
  })
  return sources.map(({ id, name, thumbnail }) => ({
    id,
    name,
    kind: id.startsWith('screen:') ? 'screen' : 'window',
    thumbnailDataUrl: thumbnail.toDataURL()
  }))
}

/** A recommendation only: unavailable resources never change an explicit selection. */
export function resolveDefaultAsrModel(
  platform: { platform: string; arch?: string; majorVersion?: number },
  explicitModelId?: LocalTranscriptionModelId
): LocalTranscriptionModelId | undefined {
  if (explicitModelId !== undefined) return explicitModelId
  if (platform.platform === 'darwin') {
    if (platform.majorVersion !== undefined && Number.isInteger(platform.majorVersion) && platform.majorVersion >= 13)
      return APPLE_ASR_MODEL_ID
  }
  if (platform.platform === 'win32' && platform.arch === 'x64') return WINDOWS_ASR_MODEL_ID
  const platformKey = `${platform.platform}-${platform.arch}`
  return FUNASR_SUPPORTED_PLATFORM_KEYS.some((supported) => supported === platformKey) ? FUNASR_MODEL_ID : undefined
}

export function resolveDefaultSpeechModel(platform: {
  platform: string
  arch?: string
  majorVersion?: number
  minorVersion?: number
}): LocalSpeechModelId | undefined {
  if (platform.platform === 'win32' && platform.arch === 'x64') return WINDOWS_TTS_MODEL_ID
  if (
    platform.platform === 'darwin' &&
    platform.majorVersion !== undefined &&
    Number.isInteger(platform.majorVersion) &&
    platform.majorVersion >= 13
  )
    return APPLE_TTS_MODEL_ID
  if (SHERPA_VOICE_SUPPORTED_PLATFORM_KEYS.some((key) => key === `${platform.platform}-${platform.arch}`))
    return KOKORO_TTS_MODEL_ID
  return undefined
}

export async function openSystemVoiceSettings(): Promise<void> {
  const urls: Partial<Record<NodeJS.Platform, string>> = {
    darwin: 'x-apple.systempreferences:com.apple.preference.universalaccess',
    win32: 'ms-settings:speech'
  }
  const url = urls[process.platform]
  if (!url) throw new VoiceRuntimeError('unsupported')
  await shell.openExternal(url)
}

export function mlxVoiceSupport(environment: VoiceEnvironment) {
  if (environment.platform !== 'darwin') return VoiceModelSupport.UnsupportedPlatform
  if (environment.arch !== 'arm64') return VoiceModelSupport.UnsupportedArchitecture
  const major = environment.majorVersion ?? 0
  const minor = environment.minorVersion ?? 0
  if (!Number.isInteger(major) || major < 26 || (major === 26 && (!Number.isInteger(minor) || minor < 2)))
    return VoiceModelSupport.UnsupportedVersion
  return VoiceModelSupport.Supported
}
