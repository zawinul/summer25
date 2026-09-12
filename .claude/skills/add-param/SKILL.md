---
name: add-param
description: Wire a new UI parameter end-to-end in Summer25 — the par="..." control in index.html, the main-thread send path, and the worker's inparams declaration. Use whenever adding, renaming, or removing a user-facing control that the audio worker or a worklet needs to see.
---

A parameter in this project lives in at least three places. Missing one produces a control that moves but changes nothing, or a value that silently arrives as a string. Work through every step.

## 1. The control — `situations/desktop/view.html`

Add the input with a `par="name"` attribute. The `par` name is the key used everywhere else; ids and `name` attributes are incidental. (`index.html` itself is just the empty app-shell — see "UI shell and situations" in CLAUDE.md.)

Place it inside the container that matches its kind — the container class determines how it gets sent:

- `.motion-controls` (`situations/desktop/view.html:135`) — collected automatically, no JS change needed for the send path.
- `.effects-controls` (`situations/desktop/view.html:255`) — triggers `updateEffectsParams`, which handles each control explicitly, so it *does* need a JS change.
- the merge mix cursor — sent explicitly by `onMergeMixChange` (`model.js`). Custom merge is the only merge mode now: `par="merge-mode"` is the "Combine mode" preset selector wired in `custom-merge-edit.js`, not a control read here; p1..p8 go through `customEdit`'s own send path instead.

`$parval` returns a Number by default. If the value is text or a checkbox-style flag, add a bare `isString` or `isBoolean` attribute to the element (`view.js:19`) — without it, `"true"` becomes `NaN`.

## 2. The worker declaration — `vocoder.js:27`

Add the parameter to the `inparams` object with a default of the correct type.

This is not optional. The `set-status` handler (`vocoder.js:577`) coerces each incoming value against `typeof inparams[k]` — a number default gets `- 0` applied, a boolean gets `!!`, and **anything not already present falls through to the untyped branch and stays whatever the DOM gave it, usually a string**. A missing declaration is the most common failure here and it fails quietly.

## 3. The send path — main thread

Depending on where the control lives:

- **Motion control:** nothing to write. `updateMotionParams` (`pad-model.js:76`) reads every `.motion-controls [par]` and posts them. Confirm the control really is inside that container.
- **Effects control:** add explicit handling in `updateEffectsParams` (`pad-model.js:164`) — read with `$parval`, apply it to the relevant audio node, and include it in the `set-status` post if the worker needs it.
- **Merge mix:** add it to the destructured payload in `onMergeMixChange` (`model.js:249`). A new custom-merge scriptlet parameter instead goes through `custom-merge-edit.js`'s p1..p8 (`PARAM_NAMES`), not through `inparams`.

`sendAllParameters` (`model.js:162`) is the fan-out called after preset load; it delegates to the functions above, so correct placement means it is already covered.

## 4. Worklet copy — only for DSP constants

If the new value is a shared *constant* (an enum, a mode id) rather than a user-adjustable parameter, remember the worklets cannot `importScripts`. The enums in `common.js` are duplicated verbatim in `vocoder-osc.worklet.js` and `recorder.worklet.js`. Update every copy.

Ordinary parameters flow to the worklet as audio data, not as constants — they need no worklet change.

## 5. Presets

No action needed: `restoreDataV2` (`model.js:392`) iterates all `[par]` elements and `saveBytes` captures them, so the control joins the `.s25` payload automatically. Older presets lacking the key log `nel file manca il parametro "x"` and keep the HTML default — acceptable, but mention it if the new parameter's default meaningfully changes how old presets sound.

## 6. Verify

There are no tests. Ask the user to reload the page on the Live Server (port 5501) and confirm the control audibly does something, then check the browser console for `nel file manca il parametro` warnings and for the worker's tagged `log()` output.

Indent with tabs (see CLAUDE.md). Comments in the language already used in that file.
