# pi-shimmer-status

A [pi](https://github.com/earendil-works/pi-coding-agent) extension that renders a
crush-style working status on the editor's top border:

- **State text with flowing gradient** — `Thinking` / `Streaming` / `Running tools`
  rendered with a per-character gradient wave (20 fps).
- **Glitch effect** — a small fraction of letters flicker into random symbols
  (refreshed every 100 ms, tunable).
- **Run timer** — static-gradient `mm:ss` clock next to the state text; a
  `Worked for X` notification when the run settles.
- **Fallback shimmer strip** — when no state text is available, a 10-character
  random-symbol shimmer with staggered entrance takes its place.
- **Right side** — preset name (via pi-spark's `preset:change` event) and
  `provider/model:thinking`.

```
─ 04:37 Thinking ─────────────────────── preset · provider/model:off ─
```

## Install

```
pi install github:snow-trap/pi-shimmer-status
```

Or add to your pi settings `packages`:

```json
{ "packages": ["github:snow-trap/pi-shimmer-status"] }
```

## Usage

No commands, no configuration — installing the extension enables the shimmer.
To turn it off, disable or uninstall the extension.

## Notes

- This extension takes over the editor component (`ctx.ui.setEditorComponent`),
  which is a singleton slot. Do not use it together with other extensions that
  replace the editor (e.g. pi-spark's editor feature — set `"editor": false` in
  `spark.json`, or an elapsed-timer style extension).
- Gradient endpoints are configurable (see `GRADIENT` below): fixed colors by
  default, or derived from the active pi theme with `source: "theme"`. Colors
  are interpolated with truecolor ANSI escapes.

## Tuning

Constants at the top of `index.ts`:

| Constant | Default | Meaning |
|---|---|---|
| `FPS_MS` | `50` | frame interval (20 fps) |
| `SHIMMER_WIDTH` | `10` | fallback shimmer strip length |
| `GRADIENT.source` | `"fixed"` | `"fixed"` always uses `gradA`/`gradB`; `"theme"` derives endpoints from the active pi theme |
| `GRADIENT.gradA` / `gradB` | `#5fd7ff` / `#ff5f87` | fixed gradient endpoints, also the fallback when a theme color can't be parsed |
| `GRADIENT.tokensA` / `tokensB` | `["accent"]` / `["borderAccent", ...]` | theme color tokens for each endpoint, in order of preference |
| `GRADIENT.minDistance` | `80` | min RGB distance between endpoints; closer B candidates are skipped (0 = always honor `tokensB[0]`) |
| `GRAD_SPEED` | `0.04` | gradient phase advance per frame |
| `GLITCH_PROB` | `0.08` | fraction of letters glitched |
| `GLITCH_INTERVAL_MS` | `100` | min time a glitch stays |

## License

MIT
