import * as z from 'zod'

import { createOpenAiRealtimeProtocolDriver } from '@cherrystudio/voice-runtime/adapters'
import {
  REALTIME_FRAME_MAX_BYTES,
  type VoiceRealtimeEvent,
  type VoiceRealtimePhase,
  type VoiceRealtimeTurn
} from '@shared/ai/voice'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'
import type { InputFor, OutputFor } from '@shared/ipc/types'

import { microphoneErrorReason } from './microphoneDevices'
import { PcmCapture } from './PcmCapture'
import { encodePcm16, RealtimeAudioOutput, stopMediaStream } from './realtimeAudio'
import { createRealtimeVideo } from './realtimeVideo'
import { toVoiceDomainError, VoiceDomainError, voiceService } from './VoiceService'

type StartInput = InputFor<'ai.voice.realtime.start'>
type RtcSetup = Extract<OutputFor<'ai.voice.realtime.start'>, { transport: 'webrtc' }>
type EndResult = OutputFor<'ai.voice.realtime.end'>
type VideoKind = 'camera' | 'screen'
type Frame = Omit<InputFor<'ai.voice.realtime.frame'>, 'sessionId'>

export type RealtimeVoiceOptions = Omit<StartInput, 'sessionId' | 'reconnect'> & {
  microphoneDeviceId?: string | null
  outputDeviceId?: string | null
}

export interface RealtimeVoiceSnapshot {
  phase: VoiceRealtimePhase
  transport?: 'ws' | 'webrtc'
  supportsVideo: boolean
  muted: boolean
  cameraStream: MediaStream | null
  screenStream: MediaStream | null
  outputDeviceId: string | null
  inputAnalyser?: AnalyserNode
  outputAnalyser?: AnalyserNode
  turns: readonly VoiceRealtimeTurn[]
  userTranscript: string
  assistantTranscript: string
  pendingDelegations: readonly string[]
  error?: VoiceErrorReason
}

type Link = {
  frameByteLimit: number
  replaceMicrophone(stream: MediaStream, track: MediaStreamTrack): void | Promise<void>
  sendText(text: string): void | Promise<void>
  sendFrame(frame: Frame): void | Promise<void>
  interrupt(): void | Promise<void>
}

type Call = {
  input: StartInput
  abort: AbortController
  startedAt: number
  admitted: boolean
  mic?: MediaStream
  capture?: PcmCapture
  video?: ReturnType<typeof createRealtimeVideo>
  output?: RealtimeAudioOutput
  link?: Link
  disconnect?: () => void
  unsubscribe?: () => void
  recovering: boolean
  generation: number
  waitingForBargeIn: boolean
  usedCamera: boolean
  usedScreen: boolean
  lastAssistantId?: string
}

const initialSnapshot: RealtimeVoiceSnapshot = {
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

const taskArguments = z.object({ task: z.string().trim().min(1).max(10_000) })

export class RealtimeVoiceController {
  private snapshot = initialSnapshot
  private readonly listeners = new Set<() => void>()
  private readonly videoRequests = { camera: 0, screen: 0 }
  private call?: Call
  private ending?: Promise<EndResult>

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getSnapshot = (): RealtimeVoiceSnapshot => this.snapshot

  async start({ microphoneDeviceId, outputDeviceId, ...input }: RealtimeVoiceOptions): Promise<void> {
    if (this.call || this.ending) throw new VoiceDomainError('busy')
    const sessionId = crypto.randomUUID()
    const call: Call = {
      input: { ...input, sessionId },
      abort: new AbortController(),
      startedAt: Date.now(),
      admitted: false,
      recovering: false,
      generation: 0,
      waitingForBargeIn: false,
      usedCamera: false,
      usedScreen: false
    }
    this.call = call
    this.snapshot = initialSnapshot
    this.publish({ phase: 'connecting', outputDeviceId: outputDeviceId ?? null })
    call.unsubscribe = voiceService.subscribeRealtime((payload) => {
      if (payload.sessionId === sessionId && this.call === call) this.receive(call, payload.event)
    })
    try {
      call.abort.signal.throwIfAborted()
      const setup = await voiceService.startRealtime(call.input)
      call.abort.signal.throwIfAborted()
      call.admitted = true
      const { stream, track } = await this.openMicrophone(microphoneDeviceId)
      if (call.abort.signal.aborted) {
        stopMediaStream(stream)
        throw new VoiceDomainError('aborted')
      }
      this.setMicrophone(call, stream, track)

      if (setup.transport === 'webrtc') {
        try {
          await this.openWebRtc(call, track, setup)
          return
        } catch {
          this.closeLink(call)
          call.abort.signal.throwIfAborted()
          call.generation = 0
          this.publish({ phase: 'reconnecting' })
          const fallback = await voiceService.startRealtime({
            ...call.input,
            preferWebRtc: false,
            reconnect: true
          })
          await this.openWebSocket(call, fallback.supportsVideo)
          return
        }
      }
      await this.openWebSocket(call, setup.supportsVideo)
    } catch (error) {
      const failure = toVoiceDomainError(error)
      if (this.call === call) {
        this.release(call)
        this.publish({ phase: 'error', error: failure.reason })
        await voiceService.discardSession(sessionId).catch(() => undefined)
      }
      throw failure
    }
  }

  end(): Promise<EndResult> {
    if (this.ending) return this.ending
    const call = this.call
    if (!call) return Promise.resolve({})
    this.commitDraft('user')
    this.commitDraft('assistant')
    const { sessionId } = call.input
    const input = {
      sessionId,
      durationMs: Math.max(0, Date.now() - call.startedAt),
      turns: [...this.snapshot.turns],
      usedCamera: call.usedCamera,
      usedScreen: call.usedScreen
    }
    const ending = call.admitted
      ? voiceService.endRealtime(input)
      : voiceService.discardSession(sessionId).then(() => ({}))
    this.ending = ending.finally(() => {
      this.ending = undefined
    })
    this.release(call)
    this.publish({ phase: 'closed' })
    return this.ending
  }

  setMuted(muted: boolean): void {
    this.call?.mic?.getAudioTracks().forEach((track) => {
      track.enabled = !muted
    })
    this.publish({ muted })
  }

  setCameraEnabled(enabled: boolean, deviceId?: string): Promise<void> {
    return this.setVideo('camera', enabled ? { video: deviceId ? { deviceId: { exact: deviceId } } : true } : null)
  }

  setScreenShareSource(sourceId: string | null): Promise<void> {
    const video = sourceId ? { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId } } : null
    return this.setVideo('screen', video ? { video: video as MediaTrackConstraints } : null)
  }

  async setOutputDevice(deviceId: string | null): Promise<void> {
    await this.call?.output?.setSink(deviceId)
    this.publish({ outputDeviceId: deviceId })
  }

  async setMicrophoneDevice(deviceId: string | null): Promise<void> {
    const call = this.call
    const link = call?.link
    if (!call || !link) throw new VoiceDomainError('busy')
    const { stream, track } = await this.openMicrophone(deviceId)
    try {
      if (call.link !== link) throw new VoiceDomainError('aborted')
      track.enabled = !this.snapshot.muted
      await link.replaceMicrophone(stream, track)
      if (call.link !== link) throw new VoiceDomainError('aborted')
      this.setMicrophone(call, stream, track)
    } catch (error) {
      stopMediaStream(stream)
      throw error
    }
  }

  async interrupt(): Promise<void> {
    await this.call?.link?.interrupt()
  }

  async sendText(text: string): Promise<void> {
    const task = text.trim()
    if (!task) return
    const call = this.call
    if (!call?.link || task.length > 10_000) throw new VoiceDomainError('invalid_request')
    await call.link.sendText(task)
    if (this.call === call) {
      this.commitDraft('user')
      this.addTurn('user', task)
    }
  }

  private publish(patch: Partial<RealtimeVoiceSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch }
    for (const listener of this.listeners) listener()
  }

  private addTurn(role: VoiceRealtimeTurn['role'], text: string, interrupted = false): void {
    if (!text.trim()) return
    const turn = { id: crypto.randomUUID(), role, text, timestamp: Date.now(), ...(interrupted && { interrupted }) }
    if (role === 'assistant' && this.call) this.call.lastAssistantId = turn.id
    this.publish({ turns: [...this.snapshot.turns, turn] })
  }

  private commitDraft(role: VoiceRealtimeTurn['role'], interrupted = false): void {
    const key = role === 'user' ? 'userTranscript' : 'assistantTranscript'
    const text = this.snapshot[key]
    if (!text) return
    this.addTurn(role, text, interrupted)
    this.publish({ [key]: '' })
  }

  private async openMicrophone(deviceId?: string | null) {
    const stream = await navigator.mediaDevices
      .getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(deviceId && { deviceId: { exact: deviceId } })
        },
        video: false
      })
      .catch((error: unknown) => {
        throw new VoiceDomainError(microphoneErrorReason(error))
      })
    const track = stream.getAudioTracks()[0]
    if (!track || track.readyState === 'ended') {
      stopMediaStream(stream)
      throw new VoiceDomainError('microphone_unavailable')
    }
    return { stream, track }
  }

  private setMicrophone(call: Call, stream: MediaStream, track: MediaStreamTrack) {
    stopMediaStream(call.mic)
    call.mic = stream
    track.enabled = !this.snapshot.muted
    track.addEventListener(
      'ended',
      () => {
        if (call.mic === stream) this.fail(call, 'microphone_unavailable')
      },
      { signal: call.abort.signal }
    )
  }

  private async openWebSocket(call: Call, supportsVideo: boolean): Promise<void> {
    const { sessionId } = call.input
    call.abort.signal.throwIfAborted()
    const output = new RealtimeAudioOutput()
    call.output = output
    const capture = new PcmCapture(
      async ({ samples }) => {
        if (call.link && !this.snapshot.muted) {
          await voiceService.writeRealtimeAudio({ sessionId, pcm16: encodePcm16(samples) })
        }
      },
      () => this.fail(call, 'recording_failed'),
      () => undefined
    )
    call.capture = capture
    await Promise.all([output.start(this.snapshot.outputDeviceId), capture.startWithStream(call.mic!)])
    call.abort.signal.throwIfAborted()
    call.link = {
      frameByteLimit: REALTIME_FRAME_MAX_BYTES,
      replaceMicrophone: (stream) => capture.replaceInput(stream),
      sendText: (text) => voiceService.writeRealtimeText({ sessionId, text }),
      sendFrame: (frame) => voiceService.writeRealtimeFrame({ sessionId, ...frame }),
      interrupt: async () => {
        const audioEndMs = output.playedMs()
        output.flush()
        call.waitingForBargeIn = true
        try {
          await voiceService.interruptRealtime({ sessionId, audioEndMs })
        } catch (error) {
          call.waitingForBargeIn = false
          throw error
        }
      }
    }
    this.publish({
      phase: 'listening',
      transport: 'ws',
      supportsVideo,
      inputAnalyser: capture.analyser,
      outputAnalyser: output.analyser,
      error: undefined
    })
  }

  private async openWebRtc(call: Call, track: MediaStreamTrack, setup: RtcSetup): Promise<void> {
    const peer = new RTCPeerConnection()
    const link = new AbortController()
    const { signal } = link
    call.disconnect = () => {
      link.abort()
      peer.close()
    }
    const channel = peer.createDataChannel('oai-events')
    const driver = createOpenAiRealtimeProtocolDriver(
      {},
      (payload) => {
        if (channel.readyState === 'open') channel.send(JSON.stringify(payload))
      },
      'webrtc'
    )
    const output = new RealtimeAudioOutput(document.createElement('audio'))
    call.output = output
    const inputAnalyser = output.analyseInput(call.mic!)
    const sender = peer.addTrack(track, call.mic!)
    peer.addEventListener('track', (event) => output.attachRemoteTrack(event.track), { signal })
    channel.addEventListener(
      'message',
      ({ data }) => {
        if (typeof data === 'string') driver.handleServerMessage(data)
      },
      { signal }
    )
    const unsubscribe = driver.subscribe((event) => {
      switch (event.type) {
        case 'tool_call': {
          const { name, argumentsJson, callId } = event.call
          void (async () => {
            let output = '{"error":"invalid_tool_call"}'
            if (name === 'delegate_to_agent') {
              try {
                const { task } = taskArguments.parse(JSON.parse(argumentsJson))
                const result = await voiceService.delegateRealtime({
                  sessionId: setup.sessionId,
                  callId,
                  task
                })
                output = result.output
              } catch {
                // The model receives a tool result even when the task is rejected.
              }
            }
            if (!signal.aborted) driver.submitToolResult(callId, output)
          })()
          break
        }
        case 'barge_in':
          if (event.stage === 'confirmed') this.receive(call, { type: 'barge_in', generation: call.generation + 1 })
          break
        case 'audio':
          break
        case 'error':
          this.receive(call, { type: 'error', reason: 'operation_failed' })
          break
        default:
          this.receive(call, event)
      }
    })
    signal.addEventListener('abort', unsubscribe, { once: true })
    const negotiation = AbortSignal.any([signal, AbortSignal.timeout(12_000)])
    const ready = Promise.withResolvers<void>()
    const failed = () => {
      if (call.link) this.recover(call)
      else ready.reject(new VoiceDomainError('operation_failed'))
    }
    const check = () => {
      if (peer.connectionState === 'connected' && channel.readyState === 'open') ready.resolve()
      if (['failed', 'disconnected', 'closed'].includes(peer.connectionState)) failed()
    }
    peer.addEventListener('connectionstatechange', check, { signal })
    channel.addEventListener('open', check, { signal })
    channel.addEventListener('close', failed, { signal })
    channel.addEventListener('error', failed, { signal })
    const abortReady = () => ready.reject(negotiation.reason)
    negotiation.addEventListener('abort', abortReady, { once: true })
    try {
      await Promise.all([
        ready.promise,
        (async () => {
          await output.start(this.snapshot.outputDeviceId)
          const offer = await peer.createOffer()
          await peer.setLocalDescription(offer)
          const response = await fetch(setup.callsUrl, {
            method: 'POST',
            headers: { Authorization: `Bearer ${setup.clientSecret}`, 'Content-Type': 'application/sdp' },
            body: offer.sdp,
            redirect: 'error',
            signal: negotiation
          })
          if (!response.ok) throw new VoiceDomainError('operation_failed')
          await peer.setRemoteDescription({ type: 'answer', sdp: await response.text() })
          check()
        })()
      ])
    } finally {
      negotiation.removeEventListener('abort', abortReady)
    }
    negotiation.throwIfAborted()
    call.link = {
      // Data channel limits apply to the full JSON message, including base64 expansion.
      frameByteLimit: Math.min(
        REALTIME_FRAME_MAX_BYTES,
        Math.floor(((peer.sctp?.maxMessageSize || Infinity) - 512) * 0.75)
      ),
      replaceMicrophone: async (stream, track) => {
        await sender.replaceTrack(track)
        if (!signal.aborted) output.analyseInput(stream)
      },
      sendText: (text) => driver.sendText(text),
      sendFrame: (frame) => {
        if (channel.bufferedAmount <= REALTIME_FRAME_MAX_BYTES) driver.sendImageFrame(frame)
      },
      interrupt: () => driver.interrupt()
    }
    this.publish({
      phase: 'listening',
      transport: 'webrtc',
      supportsVideo: setup.supportsVideo,
      inputAnalyser,
      outputAnalyser: output.analyser,
      error: undefined
    })
  }

  private receive(call: Call, event: VoiceRealtimeEvent): void {
    switch (event.type) {
      case 'closed':
        this.commitDraft('user')
        this.commitDraft('assistant', true)
        this.release(call)
        this.publish({ phase: 'closed' })
        break
      case 'error':
        if (event.recoverable) this.recover(call)
        else this.publish({ error: event.reason })
        break
      case 'phase':
        if (call.link && !call.recovering) this.publish({ phase: event.phase })
        break
      case 'audio':
        if (
          this.snapshot.transport !== 'ws' ||
          !call.link ||
          call.waitingForBargeIn ||
          event.generation < call.generation
        )
          return
        if (event.generation > call.generation) {
          call.output?.flush()
          call.generation = event.generation
        }
        call.output?.enqueue(event.samples, event.sampleRate)
        break
      case 'barge_in':
        call.waitingForBargeIn = false
        call.generation = event.generation
        call.output?.flush()
        if (this.snapshot.assistantTranscript) this.commitDraft('assistant', true)
        else if (this.snapshot.phase === 'speaking' && call.lastAssistantId) {
          this.publish({
            turns: this.snapshot.turns.map((turn) =>
              turn.id === call.lastAssistantId ? { ...turn, interrupted: true } : turn
            )
          })
        }
        this.publish({ phase: 'interrupted' })
        break
      case 'turn_complete':
        this.commitDraft('assistant')
        call.output?.completeTurn()
        break
      case 'user_transcript':
        this.publish({ userTranscript: event.text })
        if (event.final) this.commitDraft('user')
        break
      case 'assistant_transcript':
        this.publish({ assistantTranscript: event.fullText })
        if (event.final) this.commitDraft('assistant')
        break
      case 'delegation_started':
        this.publish({ pendingDelegations: [...this.snapshot.pendingDelegations, event.callId] })
        break
      case 'delegation_completed':
        this.publish({ pendingDelegations: this.snapshot.pendingDelegations.filter((id) => id !== event.callId) })
        break
    }
  }

  private recover(call: Call): void {
    if (this.call !== call || !call.link || call.recovering) return
    call.recovering = true
    this.commitDraft('user')
    this.commitDraft('assistant', true)
    this.closeLink(call)
    call.waitingForBargeIn = false
    call.generation = 0
    this.publish({
      phase: 'reconnecting',
      inputAnalyser: undefined,
      outputAnalyser: undefined,
      pendingDelegations: []
    })
    void (async () => {
      try {
        for (const delay of [0, 500, 1500]) {
          if (delay) await new Promise<void>((resolve) => setTimeout(resolve, delay))
          if (call.abort.signal.aborted) return
          try {
            const setup = await voiceService.startRealtime({
              ...call.input,
              preferWebRtc: false,
              reconnect: true
            })
            await this.openWebSocket(call, setup.supportsVideo)
            return
          } catch {
            this.closeLink(call)
          }
        }
        this.fail(call, 'operation_failed')
      } finally {
        call.recovering = false
      }
    })()
  }

  private fail(call: Call, reason: VoiceErrorReason): void {
    if (this.call !== call) return
    void this.end().catch(() => undefined)
    this.publish({ phase: 'error', error: reason })
  }

  private closeLink(call: Call): void {
    call.disconnect?.()
    call.disconnect = undefined
    call.link = undefined
    call.output?.close()
    call.output = undefined
    void call.capture?.cancel().catch(() => undefined)
    call.capture = undefined
  }

  private release(call: Call): void {
    this.call = undefined
    call.unsubscribe?.()
    call.abort.abort()
    this.closeLink(call)
    stopMediaStream(call.mic)
    call.video?.close()
    stopMediaStream(this.snapshot.cameraStream)
    stopMediaStream(this.snapshot.screenStream)
    this.publish({
      cameraStream: null,
      screenStream: null,
      inputAnalyser: undefined,
      outputAnalyser: undefined,
      pendingDelegations: []
    })
  }

  private async setVideo(kind: VideoKind, constraints: MediaStreamConstraints | null): Promise<void> {
    const call = this.call
    if (!call || (constraints && !this.snapshot.supportsVideo)) throw new VoiceDomainError('unsupported')
    const request = ++this.videoRequests[kind]
    const key = kind === 'camera' ? 'cameraStream' : 'screenStream'
    call.video?.set(kind, null)
    stopMediaStream(this.snapshot[key])
    this.publish({ [key]: null })
    if (!constraints) return
    const stream = await navigator.mediaDevices.getUserMedia({ ...constraints, audio: false })
    if (this.call !== call || request !== this.videoRequests[kind]) {
      stopMediaStream(stream)
      return
    }
    const end = () => {
      if (this.call === call && request === this.videoRequests[kind]) void this.setVideo(kind, null)
    }
    stream.getVideoTracks().forEach((track) => track.addEventListener('ended', end, { signal: call.abort.signal }))
    call.video ??= createRealtimeVideo(
      () => (this.snapshot.supportsVideo ? (call.link?.frameByteLimit ?? 0) : 0),
      (frame) => call.link?.sendFrame(frame)
    )
    call.video.set(kind, stream)
    if (kind === 'camera') call.usedCamera = true
    else call.usedScreen = true
    this.publish({ [key]: stream })
  }
}
