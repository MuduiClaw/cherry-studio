import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as IpcModule from '@renderer/ipc'
import { createUniqueModelId, MODEL_CAPABILITY } from '@shared/data/types/model'

import { ComposerRealtimeButton } from '../ComposerRealtimeButton'

vi.unmock('@cherrystudio/ui')

const fixtures = vi.hoisted(() => ({
  models: [] as Array<{ id: string; providerId: string; name: string; isEnabled: boolean; capabilities: string[] }>,
  providers: [] as Array<{ id: string; name: string; isEnabled: boolean }>,
  request: vi.fn(async (route: string) => {
    if (route === 'ai.voice.media.permissions') return { microphone: 'granted', camera: 'granted', screen: 'granted' }
    if (route === 'ai.voice.realtime.start') return new Promise(() => {})
    return undefined
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({ useModels: () => ({ models: fixtures.models }) }))
vi.mock('@renderer/hooks/useProvider', () => ({ useProviders: () => ({ providers: fixtures.providers }) }))
vi.mock(
  '@renderer/data/hooks/usePreference',
  async () => (await import('@test-mocks/renderer/usePreference')).MockUsePreference
)
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof IpcModule>()),
  ipcApi: { request: fixtures.request, on: vi.fn(() => vi.fn()) }
}))

const topicId = 'e01c8500-97ad-4cd9-84aa-fae58bcd535c'
const assistantId = '4ef14a01-9d34-4e4a-8124-987a5a728bcc'
const realtimeModel = {
  id: createUniqueModelId('openai', 'gpt-realtime'),
  providerId: 'openai',
  name: 'GPT Realtime',
  isEnabled: true,
  capabilities: [MODEL_CAPABILITY.REALTIME]
}
const fallback = {
  ...realtimeModel,
  id: createUniqueModelId('gemini', 'gemini-live'),
  providerId: 'gemini',
  name: 'Gemini Live'
}

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

beforeEach(() => {
  fixtures.request.mockClear()
  fixtures.providers = [
    { id: 'openai', name: 'OpenAI', isEnabled: true },
    { id: 'gemini', name: 'Google', isEnabled: true }
  ]
  fixtures.models = [fallback, realtimeModel]
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setMultiplePreferenceValues({
    'feature.voice.realtime.model_id': realtimeModel.id,
    'feature.voice.realtime.voice_id': 'alloy',
    'feature.voice.realtime.output_device_id': 'headphones',
    'feature.voice.input.device_id': 'desktop-mic',
    'feature.voice.realtime.delegation_enabled': false
  })
})

describe('ComposerRealtimeButton', () => {
  it('stays hidden when the saved model or its provider is disabled and remaining models lack realtime capability', () => {
    fixtures.providers[0].isEnabled = false
    fixtures.models = [
      realtimeModel,
      { ...fallback, isEnabled: false },
      {
        ...fallback,
        id: createUniqueModelId('gemini', 'gemini-chat'),
        capabilities: [MODEL_CAPABILITY.AUDIO_RECOGNITION]
      }
    ]
    render(<ComposerRealtimeButton topicId={topicId} assistantId={assistantId} />)
    expect(screen.queryByRole('button', { name: 'Start realtime conversation' })).not.toBeInTheDocument()
  })

  it('opens the selected model for the active topic and assistant with the saved voice and delegation choice', async () => {
    const user = userEvent.setup()
    render(<ComposerRealtimeButton topicId={topicId} assistantId={assistantId} />)
    await user.click(screen.getByRole('button', { name: 'Start realtime conversation' }))
    expect(await screen.findByRole('dialog', { name: 'Realtime conversation' })).toHaveTextContent('GPT Realtime')
    await waitFor(() =>
      expect(fixtures.request).toHaveBeenCalledWith(
        'ai.voice.realtime.start',
        expect.objectContaining({
          topicId,
          assistantId,
          modelId: realtimeModel.id,
          voice: 'alloy',
          delegationEnabled: false
        })
      )
    )
  })

  it('falls back to an enabled realtime model when the saved provider is disabled', async () => {
    fixtures.providers[0].isEnabled = false
    const user = userEvent.setup()
    render(<ComposerRealtimeButton topicId={topicId} assistantId={assistantId} />)
    await user.click(screen.getByRole('button', { name: 'Start realtime conversation' }))
    expect(await screen.findByRole('dialog', { name: 'Realtime conversation' })).toHaveTextContent('Gemini Live')
    await waitFor(() =>
      expect(fixtures.request).toHaveBeenCalledWith(
        'ai.voice.realtime.start',
        expect.objectContaining({
          modelId: fallback.id,
          voice: undefined
        })
      )
    )
  })
})
