import { AudioLines, CornerDownLeft, Keyboard, Mic, MicOff, MonitorUp, PhoneOff, Video, VideoOff } from 'lucide-react'
import {
  type ComponentProps,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Alert,
  Badge,
  BarVisualizer,
  Button,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import {
  RealtimeVoiceController,
  type RealtimeVoiceOptions,
  type RealtimeVoiceSnapshot,
  voiceService
} from '@renderer/services/voice'
import type { MediaAccessKind, ScreenCaptureSource, VoiceRealtimeTurn } from '@shared/ai/voice'

import { RealtimeVoiceDevices } from './RealtimeVoiceDevices'

export interface RealtimeVoiceModalProps {
  modelName: string
  providerName: string
  options: RealtimeVoiceOptions
  onClose: () => void
}

type Primer = { kind: MediaAccessKind; denied: boolean }

const PHASE_LABELS = {
  ready: 'voice.realtime.phase.ready',
  connecting: 'voice.realtime.phase.connecting',
  listening: 'voice.realtime.phase.listening',
  thinking: 'voice.realtime.phase.thinking',
  speaking: 'voice.realtime.phase.speaking',
  interrupted: 'voice.realtime.phase.interrupted',
  reconnecting: 'voice.realtime.phase.reconnecting',
  closed: 'voice.realtime.phase.closed',
  error: 'voice.realtime.phase.error'
} as const

const PERMISSION_LABELS = {
  microphone: {
    primer: 'voice.realtime.permission.microphone.primer',
    denied: 'voice.realtime.permission.microphone.denied'
  },
  camera: { primer: 'voice.realtime.permission.camera.primer', denied: 'voice.realtime.permission.camera.denied' },
  screen: { primer: 'voice.realtime.permission.screen.primer', denied: 'voice.realtime.permission.screen.denied' }
} as const

function isPermissionDenied(error: unknown) {
  if (
    error instanceof DOMException &&
    ['NotAllowedError', 'PermissionDeniedError', 'SecurityError'].includes(error.name)
  )
    return true
  return (
    typeof error === 'object' &&
    error !== null &&
    'reason' in error &&
    ['microphone_permission', 'permission_denied', 'denied'].includes(String(error.reason))
  )
}

async function mediaStatus(kind: MediaAccessKind) {
  return (await voiceService.getMediaPermissions().catch(() => undefined))?.[kind] ?? 'unknown'
}

function RealtimeControl({
  label,
  shortcut,
  ...props
}: ComponentProps<typeof Button> & { label: string; shortcut?: string }) {
  return (
    <Tooltip content={shortcut ? `${label} (${shortcut})` : label}>
      <Button type="button" variant="outline" size="icon" aria-label={label} aria-keyshortcuts={shortcut} {...props} />
    </Tooltip>
  )
}

function VideoPreview({ stream, label }: { stream: MediaStream; label: string }) {
  const video = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const element = video.current
    if (!element) return
    element.srcObject = stream
    return () => {
      element.srcObject = null
    }
  }, [stream])

  return (
    <video
      ref={video}
      aria-label={label}
      autoPlay
      muted
      playsInline
      className="aspect-video h-16 rounded-md border border-border bg-background object-contain"
    />
  )
}

function Transcript({ turns, userTranscript, assistantTranscript }: RealtimeVoiceSnapshot) {
  const { t } = useTranslation()
  const feed = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    if (follow.current && feed.current) feed.current.scrollTop = feed.current.scrollHeight
  }, [turns, userTranscript, assistantTranscript])

  function bubble({ role, text, interrupted }: Pick<VoiceRealtimeTurn, 'role' | 'text' | 'interrupted'>, key: string) {
    return (
      <div key={key} className={cn('flex max-w-[88%] flex-col gap-1', role === 'user' ? 'self-end' : 'self-start')}>
        <span className={cn('text-xs text-muted-foreground', role === 'user' && 'text-right')}>
          {t(role === 'user' ? 'voice.realtime.speaker.user' : 'voice.realtime.speaker.assistant')}
          {interrupted && <> · {t('voice.realtime.phase.interrupted')}</>}
        </span>
        <p
          className={cn(
            'rounded-xl px-3 py-2 text-sm break-words whitespace-pre-wrap',
            role === 'user' ? 'bg-accent' : 'bg-background-subtle'
          )}>
          {text}
        </p>
      </div>
    )
  }

  return (
    <div
      ref={feed}
      role="region"
      aria-label={t('voice.realtime.transcript')}
      tabIndex={0}
      onScroll={({ currentTarget }) => {
        follow.current = currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop < 32
      }}
      className="flex min-h-28 flex-1 flex-col gap-3 overflow-y-auto rounded-xl border border-border bg-background p-3 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-hidden">
      {turns.map((turn) => bubble(turn, turn.id))}
      {userTranscript && bubble({ role: 'user', text: userTranscript }, 'user-live')}
      {assistantTranscript && bubble({ role: 'assistant', text: assistantTranscript }, 'assistant-live')}
      {!turns.length && !userTranscript && !assistantTranscript && (
        <span className="m-auto text-center text-sm text-muted-foreground">{t('voice.realtime.transcript_empty')}</span>
      )}
    </div>
  )
}

export function RealtimeVoiceModal({ modelName, providerName, options, onClose }: RealtimeVoiceModalProps) {
  const { t } = useTranslation()
  const [controller] = useState(() => new RealtimeVoiceController())
  const [initialOptions] = useState(options)
  const call = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { phase, supportsVideo, muted, cameraStream, screenStream, pendingDelegations } = call
  const [devices, setDevices] = useState({
    input: options.microphoneDeviceId ?? null,
    output: options.outputDeviceId ?? null
  })
  const [changingDevice, setChangingDevice] = useState(false)
  const [primer, setPrimer] = useState<Primer>()
  const [mediaBusy, setMediaBusy] = useState(false)
  const [actionFailed, setActionFailed] = useState(false)
  const [screenPicker, setScreenPicker] = useState(false)
  const [screens, setScreens] = useState<ScreenCaptureSource[]>()
  const [textOpen, setTextOpen] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [startedAt, setStartedAt] = useState<number>()
  const [elapsed, setElapsed] = useState(0)
  const lifetime = useRef<AbortController>(null)
  const heading = useRef<HTMLHeadingElement>(null)

  const active = phase === 'listening' || phase === 'speaking' || phase === 'thinking' || phase === 'interrupted'
  const canInterrupt = phase === 'speaking' || phase === 'thinking'
  const running = active || phase === 'connecting' || phase === 'reconnecting'

  const beginCall = useEffectEvent(() => {
    void requestMedia('microphone')
  })

  useEffect(() => {
    const scope = new AbortController()
    lifetime.current = scope
    beginCall()
    return () => {
      scope.abort()
      void controller.end().catch(() => toast.error(i18n.t('voice.realtime.end_failed')))
    }
  }, [controller, initialOptions])

  useEffect(() => {
    if (startedAt === undefined || !running) return
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - startedAt) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [startedAt, running])

  async function perform(operation: () => Promise<unknown>, media?: MediaAccessKind) {
    setActionFailed(false)
    try {
      await operation()
      return true
    } catch (error) {
      if (media && isPermissionDenied(error)) setPrimer({ kind: media, denied: true })
      else setActionFailed(true)
      return false
    }
  }

  async function requestMedia(kind: MediaAccessKind, confirmed = false) {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || mediaBusy) return
    setMediaBusy(true)
    setActionFailed(false)
    try {
      const status = await mediaStatus(kind)
      if (signal.aborted) return
      const denied = status === 'denied' || status === 'restricted'
      if (denied || (!confirmed && status !== 'granted')) {
        setPrimer({ kind, denied })
        return
      }
      if (kind === 'screen' && status === 'not-determined') {
        const result = await ipcApi.request('system.mac.request_screen_capture')
        if (signal.aborted) return
        if (result !== 'authorized') {
          setPrimer({ kind, denied: result === 'denied' || result === 'restricted' })
          return
        }
      }
      setPrimer(undefined)
      if (kind === 'microphone') {
        if (running) return
        setElapsed(0)
        setStartedAt(Date.now())
        await controller.start({ ...initialOptions, microphoneDeviceId: devices.input, outputDeviceId: devices.output })
      } else if (kind === 'camera') {
        await controller.setCameraEnabled(true)
      } else {
        setScreens(undefined)
        setScreenPicker(true)
        const sources = await voiceService.listScreenCaptureSources()
        if (signal.aborted) return
        if (!sources.length) {
          const status = await mediaStatus('screen')
          if (signal.aborted) return
          if (status === 'denied' || status === 'restricted') {
            setScreenPicker(false)
            setPrimer({ kind: 'screen', denied: true })
            return
          }
        }
        setScreens(sources)
      }
    } catch (error) {
      if (signal.aborted) return
      if (kind === 'screen') setScreenPicker(false)
      if (isPermissionDenied(error)) setPrimer({ kind, denied: true })
      else setActionFailed(true)
    } finally {
      if (!signal.aborted) setMediaBusy(false)
    }
  }

  async function selectDevice(kind: 'input' | 'output', id: string | null) {
    setChangingDevice(true)
    const apply = () => (kind === 'input' ? controller.setMicrophoneDevice(id) : controller.setOutputDevice(id))
    if (!active || (await perform(apply, kind === 'input' ? 'microphone' : undefined))) {
      setDevices((previous) => ({ ...previous, [kind]: id }))
    }
    setChangingDevice(false)
  }

  function toggleCamera() {
    if (cameraStream) void perform(() => controller.setCameraEnabled(false))
    else void requestMedia('camera')
  }

  function toggleScreen(open: boolean) {
    if (!open) setScreenPicker(false)
    else if (screenStream) void perform(() => controller.setScreenShareSource(null))
    else void requestMedia('screen')
  }

  function interrupt() {
    void perform(() => controller.interrupt())
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (
      event.defaultPrevented ||
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !active
    )
      return
    if (
      !(event.target instanceof HTMLElement) ||
      event.target.closest('input, textarea, select, [contenteditable], [role="combobox"]')
    )
      return
    const key = event.key.toLowerCase()
    if (key === 'm') controller.setMuted(!muted)
    else if (key === ' ' && canInterrupt && !event.target.closest('button, [role="option"]')) interrupt()
    else if (key === 'c' && supportsVideo && !mediaBusy) toggleCamera()
    else if (key === 's' && supportsVideo && !mediaBusy) toggleScreen(!screenPicker)
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!active || !text.trim() || sending) return
    setSending(true)
    if (await perform(() => controller.sendText(text))) setText('')
    setSending(false)
  }

  const elapsedLabel = [Math.floor(elapsed / 60), elapsed % 60].map((value) => String(value).padStart(2, '0')).join(':')
  const displayPhase = phase === 'idle' ? (primer ? 'ready' : 'connecting') : phase
  const analyser = call.outputAnalyser ?? call.inputAnalyser
  const visualizer = (
    <BarVisualizer
      aria-hidden
      analyser={analyser}
      state={phase === 'speaking' || phase === 'listening' ? phase : undefined}
      className="h-14 w-28"
    />
  )

  return (
    <DialogContent
      size="xl"
      showCloseButton={false}
      closeOnOverlayClick={false}
      className="flex h-[min(40rem,calc(100dvh-2rem))] flex-col gap-3 p-4 sm:p-6"
      onOpenAutoFocus={(event) => {
        event.preventDefault()
        heading.current?.focus()
      }}
      onKeyDown={handleKeyDown}>
      <DialogHeader className="flex-row flex-wrap items-start justify-between gap-3 text-left">
        <div className="min-w-0 space-y-1">
          <DialogTitle tabIndex={-1} ref={heading}>
            {t('settings.voice.realtime.title')}
          </DialogTitle>
          <DialogDescription className="break-words">
            {modelName} · {providerName}
          </DialogDescription>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            role="status"
            className={phase === 'error' ? 'bg-error-subtle text-error-subtle-foreground' : undefined}>
            {t(PHASE_LABELS[displayPhase])}
          </Badge>
          <span role="timer" className="text-xs text-muted-foreground tabular-nums">
            {elapsedLabel}
          </span>
          <RealtimeVoiceDevices
            input={devices.input}
            output={devices.output}
            disabled={changingDevice || mediaBusy || phase === 'connecting' || phase === 'reconnecting'}
            onSelect={(kind, id) => void selectDevice(kind, id)}
          />
        </div>
      </DialogHeader>
      {phase === 'reconnecting' && <Alert role="status" type="info" message={t('voice.realtime.reconnecting')} />}
      {(actionFailed || (call.error && !primer)) && (
        <Alert role="alert" type="error" message={t('settings.voice.status.operation_failed')} />
      )}
      {primer && (
        <Alert
          role="status"
          type={primer.denied ? 'warning' : 'info'}
          message={t(PERMISSION_LABELS[primer.kind][primer.denied ? 'denied' : 'primer'])}
          description={
            <div className="mt-2 flex flex-wrap gap-2">
              {primer.denied && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void perform(() => voiceService.openMediaSettings(primer.kind))}>
                  {t('settings.screenshot.permission.open_settings')}
                </Button>
              )}
              <Button
                size="sm"
                variant={primer.denied ? 'ghost' : 'outline'}
                disabled={mediaBusy}
                onClick={() => void requestMedia(primer.kind, !primer.denied)}>
                {t(primer.denied ? 'common.retry' : 'voice.realtime.permission.continue')}
              </Button>
              {primer.kind !== 'microphone' && (
                <Button size="sm" variant="ghost" onClick={() => setPrimer(undefined)}>
                  {t('common.cancel')}
                </Button>
              )}
            </div>
          }
        />
      )}
      <div className="min-h-0 space-y-3 overflow-y-auto">
        <div className="relative flex min-h-24 flex-wrap items-center justify-center gap-3">
          {canInterrupt ? (
            <Tooltip content={t('voice.realtime.interrupt')}>
              <Button
                type="button"
                variant="outline"
                aria-label={t('voice.realtime.interrupt')}
                onClick={interrupt}
                className="h-20 rounded-full bg-background-subtle px-6">
                {visualizer}
              </Button>
            </Tooltip>
          ) : (
            <div className="flex h-20 items-center rounded-full border border-border bg-background-subtle px-6">
              {analyser ? visualizer : <AudioLines aria-hidden className="mx-11 size-6 text-muted-foreground" />}
            </div>
          )}
          {pendingDelegations.length > 0 && (
            <Badge role="status" className="absolute end-0 top-0 bg-info-subtle text-info-subtle-foreground">
              {t('voice.realtime.delegating')}
            </Badge>
          )}
        </div>
        {(cameraStream || screenStream) && (
          <div className="flex flex-wrap justify-center gap-2">
            {cameraStream && <VideoPreview stream={cameraStream} label={t('voice.realtime.camera_preview')} />}
            {screenStream && <VideoPreview stream={screenStream} label={t('voice.realtime.screen_preview')} />}
          </div>
        )}
      </div>
      <Transcript {...call} />
      {textOpen && (
        <form onSubmit={(event) => void send(event)} className="flex gap-2">
          <Input
            autoFocus
            aria-label={t('voice.realtime.text')}
            placeholder={t('voice.realtime.text')}
            value={text}
            maxLength={10_000}
            readOnly={sending}
            onChange={(event) => setText(event.target.value)}
          />
          <Button disabled={!active || !text.trim() || sending} type="submit" size="sm">
            <CornerDownLeft />
            {t('chat.input.send')}
          </Button>
        </form>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <RealtimeControl
            label={t(muted ? 'voice.realtime.unmute' : 'voice.realtime.mute')}
            shortcut="M"
            aria-pressed={muted}
            disabled={!running}
            onClick={() => controller.setMuted(!muted)}>
            {muted ? <MicOff /> : <Mic />}
          </RealtimeControl>
          <RealtimeControl
            label={t('voice.realtime.interrupt')}
            shortcut="Space"
            disabled={!canInterrupt}
            onClick={interrupt}>
            <AudioLines />
          </RealtimeControl>
          {supportsVideo && (
            <>
              <RealtimeControl
                label={t(cameraStream ? 'voice.realtime.camera_off' : 'voice.realtime.camera_on')}
                shortcut="C"
                aria-pressed={!!cameraStream}
                disabled={!active || mediaBusy}
                onClick={toggleCamera}>
                {cameraStream ? <VideoOff /> : <Video />}
              </RealtimeControl>
              <Popover open={screenPicker} onOpenChange={toggleScreen}>
                <PopoverTrigger asChild>
                  <RealtimeControl
                    label={t(screenStream ? 'voice.realtime.screen_off' : 'voice.realtime.screen_on')}
                    shortcut="S"
                    aria-pressed={!!screenStream}
                    disabled={!active || mediaBusy}>
                    <MonitorUp />
                  </RealtimeControl>
                </PopoverTrigger>
                <PopoverContent
                  aria-label={t('voice.realtime.screen_picker')}
                  align="start"
                  side="top"
                  className="max-h-[min(18rem,var(--radix-popover-content-available-height))] overflow-y-auto p-2">
                  {!screens ? (
                    <p role="status" className="p-2 text-sm">
                      {t('common.loading')}
                    </p>
                  ) : !screens.length ? (
                    <p role="status" className="p-2 text-sm">
                      {t('voice.realtime.screen_empty')}
                    </p>
                  ) : (
                    screens.map((source) => (
                      <Button
                        key={source.id}
                        type="button"
                        variant="ghost"
                        className="h-auto w-full justify-start gap-2 px-2 py-1.5"
                        onClick={() => {
                          setScreenPicker(false)
                          void perform(() => controller.setScreenShareSource(source.id), 'screen')
                        }}>
                        {source.thumbnailDataUrl && (
                          <img
                            alt=""
                            src={source.thumbnailDataUrl}
                            className="aspect-video w-16 rounded-sm bg-background-subtle object-contain"
                          />
                        )}
                        <span className="min-w-0 truncate">{source.name}</span>
                      </Button>
                    ))
                  )}
                </PopoverContent>
              </Popover>
            </>
          )}
          <RealtimeControl
            label={t('voice.realtime.text')}
            aria-expanded={textOpen}
            onClick={() => setTextOpen(!textOpen)}>
            <Keyboard />
          </RealtimeControl>
        </div>
        <Button type="button" variant="destructive" onClick={onClose}>
          <PhoneOff />
          {t('voice.realtime.end')}
        </Button>
      </div>
    </DialogContent>
  )
}
