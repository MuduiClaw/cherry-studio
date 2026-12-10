import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { useState } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Dialog } from '@cherrystudio/ui'
import type * as VoiceModule from '@renderer/services/voice'
import type { RealtimeVoiceSnapshot } from '@renderer/services/voice'
import type { MediaAccessStatus } from '@shared/ai/voice'
import { createUniqueModelId } from '@shared/data/types/model'

import { RealtimeVoiceModal } from '../RealtimeVoiceModal'

vi.unmock('@cherrystudio/ui')

const media = vi.hoisted(() => ({
  permissions: vi.fn<() => Promise<Record<'microphone' | 'camera' | 'screen', MediaAccessStatus>>>(),
  openSettings: vi.fn(async () => undefined),
  sources: vi.fn(async () => [{ id: 'window:7', name: 'Project notes', kind: 'window', thumbnailDataUrl: '' }])
}))

const runtime = vi.hoisted(() => ({
  snapshot: {} as RealtimeVoiceSnapshot,
  listeners: new Set<() => void>(),
  start: vi.fn(async () => undefined),
  end: vi.fn(async () => ({})),
  mute: vi.fn(),
  interrupt: vi.fn(async () => undefined),
  sendText: vi.fn(async () => undefined),
  camera: vi.fn(async () => undefined),
  screen: vi.fn(async () => undefined),
  setMicrophone: vi.fn(async () => undefined),
  setOutput: vi.fn(async () => undefined)
}))

vi.mock('@renderer/services/voice', async (importOriginal) => ({
  ...(await importOriginal<typeof VoiceModule>()),
  RealtimeVoiceController: class {
    getSnapshot = () => runtime.snapshot
    subscribe = (listener: () => void) => {
      runtime.listeners.add(listener)
      return () => runtime.listeners.delete(listener)
    }
    start = runtime.start
    end = runtime.end
    setMuted = runtime.mute
    interrupt = runtime.interrupt
    sendText = runtime.sendText
    setCameraEnabled = runtime.camera
    setScreenShareSource = runtime.screen
    setMicrophoneDevice = runtime.setMicrophone
    setOutputDevice = runtime.setOutput
  },
  voiceService: {
    getMediaPermissions: media.permissions,
    openMediaSettings: media.openSettings,
    listScreenCaptureSources: media.sources
  }
}))

const options = {
  modelId: createUniqueModelId('gemini', 'gemini-live'),
  voice: 'Kore',
  microphoneDeviceId: 'desktop-mic',
  outputDeviceId: 'headphones',
  delegationEnabled: true
}
const transcript = () => within(screen.getByRole('region', { name: 'Live transcript' }))

function publish(patch: Partial<RealtimeVoiceSnapshot>) {
  runtime.snapshot = { ...runtime.snapshot, ...patch }
  runtime.listeners.forEach((callback) => callback())
}

function Conversation() {
  const [open, setOpen] = useState(true)
  const close = () => setOpen(false)
  return (
    <Dialog open={open} onOpenChange={close}>
      {open && <RealtimeVoiceModal modelName="Gemini Live" providerName="Google" options={options} onClose={close} />}
    </Dialog>
  )
}

async function openConversation() {
  const user = userEvent.setup()
  const view = render(<Conversation />)
  await screen.findByText('Listening')
  return { user, ...view }
}

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

beforeEach(() => {
  vi.clearAllMocks()
  media.permissions.mockResolvedValue({ microphone: 'granted', camera: 'granted', screen: 'granted' })
  runtime.snapshot = {
    phase: 'idle',
    supportsVideo: false,
    muted: false,
    cameraStream: null,
    screenStream: null,
    outputDeviceId: null,
    turns: [],
    userTranscript: '',
    assistantTranscript: '',
    pendingDelegations: []
  }
  runtime.start.mockImplementation(async () => {
    publish({ phase: 'listening', supportsVideo: true })
  })
  runtime.mute.mockImplementation((muted: boolean) => publish({ muted }))
})

describe('RealtimeVoiceModal', () => {
  it('starts the selected call, preserves both sides through reconnect, and ends from the footer', async () => {
    const { user } = await openConversation()
    expect(runtime.start).toHaveBeenCalledWith(options)
    expect(screen.getByRole('dialog', { name: 'Realtime conversation' })).toHaveTextContent('Gemini Live · Google')
    act(() => {
      publish({
        phase: 'speaking',
        turns: [{ id: 'first', role: 'assistant', text: 'Earlier reply', interrupted: true, timestamp: 1 }],
        userTranscript: 'My question',
        assistantTranscript: 'Partial answer',
        pendingDelegations: ['task']
      })
    })
    expect(transcript().getByText('My question')).toBeVisible()
    expect(transcript().getByText('Partial answer')).toBeVisible()
    expect(transcript().getByText(/Assistant · Interrupted/)).toBeVisible()
    expect(screen.getByText('The agent is working on a task')).toBeVisible()

    act(() => publish({ phase: 'reconnecting' }))
    expect(screen.getByText(/Your transcript will stay here/)).toBeVisible()
    expect(transcript().getByText('Earlier reply')).toBeVisible()
    act(() => publish({ phase: 'listening', pendingDelegations: [] }))
    expect(screen.queryByText(/Your transcript will stay here/)).not.toBeInTheDocument()
    expect(transcript().getByText('Earlier reply')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'End conversation' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(runtime.end).toHaveBeenCalledTimes(1)
  })

  it('mutes and interrupts by shortcut while preserving typed spaces and letters in the call input', async () => {
    const { user } = await openConversation()
    await user.keyboard('M')
    expect(screen.getByRole('button', { name: 'Unmute microphone' })).toHaveAttribute('aria-pressed', 'true')
    await user.click(screen.getByRole('button', { name: 'Unmute microphone' }))
    expect(runtime.mute).toHaveBeenLastCalledWith(false)

    act(() => publish({ phase: 'thinking' }))
    await user.click(transcript().getByText(/Spoken and typed messages/))
    await user.keyboard(' ')
    expect(runtime.interrupt).toHaveBeenCalledTimes(1)
    await user.click(screen.getAllByRole('button', { name: 'Interrupt response' })[0])
    expect(runtime.interrupt).toHaveBeenCalledTimes(2)

    await user.click(screen.getByRole('button', { name: 'Type a message' }))
    await user.type(screen.getByRole('textbox', { name: 'Type a message' }), 'My Camera Screen')
    expect(runtime.mute).toHaveBeenCalledTimes(2)
    expect(runtime.interrupt).toHaveBeenCalledTimes(2)
    expect(runtime.camera).not.toHaveBeenCalled()
    expect(media.sources).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(runtime.sendText).toHaveBeenCalledWith('My Camera Screen')
  })

  it('toggles camera and window sharing with C and S, shows active previews, and cleans up on unmount', async () => {
    const { user, unmount } = await openConversation()
    runtime.camera.mockImplementation(async (enabled?: boolean) => {
      publish({ cameraStream: enabled ? ({} as MediaStream) : null })
    })
    runtime.screen.mockImplementation(async (source?: string) => {
      publish({ screenStream: source ? ({} as MediaStream) : null })
    })

    await user.keyboard('C')
    expect(await screen.findByLabelText('Camera preview')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Turn off camera' }))
    expect(screen.queryByLabelText('Camera preview')).not.toBeInTheDocument()
    expect(runtime.camera).toHaveBeenLastCalledWith(false)

    await user.keyboard('S')
    expect(media.sources).toHaveBeenCalledTimes(1)
    await user.click(await screen.findByRole('button', { name: 'Project notes' }))
    expect(runtime.screen).toHaveBeenLastCalledWith('window:7')
    expect(screen.getByLabelText('Screen sharing preview')).toBeVisible()
    await user.keyboard('S')
    expect(runtime.screen).toHaveBeenLastCalledWith(null)
    unmount()
    expect(runtime.end).toHaveBeenCalledTimes(1)
  })

  it('lists both audio device types and applies selections to the current call', async () => {
    const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
    const pointerCapture = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hasPointerCapture')
    const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined })
    const devices = Object.assign(new EventTarget(), {
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'headset-mic', label: 'Headset microphone' },
        { kind: 'audiooutput', deviceId: 'speakers', label: 'Desk speakers' }
      ]
    })
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices })
    try {
      const { user } = await openConversation()
      await user.click(screen.getByRole('button', { name: 'Audio devices' }))
      const input = await screen.findByRole('combobox', { name: 'Microphone' })
      await user.click(input)
      await user.click(await screen.findByRole('option', { name: 'Headset microphone' }))
      expect(runtime.setMicrophone).toHaveBeenCalledWith('headset-mic')

      await user.click(screen.getByRole('combobox', { name: 'Audio output' }))
      await user.click(await screen.findByRole('option', { name: 'Desk speakers' }))
      expect(runtime.setOutput).toHaveBeenCalledWith('speakers')
    } finally {
      if (previous) Object.defineProperty(navigator, 'mediaDevices', previous)
      else Reflect.deleteProperty(navigator, 'mediaDevices')
      if (pointerCapture) Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', pointerCapture)
      else Reflect.deleteProperty(HTMLElement.prototype, 'hasPointerCapture')
      if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
      else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
    }
  })

  it('shows a primer before trying the microphone and opens system settings when permission is denied', async () => {
    media.permissions.mockResolvedValue({ microphone: 'not-determined', camera: 'granted', screen: 'granted' })
    runtime.start.mockRejectedValueOnce({ reason: 'microphone_permission' })
    const user = userEvent.setup()
    render(<Conversation />)

    expect(await screen.findByText(/Allow microphone access in the system prompt/)).toBeVisible()
    expect(runtime.start).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText(/Microphone access is blocked/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Open System Settings' }))
    expect(media.openSettings).toHaveBeenCalledWith('microphone')
    media.permissions.mockResolvedValue({ microphone: 'granted', camera: 'granted', screen: 'granted' })
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Listening')).toBeVisible()
  })

  it('checks capture permissions before requesting camera or listing screen sources', async () => {
    const { user } = await openConversation()
    media.permissions.mockResolvedValue({ microphone: 'granted', camera: 'not-determined', screen: 'denied' })
    await user.click(screen.getByRole('button', { name: 'Turn on camera' }))
    expect(await screen.findByText(/Allow camera access in the system prompt/)).toBeVisible()
    expect(runtime.camera).not.toHaveBeenCalled()
    runtime.camera.mockRejectedValueOnce(new DOMException('denied', 'NotAllowedError'))
    await user.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByText(/Camera access is blocked/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Open System Settings' }))
    expect(media.openSettings).toHaveBeenLastCalledWith('camera')

    await user.click(screen.getByRole('button', { name: 'Share screen' }))
    expect(await screen.findByText(/Screen recording is blocked/)).toBeVisible()
    expect(media.sources).not.toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Open System Settings' }))
    await waitFor(() => expect(media.openSettings).toHaveBeenLastCalledWith('screen'))
  })
})
