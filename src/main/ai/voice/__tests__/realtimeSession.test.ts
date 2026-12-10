import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { customFetch } from '@main/ai/utils/customFetch'
import { assistantDataService } from '@main/data/services/AssistantService'
import { messageService } from '@main/data/services/MessageService'
import { modelService } from '@main/data/services/ModelService'
import { providerService } from '@main/data/services/ProviderService'
import { topicService } from '@main/data/services/TopicService'
import type { VoiceRealtimeEvent } from '@shared/ai/voice'
import { createUniqueModelId, ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { createRealtimeSession } from '../realtimeSession'

const boundary = vi.hoisted(() => {
  class FakeSocket extends EventTarget {
    readyState = 1
    binaryType = 'nodebuffer'
    sent: Record<string, unknown>[] = []
    binarySent: Uint8Array[] = []
    constructor(
      readonly url: string,
      readonly options: { headers: Record<string, string> }
    ) {
      super()
    }
    on() {}
    close() {
      this.readyState = 3
      this.dispatchEvent(new Event('close'))
    }
    send(data: string | Uint8Array) {
      if (typeof data === 'string') this.sent.push(JSON.parse(data))
      else this.binarySent.push(data)
    }
    receive(event: Record<string, unknown> | Uint8Array) {
      this.dispatchEvent(
        new MessageEvent('message', { data: event instanceof Uint8Array ? event : JSON.stringify(event) })
      )
    }
  }

  return { generateText: vi.fn(), sockets: [] as FakeSocket[], FakeSocket }
})

vi.mock('ws', () => ({
  default: class extends boundary.FakeSocket {
    constructor(url: string, _protocols: unknown, options: { headers: Record<string, string> }) {
      super(url, options)
      boundary.sockets.push(this)
    }
  }
}))
vi.mock('@main/ai/utils/customFetch', () => ({ customFetch: vi.fn() }))
vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const mocks = mockApplicationFactory()
  mocks.application.get.mockImplementation((name) =>
    name === 'AiService'
      ? { generateText: boundary.generateText }
      : defaultServiceInstances[name as keyof typeof defaultServiceInstances]
  )
  return mocks
})
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

const secret = 'long-lived-key'
const assistantId = crypto.randomUUID()
const openai = {
  sessionId: crypto.randomUUID(),
  modelId: createUniqueModelId('openai', 'gpt-realtime'),
  assistantId,
  delegationEnabled: true,
  voice: 'marin'
}

function pcm(...samples: number[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true))
  return bytes
}

async function readySocket() {
  await vi.waitFor(() => expect(boundary.sockets.at(-1)?.sent.length).toBeGreaterThan(0))
  const socket = boundary.sockets.at(-1)!
  socket.receive({ type: 'session.updated' })
  return socket
}

describe('Realtime Main transport', () => {
  setupTestDatabase()

  beforeEach(() => {
    boundary.sockets.length = 0
    boundary.generateText.mockReset()
    vi.mocked(customFetch).mockReset()
    vi.spyOn(providerService, 'getRotatedApiKey').mockReturnValue(secret)
    vi.spyOn(providerService, 'getByProviderId').mockReturnValue(
      makeProvider({
        id: 'openai',
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com/v1' } }
      })
    )
    vi.spyOn(modelService, 'getByKey').mockReturnValue(
      makeModel({
        id: openai.modelId,
        apiModelId: 'gpt-realtime',
        capabilities: [MODEL_CAPABILITY.REALTIME]
      })
    )
    vi.spyOn(assistantDataService, 'getById').mockReturnValue({
      id: assistantId,
      modelId: createUniqueModelId('openai', 'gpt-4'),
      prompt: 'An assistant prompt'
    } as ReturnType<typeof assistantDataService.getById>)
    vi.mocked(application.get('PreferenceService').get).mockImplementation(() => 'en-US')
  })

  it('mints a scoped client secret with provider model, voice, instructions and tool declaration', async () => {
    vi.mocked(customFetch).mockResolvedValue(new Response(JSON.stringify({ value: 'ek_test_session' })))
    const session = createRealtimeSession(openai, vi.fn())
    const result = await session.connect()
    expect(result).toMatchObject({ transport: 'webrtc', clientSecret: 'ek_test_session' })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(boundary.sockets).toHaveLength(0)
    const [[url, init]] = vi.mocked(customFetch).mock.calls
    expect(url).toBe('https://api.openai.com/v1/realtime/client_secrets')
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${secret}`)
    expect(JSON.parse(init!.body as string)).toMatchObject({
      session: {
        type: 'realtime',
        model: 'gpt-realtime',
        instructions: 'An assistant prompt',
        audio: { output: { voice: 'marin' } },
        tools: [{ name: 'delegate_to_agent', type: 'function' }]
      }
    })
    await session.close()
  })

  it('falls back to a Main socket, resamples across packet boundaries and drops cancelled output', async () => {
    vi.mocked(customFetch).mockResolvedValue(new Response(null, { status: 503 }))
    const events: VoiceRealtimeEvent[] = []
    const session = createRealtimeSession(openai, (event) => events.push(event))
    const connecting = session.connect()
    const socket = await readySocket()
    await expect(connecting).resolves.toEqual({ sessionId: openai.sessionId, transport: 'ws', supportsVideo: true })
    expect(new Headers(socket.options.headers).get('authorization')).toBe(`Bearer ${secret}`)
    session.sendAudio(pcm(0, 300))
    session.sendAudio(pcm(600, 900))
    const packets = socket.sent.filter(({ type }) => type === 'input_audio_buffer.append')
    expect(Buffer.concat(packets.map(({ audio }) => Buffer.from(audio as string, 'base64')))).toEqual(
      Buffer.from(pcm(0, 200, 400, 600, 800))
    )
    const delta = Buffer.from(pcm(-32768, 16384)).toString('base64')
    socket.receive({ type: 'response.created' })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'first', delta })
    session.interrupt(18)
    socket.receive({ type: 'response.output_audio.delta', item_id: 'first', delta })
    socket.receive({ type: 'response.done' })
    socket.receive({ type: 'response.created' })
    socket.receive({ type: 'response.output_audio.delta', item_id: 'next', delta })
    expect(events.filter(({ type }) => type === 'audio')).toEqual(
      [0, 1].map((generation) => ({
        type: 'audio',
        generation,
        sampleRate: 24000,
        samples: new Float32Array([-1, 0.5])
      }))
    )
    expect(socket.sent).toContainEqual({
      type: 'conversation.item.truncate',
      item_id: 'first',
      content_index: 0,
      audio_end_ms: 18
    })
    socket.close()
    expect(events.at(-1)).toMatchObject({ type: 'error', recoverable: true })
    await session.close()
  })

  it('waits for Gemini setup and proxies original 16 kHz PCM plus JPEG and transcript frames', async () => {
    vi.spyOn(providerService, 'getByProviderId').mockReturnValue(
      makeProvider({
        id: 'gemini',
        endpointConfigs: {
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }
        }
      })
    )
    vi.spyOn(modelService, 'getByKey').mockReturnValue(
      makeModel({
        id: createUniqueModelId('gemini', 'live-audio'),
        apiModelId: 'live-audio',
        capabilities: [MODEL_CAPABILITY.REALTIME]
      })
    )
    const emit = vi.fn()
    const session = createRealtimeSession({ ...openai, modelId: createUniqueModelId('gemini', 'live-audio') }, emit)
    const connecting = session.connect()
    await vi.waitFor(() => expect(boundary.sockets[0]?.sent).toHaveLength(1))
    const socket = boundary.sockets[0]
    expect(socket.url).toContain('BidiGenerateContent')
    expect(new Headers(socket.options.headers).get('x-goog-api-key')).toBe(secret)
    socket.receive({ setupComplete: {} })
    await expect(connecting).resolves.toMatchObject({ transport: 'ws', supportsVideo: true })
    session.sendAudio(Uint8Array.of(0, 0))
    session.sendFrame({ sessionId: openai.sessionId, mimeType: 'image/jpeg', data: Uint8Array.of(255, 216, 255) })
    expect(socket.sent.slice(1)).toEqual([
      { realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AAA=' } } },
      { realtimeInput: { video: { mimeType: 'image/jpeg', data: '/9j/' } } }
    ])
    socket.receive({ serverContent: { inputTranscription: { text: 'Hello ' } } })
    socket.receive({ serverContent: { inputTranscription: { text: 'there', finished: true } } })
    expect(emit).toHaveBeenCalledWith({ type: 'user_transcript', text: 'Hello there', final: true })
    socket.receive({ goAway: { timeLeft: '10s' } })
    expect(emit).toHaveBeenCalledWith({ type: 'error', reason: 'operation_failed', recoverable: true })
    await session.close()
  })

  it('waits for the Volcengine binary handshake and keeps its access key in Main', async () => {
    const modelId = createUniqueModelId('volcengine-speech', 'doubao-realtime')
    const provider = makeProvider({
      id: 'volcengine-speech',
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openspeech.bytedance.com' } }
    })
    provider.settings.extraHeaders = { 'X-Api-App-Id': 'app-id' }
    vi.spyOn(providerService, 'getByProviderId').mockReturnValue(provider)
    vi.spyOn(modelService, 'getByKey').mockReturnValue(
      makeModel({ id: modelId, capabilities: [MODEL_CAPABILITY.REALTIME] })
    )
    const session = createRealtimeSession({ ...openai, modelId }, vi.fn())
    const connecting = session.connect()
    await vi.waitFor(() => expect(boundary.sockets[0]?.binarySent).toHaveLength(1))
    const socket = boundary.sockets[0]
    expect(socket.url).toBe('wss://openspeech.bytedance.com/api/v3/realtime/dialogue')
    expect(new Headers(socket.options.headers).get('x-api-access-key')).toBe(secret)
    socket.receive(Buffer.from('1194100000000032000000027b7d', 'hex'))
    expect(socket.binarySent).toHaveLength(2)
    socket.receive(Buffer.from('1194100000000096000000027b7d', 'hex'))
    await expect(connecting).resolves.toEqual({ sessionId: openai.sessionId, transport: 'ws', supportsVideo: false })
    session.sendAudio(Uint8Array.of(1, 2, 3, 4))
    expect(socket.binarySent[2].subarray(-4)).toEqual(Uint8Array.of(1, 2, 3, 4))
    await session.close()
  })

  it('bridges tool results and aborts the delegated completion when the call closes', async () => {
    const complete = Promise.withResolvers<{ text: string }>()
    boundary.generateText.mockResolvedValueOnce({ text: 'Answer' }).mockReturnValueOnce(complete.promise)
    const emit = vi.fn()
    const session = createRealtimeSession(openai, emit)
    const connecting = session.connect(false)
    const socket = await readySocket()
    await connecting
    const tool = {
      type: 'response.function_call_arguments.done',
      name: 'delegate_to_agent',
      arguments: '{"task":"Look up context"}'
    }
    socket.receive({ ...tool, call_id: 'first' })
    await vi.waitFor(() =>
      expect(socket.sent).toContainEqual({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: 'first', output: 'Answer' }
      })
    )
    expect(emit).toHaveBeenCalledWith({ type: 'delegation_started', callId: 'first' })
    expect(emit).toHaveBeenCalledWith({ type: 'delegation_completed', callId: 'first' })
    socket.receive({ ...tool, call_id: 'second' })
    const request = boundary.generateText.mock.calls[1][0]
    expect(request).toMatchObject({ assistantId, prompt: 'Look up context' })
    await session.close()
    expect(request.requestOptions.signal.aborted).toBe(true)
    complete.resolve({ text: 'Late answer' })
    await complete.promise
    expect(socket.sent).not.toContainEqual(
      expect.objectContaining({ item: expect.objectContaining({ call_id: 'second' }) })
    )
  })

  it('persists one text-only assistant message in the original topic', async () => {
    const topic = topicService.create({})
    const unrelated = topicService.create({})
    const session = createRealtimeSession({ ...openai, topicId: topic.id }, vi.fn())
    expect(session.persist({ sessionId: openai.sessionId, turns: [] })).toEqual({})
    const { persistedMessageId } = session.persist({
      sessionId: openai.sessionId,
      durationMs: 61_000,
      usedCamera: true,
      usedScreen: true,
      turns: [
        { id: crypto.randomUUID(), role: 'user', text: '<img src=x>\nHello', timestamp: 1 },
        { id: crypto.randomUUID(), role: 'assistant', text: 'Hi', timestamp: 2, interrupted: true }
      ]
    })
    expect(messageService.getBranchMessages(unrelated.id).items).toHaveLength(0)
    expect(messageService.getBranchMessages(topic.id).items).toHaveLength(1)
    const message = messageService.getById(persistedMessageId!)
    expect(message).toMatchObject({ topicId: topic.id, role: 'assistant', status: 'success' })
    expect(message.data.parts).toEqual([
      { type: 'text', text: expect.stringContaining('<details><summary>Transcript</summary>') }
    ])
    expect(message.searchableText).toContain('Voice call · 1:01 · Audio, Camera, Screen sharing')
    expect(message.searchableText).toContain('&lt;img src=x&gt;<br>Hello')
    expect(message.searchableText).toContain('Assistant (interrupted)')
  })
})
