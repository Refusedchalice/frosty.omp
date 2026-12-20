# Developing `frosty.omp` (`v0.8.0`)

`frosty.omp` (`v0.8.0`) is a full 1:1 MIT-licensed fork of [`oh-my-pi`](https://github.com/can1357/oh-my-pi) (`19.8.4`)
running directly from TypeScript source via Bun — **every edit under `packages/`
takes effect immediately the next time you run `frosty.omp`**, with zero rebuild step.

Your earlier minimal learning scaffold was preserved untouched in [`legacy-scaffold/`](./legacy-scaffold/).

## Built-In `frosty.omp` Enhancements

### 1. Built-In Persistent Mode (`packages/coding-agent/src/persistent-mode/`)
Bundled directly from [`MiaAI-Lab/omp-persistent-mode`](https://github.com/MiaAI-Lab/omp-persistent-mode) (MIT):
- **Autonomous multi-round loops** driven via `session_stop` until verified (`persistent_finish`), handed back (`persistent_stop`), paused, or out of budget.
- **Parallel read-only specialists & independent review** (`persistent_team`), locked strictly to `read`, `grep`, `glob` with defense-in-depth `tool_call` guards.
- **Interruptible waits** (`persistent_wait`) for builds/CI/external jobs without burning model turns.
- **Restart-safe persistence**: active runs restore as `paused (restarted)` on resume so autonomous rounds never run silently.
- **Slash command:**
  ```text
  /persistent status
  /persistent start [--rounds N] [--minutes M] [--agents K] <objective>
  /persistent pause [reason]
  /persistent resume
  /persistent stop [reason]
  ```
- **Settings/Env:** `OMP_PERSISTENT_MAX_ROUNDS`, `OMP_PERSISTENT_MAX_MINUTES`, `OMP_PERSISTENT_MAX_CONSECUTIVE_ERRORS`, `OMP_PERSISTENT_MAX_PARALLEL_AGENTS`, `OMP_PERSISTENT_TEAM_MODEL` (`inherit` or `provider/model`).

### 2. Community-Driven QoL & Token Guardrails (`packages/coding-agent/src/frosty/`)
Built to address the most common pain points reported by regular `omp` users:
- **No silent AFK quota drain (`recap.enabled`):** Upstream OMP defaults `recap.enabled` to `true`, silently firing background LLM recaps after 4 minutes idle. `frosty.omp` defaults `recap.enabled` to `false` unless you explicitly enable it in `~/.omp/agent/config.yml`.
- **Lean Mode (`/lean` or `FROSTY_LEAN=1`):** Trims the batteries-included tool surface down to the minimalist 6-tool Pi core (`read`, `write`, `edit`, `bash`, `grep`, `glob` — automatically preserving `persistent_*` during an active persistent run). Great for saving 30%+ prompt/schema tokens and keeping local/mid-sized models (like Qwen 35B) focused.
  ```text
  /lean on                  # switch to 6 core tools
  /lean on +lsp +web_search # core tools + specific extras
  /lean off                 # restore full OMP toolset
  /lean status
  ```
- **Per-Session Cost & Token Circuit Breaker (`/budget`):** Syncs USD caps directly into OMP's native `CostGate` (covering subagents, judges, and auto-repair) AND adds **token caps** (critical for flat-rate 5-hour quota plans and local models), automatically pausing `persistent-mode` with `budget-limit` when hit:
  ```text
  /budget set --warn-cost 2 --max-cost 5 --max-tokens 250k
  /budget status
  /budget override          # allow 1 extra turn past a tripped cap
  /budget clear
  ```
  Env defaults: `FROSTY_WARN_COST`, `FROSTY_MAX_COST`, `FROSTY_WARN_TOKENS`, `FROSTY_MAX_TOKENS`.
- **Spend, Cache & Silent-LLM Audit (`/spend` & `/frosty`):**
  ```text
  /spend                    # tokens, USD, prompt cache hit rate %, + audit of active background LLM settings
  /frosty eco               # one-command lean mode + idle recap off
  /frosty full              # restore full OMP toolset
  /frosty help
  ```

### 3. Upstream `oh-my-pi` Bug Fixes Included in `v0.8.0`
Every fix lives in its own atomic, cherry-pickable commit referencing the upstream [`can1357/oh-my-pi`](https://github.com/can1357/oh-my-pi) issue and reporter, with regression tests in `packages/coding-agent/test/frosty/upstream-fixes.test.ts`, `packages/ai/test/`, `packages/browser-relay/test/`, `packages/catalog/test/`, `packages/coding-agent/test/`, `packages/tui/test/`, and `packages/utils/test/`:

| Upstream Issue | Reported By | Summary & Root Cause Fixed | Files |
|---|---|---|---|
| [`#9569`](https://github.com/can1357/oh-my-pi/issues/9569) | `@lucaregini` | **OpenRouter `402` credit-cap error when low-balance account cannot afford default `max_tokens`:** Added `resolveOpenRouterAffordableMaxTokens()` to parse OpenRouter's stated affordable token ceiling and retry once with that cap across both Chat Completions and Responses transports (refusing retries on zero balance or non-smaller caps). | `packages/ai/src/providers/{openai-shared,openai-completions,openai-responses}.ts` |
| [`#22021`](https://github.com/can1357/oh-my-pi/issues/22021) | `@pwn2ooown` | **`openai-completions`: Responses-style nested `reasoning` object triggers HTTP 422 on OpenAI-compatible endpoints:** Gated nested `reasoning: { effort }` on `reasoning.dialect === "openrouter"` and skipped off-switch capability probing for mandatory-reasoning models so OpenAI-dialect endpoints keep sending top-level `reasoning_effort`. | `packages/ai/src/providers/openai-shared.ts`, `packages/ai/src/thinking-probe.ts` |
| [`#22223`](https://github.com/can1357/oh-my-pi/issues/22223) | `@Achitokun14` | **Devin provider `Expected Uint8Array` after JSON round-trip:** `requireBytes()` now recovers JSON-serialized `Uint8Array` shapes (`{}`, dense index maps, `{ type: "Buffer", data: [...] }`, `number[]`, `ArrayBufferView`) while still rejecting invalid inputs. | `packages/catalog/src/discovery/protobuf.ts` |
| [`#22541`](https://github.com/can1357/oh-my-pi/issues/22541) | `@harunonsystem` | **Unhandled `AbortError` rejection kills session:** Fire-and-forget `session.subscribe` dispatch now catches rejected promises, logging `AbortError` at debug and unexpected errors at warn instead of crashing via `unhandledRejection`. | `packages/coding-agent/src/modes/controllers/event-controller.ts` |
| [`#22690`](https://github.com/can1357/oh-my-pi/issues/22690) | `@Khang5687` | **RPC mode exits with code 1 (`spool limit exceeded`) on a single large (~21 MB) tool result even when host reads stdout at full speed:** Replaced the immediate throw in `RpcOutputWriter.#append` when `#unread > #maxSpoolBytes` with a no-progress stall deadline that refreshes on completed writes and clears once drained below budget. | `packages/coding-agent/src/modes/rpc/rpc-output.ts`, `docs/rpc.md` |
| [`#22777`](https://github.com/can1357/oh-my-pi/issues/22777) | `@kouhe3` | **TUI background jobs sheet renders borderless and vertically centered in fullscreen mode:** Wrapped `omp.jobs.sheet` rows in a titled `boxRows()` rounded frame matching other terminal sheets and set `term.anchor: "bottom"` while leaving Tern native overlay attributes unchanged. | `packages/coding-agent/src/ui/styles/pickers/jobs.ts`, `ui/overlays/pickers/jobs-panel.tsx` |
| [`#22790`](https://github.com/can1357/oh-my-pi/issues/22790) | `@cuipengfei` | **`antigravity-cli`: `restore` rejects all checkpoints after `/shake` or tool-result pruning, and live `holds()` breaks on `toolCallArg`/`toolExchange` shake:** Taught `holds()`/`matchesParts()` to recognize shaken `toolCallArg` placeholders (`matchesShakenValueText`) and `toolExchange` collapsed stub pairs, and persisted per-message `LedgerEntry[]` with checkpoint records (falling back to `.ledger` `turnDigest` entries) so `restore` validates locally elided prefixes instead of forcing oversized `fresh` replays. | `packages/utils/src/shake-text.ts`, `packages/ai/src/providers/antigravity-cli/{reconcile,conversation-store,host}.ts` |
| [`#22791`](https://github.com/can1357/oh-my-pi/issues/22791) | `@cuipengfei` | **`antigravity-cli`: TTSR abort and pre-send `replayPrompt` limit errors call `#fail()`, wiping live ledger and killing healthy ACP process:** Gracefully cancels the active ACP turn and commits the delivered transcript prefix on caller/TTSR aborts (tearing down only on cancel failure), snapshots `step.messages`, and validates `replayPrompt()` before abandoning the live turn or touching `#process`/`#ledger`. | `packages/ai/src/providers/antigravity-cli/host.ts` |
| [`#22803`](https://github.com/can1357/oh-my-pi/issues/22803) | `@LancyCelestia` | **Changing `thinking.efforts` in `models.yml` does not invalidate learned thinking capability cache:** Added `enableCoversModelLadder()` so stale cached enable probes that omitted newly declared effort tiers are invalidated in `withThinkingCapability()` and re-probed in `learnEnable()` while keeping genuine rejections narrowed. | `packages/catalog/src/thinking-capability.ts`, `packages/ai/src/thinking-probe.ts` |
| [`#22807`](https://github.com/can1357/oh-my-pi/issues/22807) | `@yhn112` | **`omp read` deletes a standalone SQLite WAL when `-shm` is missing:** Detects standalone WAL snapshots (`-wal` present, `-shm` absent) in `openSqliteReader()` and opens a private scratch copy cleaned up on `close()`/`[Symbol.dispose]()`, leaving the original database and WAL byte-for-byte unchanged even when altered/awaiting recovery. | `packages/utils/src/sqlite.ts` |
| [`#22860`](https://github.com/can1357/oh-my-pi/issues/22860) | `@vip0351` | **ACP `session/fork` fails with `SessionLockError` when source has `eval` history and is open in another process:** Copies the source read-only first via `SessionManager.forkFrom(..., { trigger: "fork", repairInterruptedTail: true })` (matching `omp --fork`), then calls `session.switchSession(forkPath)` so `eval-state-context` and `session_exit` only write to the fork file, cleaning up the fork file on failure. | `packages/coding-agent/src/modes/acp/acp-agent.ts` |
| [`#22861`](https://github.com/can1357/oh-my-pi/issues/22861) | `@bannert1337` | **`/skill:` card renders below reply because optimistic reconcile skips pending-reply reposition:** Calls `#closeOpenWait()` and `#repositionPendingReply()` right after `ctx.reconcileOptimisticSkillMessage(event.message)` so the pending reply remounts below the canonical `/skill:` card. | `packages/coding-agent/src/modes/controllers/event-controller.ts` |
| [`#22876`](https://github.com/can1357/oh-my-pi/issues/22876) | `@johnwarden` | **Notification-only extension wakes cannot complete silently (empty/thinking-only stop retries):** Carries `acceptTerminalEmptyStop` through extension/hook `sendMessage()`, idle `triggerTurn`, and queued `followUp`/`nextTurn` drains, honoring it in both empty-stop and signed-thinking-only recovery while preserving displayed notification cards and keeping normal retries for active human tasks and mixed batches. | `packages/coding-agent/src/session/{agent-session,turn-recovery}.ts`, `extensibility/{extensions,hooks}/{types,loader}.ts` |
| [`#22888`](https://github.com/can1357/oh-my-pi/issues/22888) | `@mort-sh` | **`learn`: blank strict-mode `skill` placeholder fails lesson-only calls (`Invalid skill name ""`):** `normalizeOptionalSkill()` treats an all-blank `skill` payload (`name`, `description`, `body` all whitespace/empty) as absent in both `LearnTool.approval` and `LearnTool.execute`, while still validating any partially populated skill payload. | `packages/coding-agent/src/tools/learn.ts` |
| [`#22893`](https://github.com/can1357/oh-my-pi/issues/22893) | `@TechArtistG` | **`eval commit` commits text-only edits of executable files as `100644`, ignoring `core.fileMode=false`:** Reads `core.fileMode` in `createDraft()` and preserves HEAD's regular file mode (or an explicitly staged index mode from `git update-index --chmod`) when `core.fileMode` is false instead of trusting worktree exec bits. | `packages/coding-agent/src/commit/selective/draft.ts` |
| [`#22900`](https://github.com/can1357/oh-my-pi/issues/22900) | `@thebtf` | **Responses replay repeats HTTP 400 (`arguments: string too long`) on valid JSON with oversized whitespace:** Added `compactOversizedJsonArguments()` to strip insignificant JSON whitespace only when valid `function_call.arguments` exceed Responses' 1,048,576-char limit across both live storage and persisted-session replay. | `packages/ai/src/utils/tool-call-arguments.ts`, `packages/ai/src/utils.ts` |
| [`#22911`](https://github.com/can1357/oh-my-pi/issues/22911) | `@nextor2k` | **Background job completion/cancellation notice leaks redirected file when stdout/stderr empty:** Added `terminalNoticeOutputSource()` excluding `kind === "file"` sinks and wired `shellJobController` completion/cancellation notices to read only stream/pipe output, keeping `wait` polling's file-tail support intact. | `packages/coding-agent/src/async/job-output.ts`, `exec/shell-job-controller.ts` |
| [`#22923`](https://github.com/can1357/oh-my-pi/issues/22923) | `@jefgen` | **With `core.symlinks=false`, `eval commit` turns an edited symlink into a regular file (`120000 => 100644`):** Reads `core.symlinks` in `createDraft()` and preserves mode `120000` (and literal target bytes) when `core.symlinks` is false and HEAD holds a symlink checked out as a regular file, unless the index explicitly staged a regular file replacement. | `packages/coding-agent/src/commit/selective/draft.ts` |
| [`#22924`](https://github.com/can1357/oh-my-pi/issues/22924) | `@dmyyy` | **OSC 7501 status cleared by OSC 133 under Zellij:** `syncPromptZones()` treats `ZELLIJ` panes as OSC 7501-capable even when the multiplexer skips startup probing, avoiding OSC 133 marks that clear `working`/`blocked` status. | `packages/coding-agent/src/utils/run-status.ts` |
| [`#22932`](https://github.com/can1357/oh-my-pi/issues/22932) | `@turygo` | **Idle sleep inhibited while waiting for user dialogs:** Releases `PowerAssertion` whenever the session is blocked on `ask`, permission approvals, plan review, or interactive prompts, and re-acquires it once answered. | `packages/coding-agent/src/utils/run-status.ts`, `packages/coding-agent/src/session/agent-session.ts` |
| [`#22949`](https://github.com/can1357/oh-my-pi/issues/22949) | `@DearTang` | **RPC/ACP `/mcp reload` is a no-op and `/mcp enable\|disable` only writes config:** Reuses `reconnectMCPServers()` on `/mcp reload` (reloading on-disk settings/overlays including `disabledExtensions` `mcp:<name>` entries) and `applyMcpToggleRuntime()` on `/mcp enable\|disable` whenever a live `MCPManager` is present, refreshing session tools and commands without a restart. | `packages/coding-agent/src/slash-commands/helpers/mcp.ts`, `mcp/{config,manager}.ts` |
| [`#22960`](https://github.com/can1357/oh-my-pi/issues/22960) | `@GratefulDave` | **`/prewalk restart` autocompletes model roles as file paths:** Added `/prewalk` argument completions for `restart`/`off` and configured model roles (`@plan`, `@smol`, bare roles, preserving `:effort` suffixes). | `packages/coding-agent/src/slash-commands/builtin-completions.ts`, `builtin-registry.ts` |
| [`#22974`](https://github.com/can1357/oh-my-pi/issues/22974) | `@mttzzz` | **RPC `dictation_stop` fails and drops transcript on speech-engine advisories:** Added optional `showAdvisory?` on `SttCallbacks` (defaulting to `showWarning` in TUI) for non-fatal model/local/device fallbacks, which `RpcDictation` handles as non-fatal so the captured transcript still lands cleanly. | `packages/coding-agent/src/stt/stt-controller.ts`, `modes/rpc/rpc-dictation.ts` |
| [`#22975`](https://github.com/can1357/oh-my-pi/issues/22975) | `@mttzzz` | **`/session info` prints `Title: undefined` for unnamed sessions in RPC and ACP modes:** Omits the `Title:` row in the shared `/session info` text handler while `session.sessionName` is unset (covering RPC, ACP, and focused-subagent panels). | `packages/coding-agent/src/slash-commands/builtin-session.ts` |
| [`#22976`](https://github.com/can1357/oh-my-pi/issues/22976) | `@mttzzz` | **Table charts size non-ASCII letters at a flat `0.7 em`:** Replaces the ASCII-only table in `measure()` with a verified DejaVu Sans 2.37 advance table covering `U+0020–U+04FF` (Latin-1, Latin Extended, Greek, Cyrillic; raised to Bold / `SEMIBOLD_WIDTH` where needed), stopping early wrapping/clipping on lowercase names and bar overlaps on wide/uppercase labels. | `packages/coding-agent/src/auto-graph/chart-svg.ts` |
| [`#22977`](https://github.com/can1357/oh-my-pi/issues/22977) | `@mttzzz` | **RPC `dictation_start` right after `ready` replaces a discovery-only dictation model:** `STTController.#startWith` waits (abortably via `dictation_stop`) for in-flight background model discovery when an explicit `modelRoles.dictation` selector hasn't resolved yet (or offline mode has no candidate), avoiding spurious fallback/preflight of the built-in local model. | `packages/coding-agent/src/stt/stt-controller.ts` |
| [`#22980`](https://github.com/can1357/oh-my-pi/issues/22980) | `@mttzzz` | **Leftover scan reports and kills a bash service's double-forked helper:** Stamps a stable service identity suffix onto `OMP_BASH_SESSION` in `startService()` (`sessionId@pid#serviceTag`) and excludes processes carrying active daemon service tags in `LeftoverProcessTracker` and `listLeftoverProcesses()`, sparing live service helpers while still catching orphans once a service stops. | `packages/coding-agent/src/exec/session-processes.ts`, `launch/services.ts`, `session/leftover-processes.ts` |
| [`#22990`](https://github.com/can1357/oh-my-pi/issues/22990) | `@sle417` | **Windows Herdr in-band resize settle timer reverts `omp` to startup width:** Records the latest size delivered by the native Windows console reader and prefers it over frozen `stdout.columns`/`rows` in `#ptySize()`, so Herdr settles on the real pane size while peek reports still snap back cleanly. | `packages/tui/src/driver/process/terminal-input.ts` |
| [`#22997`](https://github.com/can1357/oh-my-pi/issues/22997) | `@mttzzz` | **Local memory extracts a session still being written:** `runPhase1` now re-stats candidate session files before `claimStage1Jobs` so cross-project startups respect `memories.minRolloutIdleHours` on resumed sessions and stamp extractions with the latest write time. | `packages/coding-agent/src/memories/{index,storage}.ts` |
| [`#23001`](https://github.com/can1357/oh-my-pi/issues/23001) | `@jarek083` | **Idle fullscreen composer emits terminal control sequences on tmux window switch (`window_activity_flag=1`):** Tracks `#altCursorRow`/`#altCursorCol` in `FrameWriter` so unchanged fullscreen frames emit zero bytes, and skips unnecessary `requestRender()` calls in `TermBackend.#onInput` on terminal focus events. | `packages/tui/src/driver/output/writer.ts`, `packages/tui/src/term/backend.ts` |
| [`#23032`](https://github.com/can1357/oh-my-pi/issues/23032) | `@faramirezs` | **`opencode-go` selects expired stored API key and serves stale model catalog despite valid sibling:** Recognizes OpenCode Go `401 api_key_expired`, disables only the matching literal stored key (never `!command`/env refs or runtime overrides) across usage/rotation/discovery, and rechecks the pool during `omp models refresh` to load the valid sibling's catalog. | `packages/ai/src/{error/auth-classify,usage/opencode-go,auth/{pool,usage,rotation},auth-storage}.ts`, `packages/coding-agent/src/config/model-registry.ts` |
| [`#23035`](https://github.com/can1357/oh-my-pi/issues/23035) | `@realkaishady` | **`omp plugin features` reports installed MCP-only marketplace plugins as not found:** Falls back to `.claude-plugin/plugin.json` / `.mcp.json` (and marketplace registry lookup) when a marketplace plugin has no `package.json`, returning an empty feature list instead of `"not found"`. | `packages/coding-agent/src/extensibility/plugins/manager.ts`, `cli/plugin-cli.ts` |
| [`#23058`](https://github.com/can1357/oh-my-pi/issues/23058) | `@juscyllan` | **RPC: MCP refresh silently removes host tools accepted by `set_host_tools` with `mcp__` prefix:** Rejects `mcp__`-prefixed tool names in `SessionTools.#applyRpcHostToolRefresh` before mutating the registry, preserving existing host tools. | `packages/coding-agent/src/session/session-tools.ts` |
| [`#23082`](https://github.com/can1357/oh-my-pi/issues/23082) | `@IllusiveBull` | **RPC: live `bash` progress frames carry unbounded 8 MiB `ShellTrace` every 80 ms and trip spool limit:** Added `boundLiveWireShellTrace()` (32 KiB history / 256 KiB trace cap) on RPC `tool_execution_update` frames, stripped live traces on backgrounded jobs, and stopped 80 ms trace-only progress spam after backgrounding. | `packages/coding-agent/src/tools/{shell-viz,bash}.ts`, `modes/rpc/rpc-session-events.ts` |
| [`#23096`](https://github.com/can1357/oh-my-pi/issues/23096) | `@BlackInvestigator` | **Mistral: thinking-loop continuation creates two `ThinkChunk`s causing HTTP 400:** Merges all non-empty assistant thinking blocks into one leading Mistral `ThinkChunk` (with one `TextChunk` per internal block) followed by text parts. | `packages/ai/src/providers/openai-completions.ts` |
| [`#23116`](https://github.com/can1357/oh-my-pi/issues/23116) | `@ghjcfrt` | **Chrome extension `onDeterminingFilename` conflicts with IDM:** Registers `chrome.downloads.onDeterminingFilename` dynamically only while an OMP-initiated download is actively claiming or naming a file (with safety expiry cleanup) and unregisters it immediately when idle so IDM and other download managers work uninterrupted. | `packages/browser-relay/extension/worker/relay-events.ts` |
| [`#23117`](https://github.com/can1357/oh-my-pi/issues/23117) | `@Cuchulain` | **Kitty keyboard flags (`5`) leaked on exit in iTerm2 3.7.9:** When initial reported flags are `0`, exit emits `\x1b[<u\x1b[=0;1u` so flags reset cleanly even if iTerm2 emptied its stack on `OSC 133;A` or `switchScreen(false)`. | `packages/tui/src/driver/process/terminal-input.ts` |
| [`#23128`](https://github.com/can1357/oh-my-pi/issues/23128) | `@VladAdGad` | **`agents`/`claude` project walks load `~/.agents`/`~/.claude` when `$HOME` is a symlink:** Added shared `getProjectWalkDirs()` using `normalizePathForComparison` so symlinked `$HOME` is recognized, skipped, and stops the upward walk. | `packages/coding-agent/src/discovery/helpers.ts`, `agents.ts`, `claude.ts` |
| [`#23139`](https://github.com/can1357/oh-my-pi/issues/23139) | `@Sylonin` | **`/extensions` names plugin modules after `src/index.ts`, colliding toggle IDs:** Package-lane modules now take `omp.name` ?? `package.json` `name` (plus `/<entry>` when a package declares multiple extensions), surface `omp.description`, and gate toggles per-package instead of collapsing every `./src/index.ts` plugin into `extension-module:src`. | `packages/coding-agent/src/extensibility/extensions/{directory-resolution,loader}.ts`, `capability/extension-module.ts`, `modes/components/extensions/state-manager.ts` |
| [`#23180`](https://github.com/can1357/oh-my-pi/issues/23180) | `@rpodgorny` | **`llama.cpp`: `--thinking off` on local Qwen4 still thinks:** Scoped `thinking-requires-effort #true` to `>=3.8 <4`, explicitly set `thinking-requires-effort #false` on `>=4`, and mirrored `enable_thinking: false` into `chat_template_kwargs` so `llama-server` honors `--thinking off` while keeping enabled efforts untouched. | `packages/catalog/src/compat/rules/providers/llama.cpp.kdl`, `rules.json`, `packages/ai/src/providers/openai-shared.ts` |
| [`#23192`](https://github.com/can1357/oh-my-pi/issues/23192) | `@TobiasDV` | **Explicit `/session pin` lost after `/clear` or an idle hour:** Records `explicit: true` on `credential_pin` entries, restores explicit pins without dropping to automatic on cold resume, carries explicit pins across `/clear` and `/fresh` provider-session-id rotations, and downgrades back to automatic on `/session unpin`. | `packages/ai/src/auth/{affinity,types}.ts`, `packages/coding-agent/src/session/{agent-session,credential-pin,session-entries,session-manager}.ts`, `thread/services/auth-protocol.ts` |
| [`#23205`](https://github.com/can1357/oh-my-pi/issues/23205) | `@clssck` | **User `!` commands and RPC `bash` truncate output without a recovery artifact:** Passes a session-target-bound `allocateArtifact` callback into `executeBashCommand` inside `BashRunner`, keeping inline outputs clean while writing full `local://<id>.log` artifacts (and exposing `artifactId`) on overflow. | `packages/coding-agent/src/session/bash-runner.ts` |
| [`#23263`](https://github.com/can1357/oh-my-pi/issues/23263) | `@Rinai-R` | **Cold-resume shake fires seconds after long turns and busts caches for <1% savings:** Tracks completed-turn reply settle time (`message_end`) to prevent false cold-resume triggers within 60s of long turns, and enforces a 10% `minTokensFreed` floor on cold-resume `shake` so micro-shakes skip cleanly without rewriting history or allocating artifacts. | `packages/coding-agent/src/session/compaction/idle-gate.ts`, `session/{agent-session,session-maintenance}.ts` |
| [`#23265`](https://github.com/can1357/oh-my-pi/issues/23265) | `@jaredlyon` | **`/shake` mid-turn doesn't apply to the running turn:** Tracks committed mid-turn shakes and splices the rebuilt shaken context into the running loop's live `activeMessages` at the next turn boundary in `maintainContextMidRun`. | `packages/coding-agent/src/session/session-maintenance.ts` |
| [`#23338`](https://github.com/can1357/oh-my-pi/issues/23338) | `@YarikMix` | **Completed `"Passed to the agent"` (`btw`) aside hides scrollback:** Calls `transcript.settle(view.block)` once a `btw` aside is placed and neither running nor sending. | `packages/coding-agent/src/modes/controllers/btw-controller.ts` |
| [`#23340`](https://github.com/can1357/oh-my-pi/issues/23340) | `@cuipengfei` | **Uncapped `pendingShell` and `btwAside` dock slots starve live output:** Added `reserveMain` fitting in `TermBackend.#paintDock` and an `omp.dock.preview` wrapper in `Dock.terminalViews()` that bounds terminal previews in both `inline` and `fullscreen` modes without changing when full output moves to the transcript. | `packages/tui/src/term/paint.ts`, `backend.ts`, `packages/coding-agent/src/ui/shell/dock.ts`, `ui/styles/dock/preview.ts` |
| [`#23357`](https://github.com/can1357/oh-my-pi/issues/23357) | `@Ilm-Alan` | **Org-policy 403 on failover account blocks healthy pinned account for 7 days:** Forwards `message.credentialId` from session/advisor recovery to `limits.rotate()` and refuses to stamp account/org-policy blocks onto an already-blocked sticky pin during unattributed rotations. | `packages/ai/src/auth/rotation.ts`, `packages/coding-agent/src/session/{turn-recovery,session-advisors}.ts` |
| [`#23359`](https://github.com/can1357/oh-my-pi/issues/23359) | `@chilipvlmer` | **OpenCode Go usage limit excludes Go's free models from `retry.fallbackChains`:** Allows zero-cost (`cost = 0`) same-provider candidates to remain eligible under `longUsageLimitFallback` while continuing to skip exhausted paid models. | `packages/coding-agent/src/session/turn-recovery.ts` |
| [`#23373`](https://github.com/can1357/oh-my-pi/issues/23373) | `@jonasroussel` | **`/mcp list` shows `"inactive"` for a server force-enabled by user `enabledServers`:** Applies user `disabledServers`/`enabledServers` override precedence in `MCPCommandController.#handleList` and `collectMcpServerNames`, matching MCP discovery. | `packages/coding-agent/src/modes/controllers/mcp-command-controller.ts` |
| [`#23377`](https://github.com/can1357/oh-my-pi/issues/23377) | `@B58TU` | **Speculative remote compaction loops after transport-retried socket closures instead of falling back:** Treats `NativeCompactionError` with `transportRetried: true` as cycle-ending in `#startSpeculationRun` (matching the blocking loop), advancing immediately to the next configured method (`snapcompact`/`soft`/`handoff`). | `packages/coding-agent/src/session/session-maintenance.ts` |
| [`#23390`](https://github.com/can1357/oh-my-pi/issues/23390) | `@prassaaa` | **Subagents spawned from `omp acp` get no MCP tools (`"No MCP manager available"`):** Added `AgentSession.setHostMcpManager()` wired from ACP `#configureMcpServers` into `ToolSession` (`mcpManager` + `enableMCP`), and taught `McpProtocolHandler.resolve` to prefer `context.session.mcpManager`. | `packages/coding-agent/src/modes/acp/acp-agent.ts`, `sdk.ts`, `session/agent-session{,-types}.ts`, `internal-urls/mcp-protocol.ts` |
| [`#23416`](https://github.com/can1357/oh-my-pi/issues/23416) | `@MikeeI` | **Bun 1.5 `Bun.plugin` self-import cycle on source startup:** Declines transitive `onResolve` when a legacy-pi shim resolves to itself. | `packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts` |
| [`#23515`](https://github.com/can1357/oh-my-pi/issues/23515) | `@ismail-dev1209` | **ACP mode drops live advisor notes and displayed custom messages:** Shared `buildUserMessageChunks()` between live `message_end` mapping and `session/load` replay so displayed `custom`/`hookMessage` messages reach ACP clients live while hidden (`display: false`) messages remain model-only. | `packages/coding-agent/src/modes/acp/{acp-event-mapper,acp-agent}.ts` |
| [`#23523`](https://github.com/can1357/oh-my-pi/issues/23523) | `@Holi0317` | **OpenCode Zen/Go discovery registers non-chat roster rows as chat models:** Drops roster rows whose `type` is non-empty and neither `chat` nor `decision` (`video`, `image`, `speech`, `transcription`, `embedding`, `realtime`) while keeping `chat`, `decision` judges, and untyped rows. | `packages/catalog/src/provider-models/openai-compat.ts` |
| [`#23542`](https://github.com/can1357/oh-my-pi/issues/23542) | `@salmonumbrella` | **`/btw` `glob` rejects required harness `i` intent argument:** `#runSideTool` now strips the harness `i` intent field via `extractIntent` before `validateToolCall`, matching the main agent loop. | `packages/coding-agent/src/session/agent-session.ts` |
| [`#23550`](https://github.com/can1357/oh-my-pi/issues/23550) | `@aaronjmars` | **Provider 429 retry ignores `retry.maxDelayMs`:** `postOpenAIStream` and OpenAI-wire/Ollama providers now forward `maxRetryDelayMs` to `fetchWithRetry` so over-cap `Retry-After` responses surface on attempt 1 for fallback chains. | `packages/ai/src/utils/openai-http.ts`, `providers/{openai-completions,openai-responses,azure-openai-responses,ollama}.ts` |
| [`#23565`](https://github.com/can1357/oh-my-pi/issues/23565) | `@shoucandanghehe` | **`run_watch` reports `"All jobs passed."` while listing an `in_progress` job:** Treats non-terminal job statuses as pending in single-run and commit watch loops, avoids caching pending job lists in `completedRunJobsCache`, and suppresses `"All jobs passed."` until every job completes. | `packages/coding-agent/src/tools/gh-run-watch.ts` |
| [`#23566`](https://github.com/can1357/oh-my-pi/issues/23566) | `@shoucandanghehe` | **Interrupted-turn recovery loses `proc://` records for Bash `&` and Eval jobs:** Preserves structured `backgroundJobs`/`async` metadata in Eval `sh()` and `tool.bash()` status events and restores unfinished jobs from `details.backgroundJobs` and `details.cells[*].statusEvents` in `restoreTerminatedBashJobs`. | `packages/coding-agent/src/session/exit-diagnostics.ts`, `eval/{shell-bridge,js/tool-bridge}.ts` |
| [`#23567`](https://github.com/can1357/oh-my-pi/issues/23567) | `@shoucandanghehe` | **`read` returns no output for an XLSX worksheet with an XML namespace prefix:** Matches unprefixed XML local names (`<x:worksheet>`, `<x:sheetData>`, `<x:row>`, `<x:c>`, `<x:v>`, `<x:sst>`) and prefixed `:id` relationship attributes in Markit's XLSX/XML helpers. | `packages/coding-agent/src/markit/converters/{xml,xlsx}.ts` |
| [`#23568`](https://github.com/can1357/oh-my-pi/issues/23568) | `@shoucandanghehe` | **`grep` turns a missing spaced entry in a `;`-list into recursive directory search:** Avoids running `expandDelimitedPathEntries` a second time inside `resolveToolSearchScope` after `grep` already split `;`-delimited lists. | `packages/coding-agent/src/tools/path-utils.ts`, `grep.ts` |
| [`#23570`](https://github.com/can1357/oh-my-pi/issues/23570) | `@shoucandanghehe` | **`tui start` waits 10 s for `text` after child exit and loses its startup error:** Rejects pending debug waiters immediately on socket close or child exit and surfaces the child's exit code and terminal tail just like the early-exit path. | `.omp/tools/tui.ts` |
| [`#23571`](https://github.com/can1357/oh-my-pi/issues/23571) | `@shoucandanghehe` | **GitHub code search labels file blob SHA as `Commit`:** Labels `/search/code` `item.sha` as `Blob SHA` and extracts the actual commit revision from `html_url` (`/blob/<rev>/...`) for `Commit`. | `packages/coding-agent/src/tools/gh-search.ts` |
| [`#23574`](https://github.com/can1357/oh-my-pi/issues/23574) | `@shoucandanghehe` | **Subagent provider abort with no error text reported as `"Cancelled by caller"`:** `resolveAbortReasonText()` only attributes aborts to the caller when `signal`/shutdown actually fired, falling back to `"Request was aborted"` otherwise. | `packages/coding-agent/src/task/executor.ts` |
| [`#23596`](https://github.com/can1357/oh-my-pi/issues/23596) | `@thomas-landry` | **`/restart` hangs at 100% CPU when a subagent has a bash call still running:** Guards `AgentSession.#endLoop` and `#openRun` against reopening `#runActive` on a disposed session and exits `task/executor.ts` `settle()` cleanly on `session.isDisposed`, preventing a microtask-only `waitForRunEnd()` spin loop. | `packages/coding-agent/src/session/agent-session.ts`, `task/executor.ts` |
| [`#23600`](https://github.com/can1357/oh-my-pi/issues/23600) | `@CTristan` | **Mirrored Chat Completions reasoning duplicated when `reasoning_content` and `reasoning_details` use differing chunk boundaries:** Tracks per-channel `#pending` buffers in `StreamingReasoningStream`, preserves partial match progress when a mirror runs ahead or emits a placeholder overrun, and syncs identical-frame skipped details via `syncMirror()`. | `packages/ai/src/utils/streaming-reasoning.ts`, `providers/openai-completions.ts` |
| *(hardening)* | — | **Tokenizer non-iterable `message.content` crash:** Guards `reasoningPayload()` and `#countAssistantTokens()` with `Array.isArray(message.content)`. | `packages/agent/src/tokenizer.ts` |

### 4. Credits & Licensing
- **Upstream `oh-my-pi` (`omp`):** Copyright (c) 2025 Mario Zechner, Copyright (c) 2025–2026 Can Bölük, Copyright (c) 2026 Stencil Labs, Inc. — MIT License ([`LICENSE`](./LICENSE), [`NOTICE.md`](./NOTICE.md)).
- **Bundled Persistent Mode:** Adapted from [`MiaAI-Lab/omp-persistent-mode`](https://github.com/MiaAI-Lab/omp-persistent-mode) (Copyright (c) 2026 MiaAI-Lab — MIT), originally ported from [`dsh-persistent-mode`](https://github.com/Matthew-Laplace/dsh-persistent-mode) (Copyright (c) 2026 syc — MIT).
- **Upstream bug reports:** Credited per-issue in the table above and in every corresponding commit message (`Upstream oh-my-pi issue #<id> (reported by @<handle>)`).

## Running `frosty.omp`

```sh
frosty.omp                       # launch full interactive TUI from source
FROSTY_LEAN=1 frosty.omp         # start directly in Lean Mode
frosty.omp -p "explain this"     # one-shot print mode
frosty.omp -c                    # continue most recent session
OMP_PROFILE=frosty frosty.omp    # isolate config/sessions from ~/.omp
```

Your official upstream `/home/chalice/.local/bin/omp` binary is untouched and works side-by-side.

## Common Dev Commands

Make sure `~/.bun/bin` is on your `PATH` (add `export PATH="$HOME/.bun/bin:$PATH"` to `~/.bashrc` or `~/.zshrc` if needed):

```sh
# Typecheck + lint (fast gate)
bun run check:ts

# Run persistent-mode & frosty guardrail tests
bun test packages/coding-agent/test/persistent-mode packages/coding-agent/test/frosty

# Run the CLI smoke test
bun run ci:test:smoke

# Format & autofix TS lint issues
bun run fix:ts

# Build a standalone compiled binary (dist/omp)
bun --cwd=packages/coding-agent run build
```

## Where to Add Your Own Features

| What you want to add / customize | Where to edit |
|---|---|
| **Frosty guardrails & commands** | `packages/coding-agent/src/frosty/` |
| **Persistent mode** | `packages/coding-agent/src/persistent-mode/` |
| **Welcome banner & tips** | `packages/coding-agent/src/ui/welcome/logo.ts`, `welcome.tsx`, `tips.txt`, `packages/coding-agent/src/ui/styles/welcome/welcome.ts` |
| **Built-in tools** | `packages/coding-agent/src/tools/index.ts` (+ `docs/custom-tools.md`) |
| **Slash commands** | `packages/coding-agent/src/slash-commands/` (+ `docs/slash-command-internals.md`) |
| **System prompt** | `packages/coding-agent/src/system-prompt.ts` & `packages/coding-agent/src/prompts/` |
| **Hooks & extensions** | `packages/coding-agent/src/extensibility/` (+ `docs/hooks.md`, `docs/extensions.md`) |
| **Providers / models** | `packages/ai/src/providers/` & `packages/catalog/` (+ `docs/adding-a-provider.md`) |
| **TUI & themes** | `packages/tui/src/` & `packages/coding-agent/src/ui/` (+ `docs/tui.md`, `docs/theme.md`) |
| **Subagents / tasks** | `packages/coding-agent/src/task/` (+ `docs/tools/task.md`) |
| **Full subsystem map** | `packages/coding-agent/DEVELOPMENT.md` & `docs/` |

## Staying Up to Date with Upstream `oh-my-pi`

```sh
git fetch upstream
git merge upstream/main
bun install --frozen-lockfile
```

### Note on Native Addon (`pi_natives.linux-x64.node`)

`packages/natives/native/pi_natives.linux-x64.node` is staged from your installed `19.8.4` OMP native addon so you can develop all TypeScript packages immediately without compiling Rust. If you later edit `crates/` or pull a newer upstream version that changes N-API exports, either copy the updated `.node` from `~/.omp/natives/<version>/...` or install Rust (`rustup`) and run `bun run build:native`.

## Local Fork Notes

- `packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts`: includes a Bun >= 1.5 guard preventing `Bun.plugin` transitive `onResolve` self-import cycles in `legacy-pi-ai-shim.ts`.
- `packages/coding-agent/scripts/frosty-omp`: dev launcher symlinked at `~/.local/bin/frosty.omp`.
