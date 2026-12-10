import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SpeechPcmChunk, VoiceRealtimeEvent } from '@shared/ai/voice'
import { createUniqueModelId } from '@shared/data/types/model'

import { RealtimeVoiceController } from '../RealtimeVoiceController'

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  replaceInput: vi.fn(),
  on: vi.fn(),
  write: undefined as ((chunk: SpeechPcmChunk) => Promise<void>) | undefined
}))

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: mocks.request, on: mocks.on } }))
vi.mock('../PcmCapture', () => ({
  PcmCapture: class {
    analyser = {}
    constructor(write: (chunk: SpeechPcmChunk) => Promise<void>) {
      mocks.write = write
    }
    async startWithStream() {}
    replaceInput = mocks.replaceInput
    async cancel() {}
  }
}))

class Track extends EventTarget {
  enabled = true
  readyState = 'live'
  stop = vi.fn()
}

class Stream {
  readonly track = new Track()
  constructor(readonly kind: 'audio' | 'video') {}
  getTracks = () => [this.track]
  getAudioTracks = () => (this.kind === 'audio' ? [this.track] : [])
  getVideoTracks = () => (this.kind === 'video' ? [this.track] : [])
}

class AudioGraph {
  static sources: Array<{ stop: ReturnType<typeof vi.fn> }> = []
  destination = {}
  currentTime = 1
  resume = vi.fn(async () => undefined)
  close = vi.fn(async () => undefined)
  setSinkId = vi.fn<(id: string) => Promise<void>>().mockResolvedValue(undefined)
  createAnalyser = () => ({ connect: vi.fn(), disconnect: vi.fn() })
  createMediaStreamSource = this.createAnalyser
  createBuffer = (_channels: number, length: number, rate: number) => ({
    duration: length / rate,
    getChannelData: () => new Float32Array(length)
  })
  createBufferSource() {
    const source = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }
    AudioGraph.sources.push(source)
    return source
  }
}

class Channel extends EventTarget {
  readyState = 'connecting'
  messages: unknown[] = []
  send = (value: string) => this.messages.push(JSON.parse(value))
  close = vi.fn()
  receive(value: unknown) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }))
  }
}

class Peer extends EventTarget {
  static latest: Peer
  connectionState = 'new'
  channel = new Channel()
  replaceTrack = vi.fn(async () => undefined)
  addTrack = vi.fn(() => ({ replaceTrack: this.replaceTrack }))
  createDataChannel = vi.fn(() => this.channel)
  close = vi.fn()
  createOffer = async () => ({ type: 'offer', sdp: 'local-offer' })
  setLocalDescription = vi.fn(async () => undefined)
  setRemoteDescription = vi.fn(async () => {
    this.connectionState = 'connected'
    this.dispatchEvent(new Event('connectionstatechange'))
    this.channel.readyState = 'open'
    this.channel.dispatchEvent(new Event('open'))
  })
  constructor() {
    super()
    Peer.latest = this
  }
}

const modelId = createUniqueModelId('openai', 'gpt-realtime')
const turnId = '5f0507e3-c033-4b54-812c-68ae5b654d4e'
const getUserMedia = vi.fn()
const mic = new Stream('audio')
let sessionId: string
let handleEvent: (payload: { sessionId: string; event: VoiceRealtimeEvent }) => void
let controller: RealtimeVoiceController

function emit(event: VoiceRealtimeEvent) {
  handleEvent({ sessionId, event })
}

beforeEach(() => {
  vi.stubGlobal('AudioContext', AudioGraph)
  vi.stubGlobal('RTCPeerConnection', Peer)
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
  getUserMedia.mockReset().mockResolvedValue(mic)
  mocks.request.mockReset().mockImplementation(async (name, input) => {
    if (name === 'ai.voice.realtime.start') {
      sessionId = input.sessionId
      return { sessionId, transport: 'ws', supportsVideo: true }
    }
    if (name === 'ai.voice.realtime.end') return { persistedMessageId: turnId }
    return undefined
  })
  mocks.on.mockReset().mockImplementation((_name, listener) => {
    handleEvent = listener
    return vi.fn()
  })
  mic.track.stop.mockClear()
  mocks.replaceInput.mockClear()
  AudioGraph.sources = []
  controller = new RealtimeVoiceController()
})

afterEach(async () => {
  await controller.end()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('RealtimeVoiceController', () => {
  it('uses PCM IPC for the mic, flushes interrupted output and ends with transcript text', async () => {
    await controller.start({ modelId })
    const state = controller.getSnapshot()
    expect(state).toMatchObject({ phase: 'listening', transport: 'ws' })
    await mocks.write?.({ startFrame: 0, samples: new Float32Array([-1, 0.5]) })
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.audio', {
      sessionId,
      pcm16: Uint8Array.of(0, 128, 0, 64)
    })
    await controller.sendText('  Ask me  ')
    emit({ type: 'assistant_transcript', fullText: 'Partial reply', final: false })
    const audio = { type: 'audio', sampleRate: 24_000, samples: new Float32Array([0.5]) } as const
    emit({ ...audio, generation: 0 })
    emit({ type: 'barge_in', generation: 1 })
    emit({ ...audio, generation: 0 })
    emit({ ...audio, generation: 1 })
    expect(AudioGraph.sources).toHaveLength(2)
    expect(AudioGraph.sources[0].stop).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().phase).toBe('interrupted')
    await expect(controller.end()).resolves.toEqual({ persistedMessageId: turnId })
    expect(mocks.request).toHaveBeenCalledWith(
      'ai.voice.realtime.end',
      expect.objectContaining({
        sessionId,
        turns: [
          expect.objectContaining({ role: 'user', text: 'Ask me' }),
          expect.objectContaining({ role: 'assistant', text: 'Partial reply', interrupted: true })
        ]
      })
    )
    expect(mic.track.stop).toHaveBeenCalledOnce()
    expect(AudioGraph.sources[1].stop).toHaveBeenCalledOnce()
  })

  it('changes the PCM input without reopening the call and releases only the replaced microphone', async () => {
    await controller.start({ modelId })
    controller.setMuted(true)
    const replacement = new Stream('audio')
    getUserMedia.mockResolvedValueOnce(replacement)
    await controller.setMicrophoneDevice('headset')

    expect(getUserMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({
        audio: expect.objectContaining({ deviceId: { exact: 'headset' }, echoCancellation: true })
      })
    )
    expect(mocks.replaceInput).toHaveBeenCalledWith(replacement)
    expect(mic.track.stop).toHaveBeenCalledOnce()
    expect(replacement.track.enabled).toBe(false)
    expect(mocks.request.mock.calls.filter(([route]) => route === 'ai.voice.realtime.start')).toHaveLength(1)
    await controller.end()
    expect(replacement.track.stop).toHaveBeenCalledOnce()
  })

  it('releases a replacement microphone that arrives after the conversation is ended', async () => {
    await controller.start({ modelId })
    const capture = Promise.withResolvers<Stream>()
    getUserMedia.mockReturnValueOnce(capture.promise)
    const switching = controller.setMicrophoneDevice('headset')
    await controller.end()
    const replacement = new Stream('audio')
    capture.resolve(replacement)
    await expect(switching).rejects.toMatchObject({ reason: 'aborted' })
    expect(replacement.track.stop).toHaveBeenCalledOnce()
    expect(mocks.replaceInput).not.toHaveBeenCalled()
  })

  it('negotiates OpenAI WebRTC, sends text and delegates over the data channel', async () => {
    const callsUrl = 'https://api.openai.com/v1/realtime/calls'
    mocks.request.mockImplementation(async (name, input) => {
      if (name === 'ai.voice.realtime.start') {
        sessionId = input.sessionId
        return { sessionId, transport: 'webrtc', supportsVideo: true, callsUrl, clientSecret: 'ephemeral' }
      }
      if (name === 'ai.voice.realtime.delegate') return { output: 'Delegated reply' }
      if (name === 'ai.voice.realtime.end') return {}
      return undefined
    })
    const fetch = vi.fn(async () => new Response('remote-answer'))
    vi.stubGlobal('fetch', fetch)
    await controller.start({ modelId, delegationEnabled: true })
    expect(Peer.latest.createDataChannel).toHaveBeenCalledWith('oai-events')
    expect(Peer.latest.addTrack).toHaveBeenCalledWith(mic.track, mic)
    expect(fetch).toHaveBeenCalledWith(
      callsUrl,
      expect.objectContaining({
        headers: { Authorization: 'Bearer ephemeral', 'Content-Type': 'application/sdp' },
        body: 'local-offer'
      })
    )
    expect(Peer.latest.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'remote-answer' })
    const replacement = new Stream('audio')
    getUserMedia.mockResolvedValueOnce(replacement)
    await controller.setMicrophoneDevice('headset')
    expect(Peer.latest.replaceTrack).toHaveBeenCalledWith(replacement.track)
    expect(mic.track.stop).toHaveBeenCalledOnce()

    await controller.sendText('A question')
    const channel = Peer.latest.channel
    channel.receive({
      type: 'response.function_call_arguments.done',
      call_id: 'call-1',
      name: 'delegate_to_agent',
      arguments: '{"task":"Help me"}'
    })
    await vi.waitFor(() =>
      expect(channel.messages).toContainEqual({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: 'call-1', output: 'Delegated reply' }
      })
    )
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.delegate', {
      sessionId,
      callId: 'call-1',
      task: 'Help me'
    })
    await controller.interrupt()
    expect(channel.messages).toContainEqual({ type: 'output_audio_buffer.clear' })
  })

  it('falls back to WS and reconnects without requesting mic, camera or screen access again', async () => {
    mocks.request.mockImplementationOnce(async (_name, input) => {
      sessionId = input.sessionId
      return {
        sessionId,
        transport: 'webrtc',
        supportsVideo: true,
        callsUrl: 'https://api.openai.com/v1/realtime/calls',
        clientSecret: 'ephemeral'
      }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 }))
    )
    const phases: string[] = []
    const unsubscribe = controller.subscribe(() => phases.push(controller.getSnapshot().phase))
    await controller.start({ modelId })
    expect(phases).toContain('reconnecting')
    expect(Peer.latest.close).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().transport).toBe('ws')
    const camera = new Stream('video')
    const screen = new Stream('video')
    getUserMedia.mockResolvedValueOnce(camera).mockResolvedValueOnce(screen)
    await controller.setCameraEnabled(true, 'camera-device')
    await controller.setScreenShareSource('screen:0:0')
    controller.setMuted(true)
    emit({ type: 'error', reason: 'operation_failed', recoverable: true })
    expect(controller.getSnapshot().phase).toBe('reconnecting')
    await vi.waitFor(() =>
      expect(controller.getSnapshot()).toMatchObject({
        phase: 'listening',
        transport: 'ws',
        cameraStream: camera,
        screenStream: screen,
        muted: true
      })
    )
    expect(getUserMedia).toHaveBeenCalledTimes(3)
    expect(mic.track.enabled).toBe(false)
    await mocks.write?.({ startFrame: 0, samples: new Float32Array([1]) })
    expect(mocks.request).not.toHaveBeenCalledWith('ai.voice.realtime.audio', expect.anything())
    await controller.end()
    expect(mocks.request).toHaveBeenCalledWith(
      'ai.voice.realtime.end',
      expect.objectContaining({ usedCamera: true, usedScreen: true })
    )
    expect(camera.track.stop).toHaveBeenCalledOnce()
    expect(screen.track.stop).toHaveBeenCalledOnce()
    unsubscribe()
  })

  it('samples camera and screen together at one capped JPEG per second', async () => {
    vi.useFakeTimers()
    await controller.start({ modelId })
    getUserMedia.mockResolvedValueOnce(new Stream('video')).mockResolvedValueOnce(new Stream('video'))
    const jpeg = new Uint8Array([255, 216, 255])
    const drawImage = vi.fn()
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage
    } as unknown as CanvasRenderingContext2D)
    const frames: [number, number][] = []
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, callback) {
      frames.push([this.width, this.height])
      callback({ size: jpeg.length, arrayBuffer: async () => jpeg.buffer } as Blob)
    })
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1920)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(1080)
    await controller.setCameraEnabled(true)
    await controller.setScreenShareSource('screen:0:0')
    await vi.advanceTimersByTimeAsync(999)
    expect(frames).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(frames).toEqual([[768, 216]])
    expect(drawImage).toHaveBeenCalledTimes(2)
    expect(mocks.request).toHaveBeenCalledWith('ai.voice.realtime.frame', {
      sessionId,
      mimeType: 'image/jpeg',
      data: jpeg
    })
    await controller.end()
    await vi.advanceTimersByTimeAsync(1000)
    expect(frames).toHaveLength(1)
  })

  it('discards a connecting session and releases the mic if the permission prompt resolves after end', async () => {
    const micPermission = Promise.withResolvers<Stream>()
    getUserMedia.mockReturnValueOnce(micPermission.promise)
    const starting = controller.start({ modelId })
    const cancelled = expect(starting).rejects.toMatchObject({ reason: 'aborted' })
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce())
    await controller.end()
    micPermission.resolve(mic)
    await cancelled
    expect(mic.track.stop).toHaveBeenCalledOnce()
    expect(controller.getSnapshot().phase).toBe('closed')
  })
})
