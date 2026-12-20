# XiuAI provider verification

[Cherry Studio #27169](https://github.com/CherryHQ/cherry-studio/pull/27169) · Regression and desktop UI

| Revision | Git object |
| --- | --- |
| Baseline on main | `cf5e95e778ad85e64a24fc514be0e234f12cf267` |
| Locally tested candidate tree | `fffaf11cb941a48138d63501fe0900306a4f7cc9` |
| Tested PR commit | `f205b4bc43bbb70a4d51f74d66415d8d025cbcee` |

Applying the patch to a clean baseline and resolving the existing PR branch against that baseline produced the same tree. Local tests used Node 26.15.1, pnpm 12.6.0, Vitest 5.1.2 and Oxlint 1.94.0. We installed frozen dependencies without lifecycle scripts, then ran `pnpm run postinstall` for the workspace build.

## What to check

Search for XiuAI in Settings, then compare the provider list and icon in both themes. For routing, change the default protocol or the host on a copy of the preset while retaining a previously discovered model. Confirm the **final SDK request URL** and the saved protocol preference independently. The following tests used synthetic records, simulated catalogs and in-memory transport. They sent no requests to a model service.

## Model Provider visual verification

Captured locally on macOS 26.7 arm64, Electron 45.8.2, en-US, 1280 × 800 CSS pixels at 2×.

The baseline was main `cf5e95e778ad85e64a24fc514be0e234f12cf267`. The candidate was built from that baseline plus the local patch, producing Git tree `fffaf11cb941a48138d63501fe0900306a4f7cc9`. Each run started with a new profile. The Electron host isolated system integrations and blocked external traffic. The repository’s capture tool recorded only the main renderer. Dark images use the recommended #181818 backing.

1. Choose **Set up later**, open **Settings → Model Provider**, and search for **XiuAI**. The baseline returns **No results**. The candidate shows one XiuAI row with the matching logo. Selecting it opens the XiuAI panel with the default API host `https://router-api.xiu.ai/v1` and no key configured.
2. On the candidate, open **Add Provider → More options**. Search for and select XiuAI in the preset picker. The dialog switches to **Add XiuAI instance**. The row menu’s **Add instance** action opens the same preset. Both flows were canceled before saving.
3. In a separate Electron component check, the light and dark marks matched the official SVGs at 18, 20 and 24 CSS pixels at both 1× and 2×. At 1× the circular avatar slightly softened the outer antialiased pixels. The preset control measured 20 CSS pixels. The list used a 26-pixel frame with a 24-pixel interior.

| Theme | Before | After |
| --- | --- | --- |
| Light | ![No XiuAI result in light mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/base-light-focus.png) | ![XiuAI result in light mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/head-light-focus.png) |
| Dark | ![No XiuAI result in dark mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/base-dark-focus.png) | ![XiuAI result in dark mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/head-dark-focus.png) |

| Full window | Before | After |
| --- | --- | --- |
| Light | ![Baseline settings in light mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/base-light.png) | ![XiuAI settings in light mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/head-light.png) |
| Dark | ![Baseline settings in dark mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/base-dark.png) | ![XiuAI settings in dark mode](https://raw.githubusercontent.com/MuduiClaw/cherry-studio/dcc8116df4c2b5c1c3c4873efd9a19545cd7d99e/xiuai-27169-f205b4bc/head-dark.png) |

The desktop test covered the provider search and settings panel in a signed-out profile. Model sync and live inference were not exercised.

## Regression and replay

Run these commands on the candidate. The XiuAI filter selects 30 of the 345 tests in two files. The registry suite includes its source synchronization checks.

```sh
pnpm test:main src/main/ai/provider/__tests__/listModels.test.ts src/main/ai/provider/__tests__/config.test.ts -t XiuAI
pnpm test:provider-registry
pnpm --filter @cherrystudio/provider-registry compat:check
pnpm build:builtin-knowledge:check
```

The four saved-model tests call `listModels`, keep the original model and change the provider. A second listing supplies only a separate comparison record. The tests check the protocol and base URL returned by `resolveEffectiveEndpoint`, verify that the saved preferences are intact and inspect the final SDK URL through `providerToAiSdkConfig` and the registered adapter.

For the first three rows, Chat uses `https://relay.example.org/v1`. The other three protocols use `https://api.example.org`, with `/v1` on Responses. The catalog advertises all four. Save with Chat as the default, then select each alternate default. For the fourth row, start with Messages and Chat on the API origin in that order, keep Chat as default and move only its host to the relay.

| Change | With the previous selection logic | Candidate and restored result |
|---|---|---|
| Select Messages | Relay Chat | `https://api.example.org/v1/messages` |
| Select Responses | Relay Chat | `https://api.example.org/v1/responses` |
| Select Gemini | Relay Chat | `https://api.example.org/v1beta/models/fixture:generateContent` |
| Move Chat alone | API Messages | `https://relay.example.org/v1/chat/completions` |

All four passed, all four failed when the prior selection logic was restored, and all four passed after restoring the candidate. With the old logic, all three protocol switches kept the relay Chat URL and the host move kept the API Messages URL. A same-origin manual selection survives host case, an explicit default port and a different path. A different scheme or non-default port changes the origin. An explicit cross-origin alternative cannot displace a usable same-origin first choice. An invalid effective base stops resolution. The fallback leaves the model's advertised capabilities unchanged.

## Protocol versions

With Gemini as default, advertise just Chat or just Responses on the same origin. Run the two tests named `uses the selected XiuAI` in the filtered suite. Each covers a bare base, a custom prefix, an explicit version and a trailing `#`. Before the fix, Cherry Studio added `/v1beta` to the two unversioned OpenAI routes. Both now use `/v1`, including after a prefix. Existing versions and the opt-out marker keep their meaning. The Messages regression still targets `/v1/messages` and native Gemini still uses `/v1beta`.

An additional in-memory test matrix paired each of the four defaults with each target protocol across eight base suffixes (empty, `/`, `/v1`, `/v1beta/`, `/prefix/v2/`, `/prefix`, `#`, `/explicit/path#`). For each combination, advertise the target alone, check the catalog URL, then exercise automatic and explicitly preferred selection. Add one move of the default host for each default/target pair with only the target declared. All 144 scenarios passed with 272 captured POST targets. Restricting the XiuAI version rule to Messages reproduced six failures on bare, root-slash and unversioned prefix inputs under a Gemini default. Restoring the change passed all 144 again.

## Fault evidence

The contract comes from the configured catalog origin, the model's declared preferences and each SDK's request path. Run the filtered tests above after each isolated change in a disposable copy and restore the files between runs. The complete set passed 30/30 before the mutations and again after restoration. Counts overlap.

| Injected fault | Observable result |
|---|---|
| Revert the endpoint selector, listing filter and URL helper to their pre-fix versions | 15 failed, including all four stale choices |
| Prefer the provider default over a same-origin selection | 10 failed, including manual and explicit choices |
| Allow the caller preference to skip the origin check | 7 failed, including the moved secondary endpoint |
| Skip origin filtering during discovery | 10 failed, including mixed hosts and unconfigured adapters |
| Keep the XiuAI version rule only for Messages | Both Chat and Responses tests failed on the URL |
| Disable the XiuAI version rule | Four failed, including both Messages tests on `/v1beta/messages` |
| Apply the XiuAI rule to an unrelated provider | Its manual selection test failed |

For the registry contract, run `pnpm test:provider-registry packages/provider-registry/src/__tests__/registry.test.ts -t XiuAI`. In a disposable copy, change the XiuAI Messages adapter from `anthropic` to `openai-compatible` in the provider source, regenerate with `pnpm --filter @cherrystudio/provider-registry exec tsx scripts/generate-catalog.ts --write --providers-only`, and rerun. The adapter assertion passed, failed on the changed family and passed after restoring the source and generated files.

## Local checks

- Registry passed 706/706 in 46 files. Frozen schema v5 and the built-in knowledge manifest passed. The provider catalog retained all 70 existing entries in order, including AMD, and added XiuAI. All four icon indexes retained the 178 existing entries. All 18 renderer locale catalogs gained the XiuAI label.
- Focused main, shared and renderer tests passed 994/994 in 13 files. Replay with the following command.

```sh
pnpm exec vitest run src/main/ai/provider/__tests__/config.test.ts src/main/ai/provider/__tests__/listModels.test.ts src/main/ai/provider/__tests__/endpoint.test.ts src/main/ai/utils/__tests__/provider.test.ts src/main/ai/runtime/aiSdk/params/__tests__/buildAgentParams.test.ts src/main/ai/runtime/claudeCode/__tests__/agentSessionWarmup.test.ts src/renderer/pages/settings/ProviderSettings/hooks/__tests__/useProviderModelSync.test.tsx src/renderer/pages/settings/ProviderSettings/utils/__tests__/modelSync.test.ts src/renderer/pages/settings/ProviderSettings/ConnectionSettings/__tests__/ProviderCustomHeaderDrawer.test.tsx src/renderer/components/ModelSelector/__tests__/selection.test.ts src/shared/cliConfig/__tests__/resolvers.test.ts src/shared/utils/__tests__/providerTopology.test.ts src/renderer/services/cliConfig/__tests__/providerMatching.test.ts
```

- `pnpm typecheck`, `pnpm i18n:check` (159,740 entries), `pnpm exec oxlint --deny-warnings` (11,591 files, 226 rules, zero warnings or errors), `pnpm check:case-collisions`, `pnpm docs:check` and `pnpm changeset:check --base cf5e95e778ad85e64a24fc514be0e234f12cf267` passed. Oxfmt checked the 30 matching paths among the 46 changed files.
- Offline provider-only generation and formatting reproduced the provider JSON and system IDs. It also removed two unrelated GLM entries from the generated server-tool list on both main and the candidate. Those unrelated changes are excluded.

## Scope and caveats

- This covers XiuAI discovery and desktop conversations. The tests retain a copy of the first model record and change the provider settings in memory. No database migration, real account or upgrade was exercised.
- A saved manual pin can have the same representation as a discovered preference. Both remain valid on the active origin. A cross-origin pin cannot force a desktop request to the old host. In a separate diagnostic, three assertions explicitly requiring that old destination failed under this rule. The current regression cases check all four resulting URLs without changing the stored records.
- The CLI configuration and OpenClaw sync paths are outside this patch. An exploratory CLI check still found four mixed-host cases where the desktop rule does not apply. We did not change the shared CLI matching behavior.
- A configured endpoint does not guarantee that a particular model accepts the protocol. The tests cover local request construction. Hosted CI, live model access and provider-side behavior require separate verification.
