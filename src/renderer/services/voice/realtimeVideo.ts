type Frame = { mimeType: 'image/jpeg'; data: Uint8Array<ArrayBuffer> }

export function createRealtimeVideo(getByteLimit: () => number, send: (frame: Frame) => void | Promise<void>) {
  const sources = new Map<'camera' | 'screen', HTMLVideoElement>()
  const canvas = document.createElement('canvas')
  let pending = false

  async function sample() {
    const limit = getByteLimit()
    if (!limit) return
    const active = [...sources.values()].filter((video) => video.videoWidth && video.videoHeight)
    const context = canvas.getContext('2d')
    if (!context || !active.length) return
    // Fit both views into one frame to keep the combined uplink at one JPEG per second.
    for (const maxSize of [768, 384, 192]) {
      const sizes = active.map((video) => {
        const scale = Math.min(maxSize / active.length / video.videoWidth, maxSize / video.videoHeight, 1)
        return {
          width: Math.max(1, Math.floor(video.videoWidth * scale)),
          height: Math.max(1, Math.floor(video.videoHeight * scale))
        }
      })
      canvas.width = sizes.reduce((sum, { width }) => sum + width, 0)
      canvas.height = Math.max(...sizes.map(({ height }) => height))
      let x = 0
      active.forEach((video, index) => {
        const { width, height } = sizes[index]
        context.drawImage(video, x, 0, width, height)
        x += width
      })
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.75))
      if (!getByteLimit() || active.some((video) => ![...sources.values()].includes(video))) return
      if (blob && blob.size <= limit) {
        const data = new Uint8Array(await blob.arrayBuffer())
        if (data.length <= getByteLimit() && active.every((video) => [...sources.values()].includes(video))) {
          await send({ mimeType: 'image/jpeg', data })
        }
        return
      }
    }
  }

  const timer = setInterval(() => {
    if (pending || !sources.size) return
    pending = true
    void sample()
      .catch(() => undefined)
      .finally(() => {
        pending = false
      })
  }, 1000)

  function set(kind: 'camera' | 'screen', stream: MediaStream | null) {
    const previous = sources.get(kind)
    if (previous) {
      previous.pause()
      previous.srcObject = null
      sources.delete(kind)
    }
    if (!stream) return
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.srcObject = stream
    sources.set(kind, video)
    void video.play().catch(() => undefined)
  }

  return {
    set,
    close() {
      clearInterval(timer)
      set('camera', null)
      set('screen', null)
      canvas.width = canvas.height = 0
    }
  }
}
