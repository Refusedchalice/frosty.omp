# Developing `frosty.omp` (`v0.2.0`)

`frosty.omp` (`v0.2.0`) is a full 1:1 MIT-licensed fork of [`oh-my-pi`](https://github.com/can1357/oh-my-pi) (`19.8.4`)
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

### 3. Upstream `oh-my-pi` Bug Fixes Included in `v0.2.0`
Each fix lives in its own atomic, cherry-pickable commit (with regression tests in `packages/coding-agent/test/frosty/upstream-fixes.test.ts` and `packages/tui/test/driver-io/terminal-input.test.ts`):
- **`#22223` — Devin provider `Expected Uint8Array` after JSON round-trip** (`packages/catalog/src/discovery/protobuf.ts`): `requireBytes()` now recovers JSON-serialized `Uint8Array` shapes (`{}`, dense index maps, `{ type: "Buffer", data: [...] }`, `number[]`, `ArrayBufferView`) while still throwing on invalid inputs.
- **`#22541` — Unhandled `AbortError` rejection kills session** (`packages/coding-agent/src/modes/controllers/event-controller.ts`): fire-and-forget `session.subscribe` listener now catches rejected promises, logging `AbortError` at debug and unexpected errors at warn instead of crashing via `unhandledRejection`.
- **`#22924` — OSC 7501 status cleared by OSC 133 under Zellij** (`packages/coding-agent/src/utils/run-status.ts`): `syncPromptZones()` treats `ZELLIJ` panes as OSC 7501-capable even when the multiplexer skips the startup capability probe, avoiding OSC 133 prompt marks that wipe `working`/`blocked` status.
- **`#22932` — Idle sleep inhibited while waiting for user dialogs** (`packages/coding-agent/src/utils/run-status.ts`, `packages/coding-agent/src/session/agent-session.ts`): releases `PowerAssertion` whenever the session is blocked on an `ask` tool, permission dialog, plan review, or interactive prompt, and re-acquires it once answered.
- **`#22960` — `/prewalk restart` autocompletes model roles as file paths** (`packages/coding-agent/src/slash-commands/builtin-completions.ts`, `builtin-registry.ts`): added `/prewalk` argument completions for `restart`/`off` and configured model roles (`@plan`, `@smol`, bare roles, preserving `:effort` suffixes).
- **`#23117` — Kitty keyboard flags (`5`) leaked on exit in iTerm2 3.7.9** (`packages/tui/src/driver/process/terminal-input.ts`): when initial reported flags are `0`, exit emits `\x1b[<u\x1b[=0;1u` so flags reset cleanly even if iTerm2 emptied its stack on `OSC 133;A` or `switchScreen(false)`.
- **`#23338` — Completed `"Passed to the agent"` (`btw`) aside stays pinned and hides scrollback** (`packages/coding-agent/src/modes/controllers/btw-controller.ts`): calls `transcript.settle(view.block)` once a `btw` aside is placed and neither running nor sending.
- **Tokenizer non-iterable `message.content` crash** (`packages/agent/src/tokenizer.ts`): guards `reasoningPayload()` and `#countAssistantTokens()` with `Array.isArray(message.content)`.
- **Bun 1.5.0 `Bun.plugin` self-import cycle** (`packages/coding-agent/src/extensibility/plugins/legacy-pi-compat.ts`): declines transitive `onResolve` when a shim resolves to itself.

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
