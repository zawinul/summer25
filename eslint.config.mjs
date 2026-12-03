// Errors only. This config exists to catch real bugs - typo'd identifiers,
// unreachable code, duplicate keys, assigning to a const - in a codebase with
// no build step and therefore no compiler to catch them first.
//
// All stylistic rules are deliberately OFF. Indentation is intentionally mixed
// per file in this project (see CLAUDE.md). Do not add formatting rules here.
//
// Run with:  npm run lint
//
// Summer25 shares globals across <script> tags on purpose - roughly 250 of
// them - so rather than hand-maintaining a list that would rot immediately,
// this config scans the sources for top-level declarations and feeds them to
// `no-undef` as known globals. Add a file to SCANNED below when you add one.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import globals from 'globals';

const root = path.dirname(fileURLToPath(import.meta.url));

const SCANNED = [
	'common.js', 'fft.js', 'contour-key.js', 'custom-merge.js', 'custom-merge-edit.js',
	'code-editor.js', 'custom-effect-edit.js',
	'model.js', 'view.js', 'param-store.js', 'midi-model.js', 'midi-view.js', 'audio-devices.js', 'audio-in.js', 'source-view.js', 'spectral-view.js', 'pad-model.js', 'pad-view.js', 'record.js', 'reverb.js',
	'vocoder.js', 'recorder.worklet.js', 'vocoder-osc.worklet.js',
];

// Names that are real browser/worker builtins the project also shadows or
// shims. Leaving them out avoids no-redeclare noise against the builtin.
const BUILTIN_SHIMS = new Set(['window', 'sampleRate', 'self', 'name', 'close', 'length', 'top', 'event', 'status', 'origin', 'open', 'focus', 'blur', 'print', 'stop', 'scroll']);

function scanGlobals() {
	const found = new Set();
	for (const file of SCANNED) {
		const full = path.join(root, file);
		if (!fs.existsSync(full)) continue;
		for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
			let m;
			// Function declarations may be indented: common.js declares its
			// shared API tab-indented but still at global scope.
			if ((m = /^[ \t]*(?:async[ \t]+)?function[ \t]+([A-Za-z_$][\w$]*)/.exec(line))) found.add(m[1]);
			// Bindings and classes only count at column 0, so that locals
			// inside IIFEs don't weaken no-undef.
			else if ((m = /^(?:let|const|var)[ \t]+([A-Za-z_$][\w$]*)/.exec(line))) found.add(m[1]);
			else if ((m = /^class[ \t]+([A-Za-z_$][\w$]*)/.exec(line))) found.add(m[1]);
			else if ((m = /^([A-Za-z_$][\w$]*)[ \t]*=[ \t]*\(?[ \t]*(?:function|\()/.exec(line))) found.add(m[1]);
		}
	}
	const out = {};
	for (const n of found) if (!BUILTIN_SHIMS.has(n)) out[n] = 'writable';
	return out;
}

const shared = scanGlobals();

// common.js exposes these on the worker via Object.assign(self, lib), but
// declares them indented inside initCommon(), so the column-0 scan misses them.
Object.assign(shared, { faseAttesa: 'writable', freqCentrale: 'writable' });

const errorRules = {
	// Off: not bugs, or noisy against this project's intentional patterns.
	'no-unused-vars': 'off',
	'no-empty': 'off',
	'no-constant-condition': 'off',
	'no-prototype-builtins': 'off',
	'no-global-assign': 'off',   // the worker shims `window` and `sampleRate`
	'no-inner-declarations': 'off',

	// On: each of these indicates a genuine mistake.
	'no-undef': 'error',
	'no-redeclare': ['error', { builtinGlobals: false }],
	'no-unreachable': 'error',
	'no-dupe-keys': 'error',
	'no-dupe-args': 'error',
	'no-dupe-else-if': 'error',
	'no-duplicate-case': 'error',
	'no-const-assign': 'error',
	'no-func-assign': 'error',
	'no-class-assign': 'error',
	'no-self-assign': 'error',
	'no-self-compare': 'error',
	'no-cond-assign': 'error',
	'no-sparse-arrays': 'error',
	'no-unsafe-negation': 'error',
	'no-unsafe-finally': 'error',
	'no-unsafe-optional-chaining': 'error',
	'no-compare-neg-zero': 'error',
	'no-obj-calls': 'error',
	'no-setter-return': 'error',
	'no-this-before-super': 'error',
	'getter-return': 'error',
	'use-isnan': 'error',
	'valid-typeof': 'error',
};

export default [
	{ ignores: ['old/**', 'node_modules/**', 'jump/**', 'data/help/**', 'data/presets/**', 'data/waves/**', 'ir/**'] },

	// Main thread: browser + jQuery + Monaco's AMD loader
	{
		files: ['**/*.js'],
		languageOptions: {
			ecmaVersion: 2023,
			sourceType: 'script',
			globals: {
				...globals.browser,
				...shared,
				$: 'readonly',
				jQuery: 'readonly',
				require: 'readonly',
				monaco: 'readonly',
				jsyaml: 'readonly',
			},
		},
		rules: { ...js.configs.recommended.rules, ...errorRules },
	},

	// Web Worker: no DOM
	{
		files: ['vocoder.js'],
		languageOptions: {
			globals: {
				...globals.worker,
				...shared,
				importScripts: 'readonly',
				window: 'writable',
				sampleRate: 'writable',
			},
		},
	},

	// ES modules: the worklet imports these directly, so they are never loaded by a
	// <script> tag and `import`/`export` must parse.
	{
		files: ['audio-effect.js', 'stereo-delay.js', 'custom-effect.js'],
		languageOptions: {
			sourceType: 'module',
			globals: { ...globals.worker, sampleRate: 'writable' },
		},
	},

	// AudioWorklets: no DOM, no importScripts, their own global scope
	{
		files: ['**/*.worklet.js'],
		languageOptions: {
			sourceType: 'module',
			globals: {
				...shared,
				AudioWorkletProcessor: 'readonly',
				registerProcessor: 'readonly',
				sampleRate: 'writable',
				currentTime: 'readonly',
				currentFrame: 'readonly',
			},
		},
	},

	// Node-run helper scripts
	{
		files: ['data/waves/makelist.js'],
		languageOptions: { globals: globals.node },
	},
];
