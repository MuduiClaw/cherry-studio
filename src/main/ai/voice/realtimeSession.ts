import WebSocket from 'ws'
import * as z from 'zod'

import { application } from '@application'
import {
  createGeminiLiveSession,
  createOpenAiRealtimeSession,
  createOpenAiRealtimeSessionConfig,
  createVolcengineRealtimeSession
} from '@cherrystudio/voice-runtime/adapters'
import { getVoiceVendor } from '@cherrystudio/voice-runtime/catalog'
import type {
  RealtimeToolCall,
  RealtimeVoiceEvent,
  RealtimeVoiceSession,
  VoiceTransportDeps,
  WebSocketLike
} from '@cherrystudio/voice-runtime/contracts'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { assistantDataService } from '@main/data/services/AssistantService'
import { messageService } from '@main/data/services/MessageService'
import { topicService } from '@main/data/services/TopicService'
import { t } from '@main/i18n'
import type { VoiceRealtimeEvent } from '@shared/ai/voice'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { InputFor, OutputFor } from '@shared/ipc/types'
import { isRealtimeModel } from '@shared/utils/model'

import { customFetch } from '../utils/customFetch'
import { mapCloudError, resolveCloudModel, resolveCredential } from './cloudAdapters'
import { checkAbort, VoiceRuntimeError } from './VoiceRuntimeError'

type StartInput = InputFor<'ai.voice.realtime.start'>
type EndInput = InputFor<'ai.voice.realtime.end'>
type DelegationInput = InputFor<'ai.voice.realtime.delegate'>

const DELEGATE_TOOL = {
  name: 'delegate_to_agent',
  description: 'Ask the active assistant to work on a task that needs its text model, then relay the result.',
  parameters: {
    type: 'object',
    properties: { task: { type: 'string', description: 'The task and relevant context from this call.' } },
    required: ['task'],
    additionalProperties: false
  }
}
const delegationArguments = z.object({ task: z.string().trim().min(1).max(10_000) })
const clientSecretResponse = z.object({ value: z.string().min(1) })
const transport: VoiceTransportDeps = {
  createWebSocket(url, options) {
    const socket = new WebSocket(url, options?.protocols, { headers: options?.headers, maxPayload: 4 * 1024 * 1024 })
    // ws can emit a native error after the protocol listeners have been removed during close.
    socket.on('error', () => undefined)
    return socket as unknown as WebSocketLike
  }
}

export async function executeVoiceDelegation(
  assistantId: string | undefined,
  task: string,
  signal: AbortSignal
): Promise<{ output: string }> {
  checkAbort(signal)
  if (!assistantId) throw new VoiceRuntimeError('model_required')
  const assistant = assistantDataService.getById(assistantId)
  if (!assistant.modelId) throw new VoiceRuntimeError('model_required')
  const { text } = await application.get('AiService').generateText({
    assistantId,
    conversation: { id: `voice-delegation:${crypto.randomUUID()}` },
    prompt: task,
    disableTools: true,
    requestOptions: { signal }
  })
  checkAbort(signal)
  return { output: text }
}

function createOpenAiInputResampler() {
  let previous: number | undefined
  let phase = 0
  return (bytes: Uint8Array) => {
    const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const output = new Uint8Array(Math.ceil(bytes.length * 0.75) * 2)
    const view = new DataView(output.buffer)
    let written = 0
    for (let offset = 0; offset < bytes.length; offset += 2) {
      const sample = input.getInt16(offset, true)
      if (previous === undefined) {
        previous = sample
        continue
      }
      while (phase < 3) {
        view.setInt16(written, Math.round(previous + ((sample - previous) * phase) / 3), true)
        written += 2
        phase += 2
      }
      phase -= 3
      previous = sample
    }
    return output.subarray(0, written)
  }
}

function decodePcm16(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return Float32Array.from(
    { length: Math.floor(bytes.length / 2) },
    (_, index) => view.getInt16(index * 2, true) / 32768
  )
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function persistTranscript(topicId: string | undefined, input: EndInput) {
  const turns = input.turns?.filter(({ text }) => text.trim())
  if (!topicId || !turns?.length) return {}
  const seconds = Math.floor((input.durationMs ?? 0) / 1000)
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
  const modalities = [
    t('voice.realtime.audio'),
    ...(input.usedCamera ? [t('voice.realtime.camera')] : []),
    ...(input.usedScreen ? [t('voice.realtime.screen')] : [])
  ]
  const title = t('voice.realtime.summary', { duration, modalities: modalities.join(', ') })
  const transcript = turns.map(({ role, text, interrupted }) => {
    const speaker = role === 'user' ? t('voice.realtime.user') : t('voice.realtime.assistant')
    const suffix = interrupted ? ` (${t('voice.realtime.interrupted')})` : ''
    return `<p><strong>${speaker}${suffix}</strong> · ${escapeHtml(text.trim()).replace(/\r?\n/g, '<br>')}</p>`
  })
  const text = [
    `**${title}**`,
    '',
    `<details><summary>${t('voice.realtime.transcript')}</summary>`,
    ...transcript,
    '</details>'
  ].join('\n')
  const { id } = messageService.create(topicId, {
    role: 'assistant',
    status: 'success',
    data: { parts: [{ type: 'text', text }] }
  })
  notifyDataApiDataChange([
    { endpoint: '/topics/:topicId/messages', kind: 'membership', routeParams: { topicId }, entityIds: [id] },
    { endpoint: '/topics/:topicId/tree', routeParams: { topicId }, entityIds: [id] }
  ])
  return { persistedMessageId: id }
}

export function createRealtimeSession(input: StartInput, emit: (event: VoiceRealtimeEvent) => void) {
  const target = resolveCloudModel(input.modelId)
  const { vendorId, apiModelId } = target
  if (!isRealtimeModel(target.model) || (vendorId !== 'openai' && vendorId !== 'gemini' && vendorId !== 'volcengine')) {
    throw new VoiceRuntimeError('unsupported')
  }
  const topic = input.topicId ? topicService.getById(input.topicId) : undefined
  const assistantId = input.assistantId ?? topic?.assistantId
  const assistant = assistantId ? assistantDataService.getById(assistantId) : undefined
  const delegationEnabled = Boolean(input.delegationEnabled && assistant?.modelId && vendorId !== 'volcengine')
  const options = {
    model: apiModelId,
    voiceId: input.voice,
    instructions: input.instructions ?? assistant?.prompt,
    tools: delegationEnabled ? [DELEGATE_TOOL] : undefined
  }
  const supportsVideo = Boolean(getVoiceVendor(vendorId).supportsVideo)
  let generation = 0
  let closed = false
  let connecting = false
  let connection: AbortController | undefined
  let adapter: RealtimeVoiceSession | undefined
  let unsubscribe: (() => void) | undefined
  let resample = createOpenAiInputResampler()
  let awaitingTurnEnd = false
  let responding = false
  const delegations = new Map<string, Promise<{ output: string }>>()

  async function disconnect() {
    connection?.abort()
    connection = undefined
    delegations.clear()
    unsubscribe?.()
    unsubscribe = undefined
    const previous = adapter
    adapter = undefined
    await previous?.close()
  }

  function delegate({ callId, task, topicId, assistantId: requestedAssistant }: DelegationInput) {
    if (!delegationEnabled) throw new VoiceRuntimeError('unsupported')
    if ((topicId && topicId !== input.topicId) || (requestedAssistant && requestedAssistant !== assistantId)) {
      throw new VoiceRuntimeError('invalid_request')
    }
    const signal = connection?.signal
    if (!signal || signal.aborted) throw new VoiceRuntimeError('aborted')
    const pending = delegations.get(callId)
    if (pending) return pending
    emit({ type: 'delegation_started', callId })
    const result = executeVoiceDelegation(assistantId, task, signal)
      .catch((error: unknown) => {
        if (signal.aborted) throw new VoiceRuntimeError('aborted')
        if (isDataApiNotFoundError(error)) return { output: '{"error":"model_required"}' }
        return { output: '{"error":"delegation_failed"}' }
      })
      .finally(() => {
        if (!signal.aborted) {
          emit({ type: 'delegation_completed', callId })
        }
      })
    delegations.set(callId, result)
    return result
  }

  async function handleToolCall(socket: RealtimeVoiceSession, call: RealtimeToolCall) {
    let output = '{"error":"invalid_tool_call"}'
    if (delegationEnabled && call.name === DELEGATE_TOOL.name) {
      try {
        const { task } = delegationArguments.parse(JSON.parse(call.argumentsJson))
        const result = await delegate({ sessionId: input.sessionId, callId: call.callId, task })
        output = result.output
      } catch {
        // Invalid tool arguments are returned to the model as a tool result.
      }
    }
    if (socket === adapter) socket.submitToolResult(call.callId, output)
  }

  function receive(socket: RealtimeVoiceSession, event: RealtimeVoiceEvent) {
    switch (event.type) {
      case 'audio':
        if (awaitingTurnEnd || event.chunk.encoding !== 'pcm16' || !event.chunk.sampleRate) return
        emit({
          type: 'audio',
          generation,
          sampleRate: event.chunk.sampleRate,
          samples: decodePcm16(event.chunk.data)
        })
        return
      case 'barge_in':
        if (event.stage === 'confirmed') {
          responding = false
          emit({ type: 'barge_in', generation: ++generation })
        }
        return
      case 'tool_call':
        void handleToolCall(socket, event.call).catch(() => undefined)
        return
      case 'turn_complete':
        awaitingTurnEnd = false
        responding = false
        break
      case 'phase':
        if (event.phase === 'closed' || event.phase === 'error') return
        if (awaitingTurnEnd && event.phase === 'speaking') return
        if (event.phase === 'speaking' || event.phase === 'thinking') responding = true
        break
      case 'error':
        emit({ type: 'error', reason: mapCloudError(event.error).reason })
        return
      case 'assistant_transcript':
        if (awaitingTurnEnd) return
        break
    }
    emit(event)
  }

  async function connect(preferWebRtc?: boolean): Promise<OutputFor<'ai.voice.realtime.start'>> {
    if (closed) throw new VoiceRuntimeError('aborted')
    if (connecting) throw new VoiceRuntimeError('busy')
    connecting = true
    const { sessionId } = input
    const identity = { sessionId, supportsVideo }
    try {
      await disconnect()
      if (closed) throw new VoiceRuntimeError('aborted')
      const controller = new AbortController()
      connection = controller
      const credential = resolveCredential(target)
      if (vendorId === 'openai' && preferWebRtc !== false) {
        try {
          const baseUrl = new URL(credential.baseUrl!)
          if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
            throw new VoiceRuntimeError('invalid_request')
          }
          const headers = new Headers(credential.headers)
          headers.set('Authorization', `Bearer ${credential.apiKey}`)
          headers.set('Content-Type', 'application/json')
          const response = await customFetch(`${baseUrl.href.replace(/\/$/, '')}/realtime/client_secrets`, {
            method: 'POST',
            headers,
            redirect: 'error',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
            body: JSON.stringify({ session: { ...createOpenAiRealtimeSessionConfig(options), model: apiModelId } })
          })
          if (!response.ok) {
            await response.body?.cancel()
            throw new VoiceRuntimeError('operation_failed')
          }
          const { value } = clientSecretResponse.parse(await response.json())
          checkAbort(controller.signal)
          if (value === credential.apiKey) throw new VoiceRuntimeError('operation_failed')
          return {
            ...identity,
            transport: 'webrtc',
            clientSecret: value,
            callsUrl: `${baseUrl.href.replace(/\/$/, '')}/realtime/calls`
          }
        } catch {
          checkAbort(controller.signal)
        }
      }

      const config = { ...options, credential }
      const socket =
        vendorId === 'openai'
          ? createOpenAiRealtimeSession(config, transport)
          : vendorId === 'gemini'
            ? createGeminiLiveSession(config, transport)
            : createVolcengineRealtimeSession(config, transport)
      adapter = socket
      resample = createOpenAiInputResampler()
      awaitingTurnEnd = false
      responding = false
      const ready = Promise.withResolvers<void>()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      const abortReady = () => ready.reject(signal.reason)
      signal.addEventListener('abort', abortReady, { once: true })
      let established = false
      unsubscribe = socket.subscribe((event) => {
        if (controller.signal.aborted) return
        if (!established) {
          if (event.type === 'error') ready.reject(event.error)
          if (event.type === 'phase' && event.phase === 'closed')
            ready.reject(new VoiceRuntimeError('operation_failed'))
          if (event.type === 'phase' && event.phase === 'listening') {
            established = true
            ready.resolve()
          }
          return
        }
        if (
          (event.type === 'phase' && (event.phase === 'closed' || event.phase === 'error')) ||
          (event.type === 'error' && event.error.code === 'network')
        ) {
          void disconnect().catch(() => undefined)
          emit({ type: 'error', reason: 'operation_failed', recoverable: true })
          return
        }
        receive(socket, event)
      })
      try {
        await Promise.all([socket.connect(signal), ready.promise])
        checkAbort(signal)
      } finally {
        signal.removeEventListener('abort', abortReady)
      }
      return { ...identity, transport: 'ws' }
    } catch (error) {
      await disconnect()
      if (closed) throw new VoiceRuntimeError('aborted')
      if (error instanceof Error && error.name === 'TimeoutError') throw new VoiceRuntimeError('timeout')
      throw mapCloudError(error)
    } finally {
      connecting = false
    }
  }

  return {
    connect,
    sendAudio(pcm16: Uint8Array) {
      adapter?.sendAudio(vendorId === 'openai' ? resample(pcm16) : pcm16)
    },
    sendText(text: string) {
      adapter?.sendText(text)
    },
    sendFrame(frame: InputFor<'ai.voice.realtime.frame'>) {
      adapter?.sendImageFrame?.(frame)
    },
    interrupt(audioEndMs?: number) {
      if (vendorId !== 'openai' && responding) awaitingTurnEnd = true
      adapter?.interrupt(audioEndMs)
    },
    delegate,
    persist: (end: EndInput) => persistTranscript(input.topicId, end),
    async close() {
      if (closed) return
      closed = true
      await disconnect()
      emit({ type: 'closed' })
    }
  }
}

export type RealtimeSession = ReturnType<typeof createRealtimeSession>
