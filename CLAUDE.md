# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

"Summer25" — a browser-based phase vocoder instrument that spectrally morphs two sounds (X and Y) under XY-pad control. Vanilla JS, **no build system, no package manager, no bundler**. Files are loaded directly by `<script>` tags in `index.html`. jQuery and Monaco come from CDNs.

## Running it

Serve the repo root over HTTP — AudioWorklets, Web Workers and `fetch` all fail from `file://`. VS Code Live Server on port 5501 is the configured setup (`.vscode/settings.json`).

`start-app.bat [host]` starts a global `http-server` on port 8080 (no cache) unless one already answers, then opens Chrome with a dedicated profile (`%LOCALAPPDATA%\summer25-chrome`) and `--unsafely-treat-insecure-origin-as-secure` for that origin, so Web MIDI, the microphone and AudioWorklets work over plain http on a LAN IP too. The file is LF like everything else, so it must not use `goto`/labels.

**Testing on a phone**: `AudioContext.audioWorklet` is only defined in a *secure context* — `https://`, or `http://localhost`/`127.0.0.1`. Reaching the dev machine from a phone over plain `http://<lan-ip>:port` is not a secure context, so `audioContext.audioWorklet` is `undefined` and `initVocoderOscillator()` (`model.js`) fails with `Cannot read properties of undefined (reading 'addModule')` — not a code bug. Fixes: serve over HTTPS (e.g. `http-server -S`, already in `node_modules/.bin`, with a self-signed cert — accept the browser warning once), a tunnel (Cloudflare/ngrok), or on Android with USB debugging `adb reverse tcp:<port> tcp:<port>` and browse to `http://localhost:<port>` on the phone (counts as secure).

There are no tests and no formatter. `common.js` has one ad-hoc self-check, `testCalcoliFaseFrequenza()`.

`npm run lint` runs an errors-only ESLint pass (`eslint.config.mjs`) — the only automated check in the repo, and the only thing that catches a typo'd identifier since nothing compiles. It is configured for genuine bugs only; **do not add formatting or style rules**. `package.json` exists solely for this; it is not a build step.

`data/presets/`, `data/waves/`, `ir/` and `old/` are gitignored but **required at runtime** — a fresh clone cannot run without them. `data/waves/makelist.js` regenerates the wave list via Node.

## UI shell and situations

`index.html` is an empty shell (just `<head>` + one inline script that sets `APP_VERSION` and loads `app-shell.js`). **Cache**: every app script, CSS, fragment, worker and worklet is loaded through `window.assetUrl()` (`app-shell.js`), which appends `?v=APP_VERSION` — `Date.now()` on localhost/LAN, elsewhere the constant in `index.html`, to bump at each publish. A new `addModule`/`new Worker` must use it too; `vocoder.js` passes its own query on to `importScripts`, and the worklet's static imports (which cannot carry a query) are revalidated with `fetch(…, {cache: 'no-cache'})` in `initVocoderOscillator()`. `app-shell.js` decides which "situation" to run — currently `desktop` (today's full UI) or `mobile` (preset list, then a reduced player: drag pad + pause + volume) — from `?view=desktop|mobile` in the query string, falling back to a `pointer: coarse` + viewport-width guess. It then fetches that situation's HTML fragment from `situations/<name>/`, injects it into `<body>`, links its CSS, and loads the same script set (`model.js`, `view.js`, `pad-model.js`, `pad-view.js`, …) dynamically in order before calling `window.mainInit()` (`view.js` exposes `init` this way instead of `$(() => init())`, since with dynamic script loading `document.readyState` can already be `'complete'` by the time it runs).

`main.js` was split into `model.js` (audio engine, state, preset load/save/serialize) and `view.js` (DOM wiring, modals, keyboard shortcuts, meter canvases, bootstrap), and `mousepad.js` was split the same way into `pad-model.js` (drag/target interaction logic, motion/effects parameter fan-out) and `pad-view.js` (canvas drawing, pointer/keyboard wiring, mode switching) — all four follow the same IIFE-returning-API pattern as `customEdit`/`reverb`. `pad-view.js` still exposes the public object as `mousepad` (same shape as before the split, `mousepad.init/setMode/setWave/...` — `model.js`/`view.js`/`situations/mobile/mobile.js` call it unchanged); `pad-model.js` exposes `padModel`, used only from inside `pad-view.js`. Parameters still live in the `[par]` DOM controls, not a separate store: all four files read/write them via `$par`/`$parval` (declared in `view.js`) exactly as before, so preset save/restore and the motion/effects fan-out still touch the DOM directly. State shared between a model file and its view (`waveX`/`isSuspended`/... between `model.js`/`view.js`; `curstatus`/`dragging`/`padStatus`/the pad's `topband`/`leftband`/`space` rects between `pad-model.js`/`pad-view.js`) stays a plain top-level global — same convention as before, and required by ESLint's `SCANNED` global-scanner in `eslint.config.mjs` (which only picks up one identifier per `let`/`const` line, so declare each shared variable on its own line).

Both situations load the same `situations/desktop/view.html` DOM (these files need it); `mobile` reshapes it with `situations/mobile/style.css` into a compact header (back button, preset name, pause, volume — the back button is injected by `mobile.js`, everything else is the same desktop markup, just restyled/reordered with flex `order`) over a square drag pad that fills the rest of the screen. `situations/mobile/mobile.js` shows a full-screen preset-list overlay when no `?preset=` is present, or the back button when there is one; choosing a preset does a full reload to `?view=mobile&preset=<name>`, the back button reloads to `?view=mobile` (dropping `preset`/`autoplay`). `pad-view.js`'s pointer handler calls `preventDefault()`/`stopPropagation()` in drag mode when `window.APP_SITUATION == 'mobile'`, so dragging the pad on a touchscreen doesn't scroll/zoom the page. `style.less`/`style.css` live under `situations/desktop/` now, not at the repo root.

## Three execution contexts

The same DSP code is spread across three isolated contexts, and this is the main source of bugs:

1. **Main thread** (`model.js`, `view.js`, `pad-model.js`, `pad-view.js`, `record.js`, `reverb.js`, …) — UI, audio graph, presets.
2. **`vocoder.js`** — a classic Web Worker doing analysis/merge/resynthesis. It `importScripts` `fft.js`, `common.js`, `contour-key.js`, `custom-merge.js`, so **`common.js` must stay free of DOM and jQuery references**.
3. **`vocoder-osc.worklet.js` / `recorder.worklet.js`** — AudioWorklets. Worklets cannot `importScripts`, so the shared constant enums from `common.js` are **duplicated verbatim** inside them. Change such a constant in every copy or the contexts silently disagree.

`vocoder-osc.worklet.js` registers `phase-vocoder-processor` with 0 inputs and a single stereo output, `VOCODER_OUTPUT = 0` (the mono dry output it used to expose fed only the old recorder and is gone). It pulls frames by posting `new-frame-request` up to the main thread, which relays it to the worker.

**Audio input** (X/Y source = the browser's input instead of a sample, chosen in the modal of `source-view.js`): `audio-in.js` opens `getUserMedia` only while a source uses it and releases it after; `audio-in.worklet.js` sends stereo blocks **straight to the worker over a `MessageChannel`**, bypassing the main thread. In the worker each such source is a ring buffer with the same `getAnalizedFrame(pos)` interface as a sample — both read against a clock that advances exactly one hop per frame — never against the write head, which moves in jittery 512-sample blocks and made consecutive frames land unevenly apart (heard as a broken-up signal). *Realtime* reads at the clock; *buffered* maps pos 1..0 to clock..clock−buffer (resyncs of the clock counted in `m.in_resync`). Presets store only the input config (`xinput`/`yinput`), never the audio.

**Source locators** (spec in `studio/wave/spec.md`): each X/Y sample has `left`/`right` in samples (`left < 0` / `right > length` = silence). `waveX`/`waveY` always hold the whole sample and are never modified in place (after a copy X and Y may share one array); the worker reads the section virtually (`set-wave`, `set-wave-range`), the pad gets it as an array from `waveSection()` (`common.js`). Every sample change goes through `installWave()` in `model.js`. Presets store `xrange`/`yrange` only when not default.

**Spectral and EQ tabs** (`spectral-view.js` drives both, desktop only; spec in `spectral-spec.md`): transpose, gain and a 5-band EQ for X, Y and Out, plus linked copies of the combine selector, mix and p1..p8. The `spectral` mode (`S`, `.spectral-controls`) has gain, transpose and the merge copies; the `eq` mode (`Q`, `.eq-controls`) has the three EQ editors. Both panels, like `motion` and `effects`, carry the class `card-tab`: the standard pad-tab component (`section.card` > `header.card-head` + `.card-body` with `.card-row` label/control/`.val` rows; an `.enable-feature` checkbox in the header dims the body when off), styled in the "pannelli a riquadri" section of `style.less`; `sp-*` classes are the spectral/EQ-specific extras. Parameters `transposeX/Y/M`, `gainX/Y/M` (dB) and `eqX/Y/M` (hidden `isString` `[par]` holding the EQ JSON: `type` `bands`/`free`, shared by the three EQs through the `5 bands | Free` selector, plus both parameter sets, `bands` and `points`; in `free` a point at −60 dB means gain 0). The curve is computed by `eqParse`/`eqResponse`/`eqCurve` in `common.js`, used both by the worker (`fillNextFrame`: transpose → EQ × gain on X/Y → merge → same on Out, one multiply per bin, curve recomputed only when the param changes) and by the canvas, so what is drawn is what is heard; the meters show spectra after the EQ. The copies have `par-link`, not `par`, so presets/MIDI/`$par` see each parameter once. A preset without `gain*`/`eq*` resets them to flat (`restoreDataV2`). The EQ tab asks the worker for its own `graph-data-request` (`id: 'spectral'`, 20 Hz – 20 kHz axis) only while visible.

**Audio devices**: `audio-devices.js` (desktop only) owns the Audio button and modal. The choice is per tab (`sessionStorage`, seeded from `localStorage`), never in presets; see `AUDIO.md`.

Worker message dispatch is a flat chain of `if (type == …)` around `vocoder.js:506`.

**`AUDIO.md` is the starting point for anything audio**: where glitches actually come from (the device's output buffer, not the DSP), how a frame travels worklet → main → worker → main → worklet, the frame queue and the two audible signatures of starvation (clicks if intermittent, a frozen spectrum if constant), every row of the `?debug` panel and what a healthy value looks like, the two panel bypasses to run *before* forming a hypothesis, `test-tone.html`, and the full list of URL parameters.

**`MIDI.md` is the starting point for MIDI input** (`midi-model.js` port/state/mapping, `midi-view.js` button + modal). MIDI exists only on the main thread; the state reaches the custom scripts as `midi` inside `custom-effect-params` / `custom-merge-params`, and only for scripts whose document has `useMidi`. Mapping, port and channel live in `localStorage` (`summer25-midi`), never in presets; on/off is session-only and always starts off — the preset has no say in MIDI (`useMidi` exists only on effect/merge script documents, and only decides who receives the state).

## UI parameters use the `par` attribute

Controls are bound by a custom `par="name"` HTML attribute, not by id. Read them with `$parval(name)` and select them with `$par(name)` (`view.js:11`). `$parval` coerces to Number unless the element carries an `isString` or `isBoolean` attribute.

Worker-side, `set-status` coerces each incoming value against the *existing* type of `inparams[k]` (`vocoder.js:550`), so a new parameter must be pre-declared in `inparams` (`vocoder.js:124`) with a correctly-typed default — otherwise it arrives as a string. An *undeclared* one is worse than mistyped: it stays `undefined` until the first `set-status`, and a single frame computed meanwhile can poison an accumulator for the whole session (this is what `lfostepglide` did to `outparams.lfox`, and a `NaN` position silently becomes sample 0 because it lands in an `Int32Array` — audible as a frozen spectrum with nothing in the console).

Presets auto-collect every `[par]` element, so adding a control changes the `.s25` payload; older presets just log `nel file manca il parametro "x"` and keep the HTML default.

## Style

- **Indent with tabs**, one tab per level, rendered as 4 columns. All `.js` and `.less` files were normalized to tabs; keep new code consistent. The one exception is `fft.js`, left 4-space indented because it is vendored third-party code — do not reformat it.
- Line endings are LF, enforced by `.gitattributes`.
- IIFE module pattern, no ES modules: `mousepad = (function(){ … return {init, …} })()`. Globals are shared across files on purpose.
- Identifiers and comments are bilingual IT/EN (`calcolaProfiloChiave`, `normalizzaFase`). Match the language already used in the file.
- Each file defines its own `log()` that prefixes a tag (`'main'`, `'voc-osc'`, …). Use the local one.
- Colors, shadows, radii and the mono/editor font stacks come from CSS custom properties in the root `tokens.css` (plain CSS, loaded first by `app-shell.js`), mirroring the "Summer 25" design system on claude.ai. Use `var(--token)` instead of a new literal when a token fits; add a token in both places. Canvas colors in `pad-view.js`/`view.js` are still literals.
- CSS is authored in LESS (`situations/desktop/style.less`, `situations/mobile/style.less`, `data/help/help.less`) and the compiled `.css` is committed alongside it. Edit the `.less` and keep the `.css` in sync — do not edit the `.css` alone (there's no `lessc` in `node_modules`, so compile by hand).

## Repo

Integration branch is **`master`** (not `main`). Commit messages are short and usually Italian.

**Do not deploy** unless the user explicitly asks. `cmd\aws-sync.bat` (run from the repo root) syncs to S3, without `--delete`, and invalidates CloudFront. Bump `APP_VERSION` in `index.html` first.

## Gotchas

- `custom-merge.js` compiles user scripts with `new Function` inside the worker. Not sandboxed — arbitrary code runs there by design.
- `rev-ir-lr.json` exists at both the root and in `ir/` and can drift.
- `recorder.worklet.js` records only the final stereo output (`masterGainNode` → input 0). It posts blocks to `record.js` only while its own `recording` flag is on, so `recorder.setRecording()` must always send the `start`/`stop` message — a main-thread-only flag records nothing.
- `Promise.withResolvers()` is used, so the target is a recent Chromium/Firefox.
