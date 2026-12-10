import { AudioLines } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogTrigger, Tooltip } from '@cherrystudio/ui'
import { RealtimeVoiceModal, type RealtimeVoiceModalProps } from '@renderer/components/voice/RealtimeVoiceModal'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { getProviderDisplayName } from '@renderer/utils/naming'
import { MODEL_CAPABILITY } from '@shared/data/types/model'
import { isRealtimeModel } from '@shared/utils/model'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

export function ComposerRealtimeButton({ topicId, assistantId }: { topicId: string; assistantId?: string }) {
  const { t } = useTranslation()
  const [modelId] = usePreference('feature.voice.realtime.model_id')
  const [voiceId] = usePreference('feature.voice.realtime.voice_id')
  const [outputDeviceId] = usePreference('feature.voice.realtime.output_device_id')
  const [microphoneDeviceId] = usePreference('feature.voice.input.device_id')
  const [delegationEnabled] = usePreference('feature.voice.realtime.delegation_enabled')
  const { models } = useModels({ enabled: true, capability: MODEL_CAPABILITY.REALTIME })
  const { providers } = useProviders({ enabled: true }, { enabled: models.length > 0 })
  const [call, setCall] = useState<Omit<RealtimeVoiceModalProps, 'onClose'>>()

  const enabledProviders = new Map(providers.filter((provider) => provider.isEnabled).map((p) => [p.id, p]))
  const available = models.filter(
    (model) => model.isEnabled && isRealtimeModel(model) && enabledProviders.has(model.providerId)
  )
  const model = available.find((model) => model.id === modelId) ?? available[0]
  const label = t('voice.realtime.start')

  function startCall() {
    if (!model) return
    setCall({
      modelName: model.name,
      providerName: getProviderDisplayName(enabledProviders.get(model.providerId)),
      options: {
        topicId,
        assistantId,
        modelId: model.id,
        voice: model.id === modelId ? voiceId || undefined : undefined,
        outputDeviceId,
        microphoneDeviceId,
        delegationEnabled
      }
    })
  }

  if (!model && !call) return null

  return (
    <Dialog open={!!call} onOpenChange={(open) => (open ? startCall() : setCall(undefined))}>
      {model && (
        <Tooltip content={label}>
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={COMPOSER_SEND_ACCESSORY_BUTTON_CLASS}
              aria-label={label}>
              <AudioLines />
            </Button>
          </DialogTrigger>
        </Tooltip>
      )}
      {call && <RealtimeVoiceModal {...call} onClose={() => setCall(undefined)} />}
    </Dialog>
  )
}
