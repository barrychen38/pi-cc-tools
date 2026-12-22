# pi-claude-style-tools

Compact Pi tool rendering with the existing Claude-style colors, labels, status dots, and branch styling.

## Behavior

- Built-in tools keep one compact call row: `read`, `bash`, `grep`, `find`, `ls`, `write`, and `edit`.
- `codemode` keeps one compact script-summary row. Results show the latest 3 nested calls and first 3 output lines, with failed/cancelled counts, recorded duration, model costs, and full-output paths. `Ctrl+O` reveals the script, nested errors, and output; long expanded code/JSON is capped by visual rows. Pi 1.11 text-item and console boundaries are preserved, and images remain handled by Pi.
- A quiet new session keeps one blank row above its first user message.
- Assistant text, thinking labels, tool calls/results, custom tools, todo panels, and subagent panels render without left indentation so they can use the full terminal width.
- Other compact plain-text result previews show the first 3 non-empty, width-bounded output lines in muted gray plus a dim `… +N lines (ctrl+o to expand)` hint; file-changing `write` and `edit` results show `+N -N` plus a bounded compact diff preview.
- Running `bash` and `powershell` tools show a live 3-line non-empty tail preview and elapsed time; completed rows use Pi's recorded duration, including restored sessions and empty output. Older results fall back to the live renderer's timing when available. PowerShell uses a display adapter only and stays inactive unless enabled by Pi. Final results show saved output paths or save failures when supplied by the tool.
- A `read` image result retains the filename and warns when the model receives a placeholder. The generic failed-result fallback keeps the first error line visible. Hidden images show a count outside the text preview budget; enabling supported inline images retains Pi’s native image display.
- `Ctrl+O` can still expand a tool result; compact plain-text expansions are capped at `expandedPreviewMaxLines`. Subagent results retain their native expanded formatting and limits.
- Tools without dedicated renderers, including `tool_search`, custom tools and offline MCP history, use a compact fallback with one line of live progress. Registered MCP and custom renderers take precedence, including Pi’s built-in MCP renderer.
- `Agent` and `subagent` keep their registered renderers and native detail/lifecycle handling. Both retain status backgrounds without adding border rows; other tools remain transparent in non-default background modes.
- Thinking uses local Macchiato Subtext 0 coloring without mutating Pi's theme, and always uses the `Thinking` label without timing. Collapsed thinking wraps to terminal width and shows the latest 3 non-empty visual lines while streaming, using the same gray connectors as tools. Completed thoughts show the first 3 lines and `… +N lines (ctrl+o to expand)` when more lines are hidden. Thinking starts collapsed; click or `Ctrl+O` to expand, or use Pi’s native thinking visibility toggle.
- Pi's native working indicator remains visible while the agent is streaming or running a long tool, then removes its row while retaining the native one-line gap above the editor.
- Compact plain-text rendering disables syntax highlighting, grouping, turn-time text, and custom spinners; native subagent detail/widgets retain their own formatting.
- Tool execution is delegated to Pi's native tool definitions with the full execution context, preserving prompt metadata, structured output, Bash session/model environment variables, and model-specific image limits.

Expansion hints follow Pi’s configured tool-expansion shortcut (default `Ctrl+O`). The expanded body limit counts wrapped terminal rows for compact tool results, including plain and delta `write` / `edit` diffs, errors and fallback output. Summary and footer rows are separate. Native renderers keep their own limits.

Expanded thinking caches its locally recolored rows. Codemode stops expanded layout at the preview limit and shows a “more lines” hint without laying out hidden rows.

The extension does not load a syntax highlighter or add a general-purpose refresh timer. `write` reads the previous file once to calculate its bounded line-count summary and diff preview; `edit` reuses Pi's existing result metadata for the same output shape.

## Configuration

Pi reads global settings from `~/.pi/agent/settings.json` and project settings from `.pi/settings.json`. Project settings take precedence.

```json
{
  "toolBackground": "transparent",
  "expandedPreviewMaxLines": 2000,
  "diffRenderer": "plain"
}
```

`toolBackground` accepts `default`, `transparent`, `outlines`, or the legacy alias `border`. In non-default modes, the compact renderer removes full-width background fills from tools other than `Agent` and `subagent`; their output keeps status backgrounds. The renderer intentionally does not add border rows to the hot path.

`diffRenderer` accepts `plain` (default), `delta`, or `auto`. `delta` / `auto` use a local `delta` executable for compact `write` / `edit` diff previews during tool execution, with file headers, hunk headers, and delta line-number columns omitted. Catppuccin Macchiato diff colors are passed explicitly when `diffTheme` is `catppuccin-macchiato`. Rendering has a timeout and automatic fallback to plain diff when unavailable.

Pi's own settings can be used alongside this extension to keep startup and thinking output quiet:

```json
{
  "quietStartup": true,
  "hideThinkingBlock": true,
  "outputPad": 0
}
```

## Development

After updating this extension's prototype patches, restart Pi once to replace the old installed code. Subsequent `/reload` operations preserve the shared thinking state and theme.

```sh
npm test
npm run typecheck
npm run bench:tools -- baseline 120 12 8
npm run bench:tools -- minimal 120 12 8
```

Benchmarks use a temporary workspace with plain diffs and a 200-row expanded preview limit for the extension. Cases cover thinking, codemode, tool histories, 20,000 lines, a single 100,000-character line and 2,000 text blocks. `firstRenderMs` measures layout after setup. `tailInvalidateAvgMs` includes rebuilding the last component and rendering the tree. Compare row counts alongside time because native Pi uses different preview limits.

The extension is verified against Pi 1.11.0 and preserves built-in tool metadata such as constrained sampling and argument preparation when installing compact renderers. Codemode and PowerShell use Pi's public `registerToolRenderer()` API without replacing their executors or loadouts. Hosts without that API skip these adapters and the unregistered history fallback. Subagent tools and notifications retain their native renderers; no pi-subagents output adapter is installed. Referenced `$skill` instructions use transcript-aware prompt sections on supported Pi versions. Small component-level fallbacks keep MCP/custom tool shells compact and show a bounded live thinking preview before retaining a compact summary without timing.
