# Agent Note: 基于统一服务商的云端语音与全双工 Realtime 方案

Status: proposed

[English](2026-12-10-cloud-voice-and-realtime.md) | 中文

## 问题

Cherry Studio 本地的语音链路（`VoiceSessionService`、`VoiceStream`、`PcmPlayback`、`PcmCapture`）已支持离线朗读与听写，但尚不支持云端 Batch STT、流式云端 TTS 以及原生全双工 Realtime 对话（#15578、#21662）。同时，`src/main/ai/provider/listModels.ts` 当前过滤了 OpenAI、Gemini 等服务商下的音频、TTS、Whisper 与 Realtime 模型；移动端也面临复用同一套云端语音协议适配器的需求，避免双端重复造轮子。

如果单独在语音模块维护一套平行的服务商凭证体系，或在桌面端与移动端各自维护一份协议代码，将割裂配置体验并增加长期维护成本。

## 提案

### 基于现有服务商直接拉取模型并复用凭证

直接复用桌面端现有的 `Provider` 与 `Model` 体系，不新增平行的语音服务商配置入口或独立凭证库：

- 在 `packages/provider-registry` 与 `src/shared/data/types/model.ts` 中补充 `MODEL_CAPABILITY.REALTIME`。
- 放开 `listModels.ts` 对现有服务商（`openai`、`gemini`、`minimax`、`minimax-global`、`deepseek` 及 OpenAI 兼容服务商）中云端 STT（`AUDIO_TRANSCRIPT`）、TTS（`AUDIO_GENERATION`）和 Realtime（`REALTIME`）模型的拉取与分类，同时保持 `isNonChatModel` / `isGatewayRoutableModel` 守卫，确保语音与实时模型不会混入普通对话选框或 API 网关路由。
- 在现有服务商体系内补充专用服务商预设（`elevenlabs`、`volcengine-speech`），使用户在同一个服务商界面完成密钥、地址和模型管理。
- 长效 API Key 始终留在 Main 进程，仅通过现有 `providerService` 读取。

### 共享包 `@cherrystudio/voice-runtime`

在桌面端 Monorepo 中落地 `packages/voice-runtime`（`@cherrystudio/voice-runtime`），并通过 `.github/workflows/release-packages.yml` 与 Changesets 发布到 npm 供移动端复用：

- 保持零运行时依赖（禁止引入 `react`、`electron`、`node:*`、`Buffer`、`process`，由 `check:boundaries` 强制校验）。
- 使用 `tsdown` 构建 4 个精简导出入口：`./contracts`、`./catalog`、`./discovery`、`./adapters`。
- 收敛支持 7 个精选厂商协议（`openai`、`gemini`、`volcengine`、`minimax`、`elevenlabs`、`deepseek`、`openai-compatible`），覆盖 Batch STT、流式/批量 TTS 与原生全双工 S2S Realtime（OpenAI GA Realtime、Gemini Live、豆包 Realtime），并扩展可选 `sendImageFrame` 与 `supportsVideo` 以支撑 #15578 的多模态视频与屏幕帧输入。

### 接入现有语音基础设施与全双工架构（#15578、#21662）

复用桌面端既有语音边界，不引入新的全局 `*Service` 单例：

- 将云端 Batch STT 与流式/批量 TTS 接入 `src/main/ai/voice/execution.ts`，直接复用 `VoiceSessionService`、`VoiceStream`、`PcmPlayback` 与 `AutoReadService`。
- 为 `VoiceSessionService` 增加互斥的 `realtime` 会话租约，与录音/朗读互斥，并在结束、窗口关闭或电源休眠时完整清理。
- OpenAI Realtime 在 Main 申请短效 `client_secret` 后交由 Renderer `RTCPeerConnection` 直连（失败自动降级至 Main WebSocket PCM 代理）；Gemini Live 与豆包 Realtime 由 Main 代理 WebSocket，复用现有 `PcmCapture`、`VoiceStream` 与 `PcmPlayback`。
- 在 Main 进程将 `delegate_to_agent` 异步桥接到当前 Assistant/Agent，并在通话结束时向所属 Topic 写入可折叠的纯文本转录摘要块（不留存原始音频或视频帧，除非未来显式开启录制设置）。
- 在 Renderer 扩展语音设置页（直接按能力选择本地或已启用服务商下的云端模型、音色拉取与试听、Realtime 偏好及音视频设备）及 Realtime 对话界面（动态波形/光球、双边实时转录、麦克风/摄像头/屏幕共享控制、系统权限前置引导、快捷键与断线恢复）。

## 已考虑的替代方案

- 在 设置 -> 语音 中另建语音服务商凭证页面会与现有模型服务商重复配置且无法直接使用已有拉模型能力；改为直接复用现有服务商体系。
- 在桌面端与移动端分别维护语音适配器会导致协议分叉；改为由桌面端通过现有 npm 流水线统一发布 `@cherrystudio/voice-runtime`。
- 使用流式 STT + LLM + 流式 TTS 级联作为全双工模式延迟更高且打断状态脆弱；桌面端与移动端统一采用原生 S2S 加 `delegate_to_agent` 异步委派。

## 验收标准

- AC1 — `@cherrystudio/voice-runtime` 使用 `tsdown` 构建成功，导出 `./contracts`、`./catalog`、`./discovery` 与 `./adapters`，并通过单元测试、零运行时依赖边界检查与 Changesets 校验 (verification: unit)
- AC2 — 现有桌面端服务商（`openai`、`gemini`、`minimax`、`minimax-global`、`deepseek`、`elevenlabs`、`volcengine-speech` 与 OpenAI 兼容服务商）可正常拉取并分类 `AUDIO_TRANSCRIPT`、`AUDIO_GENERATION` 与 `REALTIME` 模型，且不进入普通对话选框或 API 网关 (verification: unit)
- AC3 — 云端 Batch STT 与流式/批量 TTS 通过 `VoiceSessionService`、`execution.ts`、`VoiceStream` 与 `PcmPlayback` 链路执行，并由 Main 持有服务商凭证 (verification: unit | Electron)
- AC4 — `VoiceSettings` 按能力直接从本地及已启用服务商模型中选择听写、朗读（含音色拉取与试听）与 Realtime 通话模型，不再单独维护语音服务商凭证页 (verification: renderer)
- AC5 — `VoiceSessionService` 强制执行 `realtime` 会话租约互斥，并在停止、窗口关闭与系统休眠中断时完成连接与资源清理 (verification: unit)
- AC6 — 原生 S2S Realtime 支持 OpenAI WebRTC（Main 签发短效令牌并支持 WebSocket 降级）以及 Gemini Live / 豆包 Realtime（Main WebSocket 代理），支持打断清队列、通话中文本插话及可选 JPEG 视频帧发送 (verification: unit | Electron)
- AC7 — `delegate_to_agent` 在 S2S 通话期间可异步委派给当前 Assistant/Agent，通话结束时仅将纯文本转录折叠摘要块写入所属 Topic，不落盘原始音频或视频帧 (verification: unit | Electron)
- AC8 — 桌面端 Realtime 对话界面提供输入框入口、实时波形/光球、双边实时转录、带系统权限前置引导的麦克风/摄像头/屏幕共享控制、设备选择、快捷键与断线重连状态恢复 (verification: renderer | Electron)

## 风险

在 `listModels.ts` 中放开音频与实时模型后，若个别消费者未检查 `isNonChatModel` 或 `endpointImpliedCapability`，可能影响对话模型列表或 API 网关选型。OpenAI WebRTC 短效令牌、跨 macOS/Windows/Linux 的音视频与屏幕录制权限，以及真实设备硬件回声消除均需在 Electron 实机环境补齐运行验证。

## 证据

- **AC1** — voice-runtime 包通过 19 项单元测试、依赖边界检查和以 `voice/spec` 为基线的 Changesets 校验。现有 `dist` 产物的四个公开入口均可导入。
- **AC2–AC3** — 主进程单元测试覆盖模型拉取、API 网关排除规则、基于提供商的云端语音识别和合成选型以及语音执行链路。模型选择器和提供商模型列表的渲染测试覆盖受影响的展示入口。
- **AC4** — 两套 `VoiceSettings` 渲染测试覆盖提供商的语音模型设置，包括实时通话选项。
- **AC5–AC7** — 主进程语音会话及实时对话测试覆盖租约、资源释放、传输连接、任务委派及转录持久化。渲染进程控制器测试覆盖 WebRTC 协商与 WebSocket 降级、断线重连、打断播放、文本和图像传输及通话内麦克风切换。
- **AC8** — 渲染测试覆盖输入框入口的可用条件与通话上下文、实时对话能力提示、双边转录、重连状态、快捷键、设备与屏幕选择、权限引导和挂断清理。

本地验证通过 6 套主进程测试的 276 个用例和 19 套渲染测试的 401 个用例。Web 类型检查、Oxlint、格式和本地化检查均通过。18 种语言的本地化目录各新增 41 个条目。

使用提供商凭证的 Electron 实机通话、操作系统权限弹窗和真实设备回声消除仍待验证。包的导出检查使用了已有构建产物。
