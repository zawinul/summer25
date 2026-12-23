//"use strict";
//
// source-view — sorgenti dei canali X e Y: il pannello "Source" della colonna
// di sinistra (una riga per canale) e la modale che si apre da li' (o con
// Shift+X / Shift+Y). Spec in studio/wave/spec.md.
//
// Una sorgente e' un campione (libreria demo, a caso, da disco, da URL, per
// drag&drop, dalla registrazione) oppure l'ingresso audio del browser (left /
// right / mix, buffered / realtime, lunghezza del buffer - v. audio-in.js).
// Di un campione la modale mostra la forma d'onda con i locatori left e right.
//
// Ogni azione ha effetto subito e lascia aperta la modale, che si riallinea
// da refresh(): la chiama model a ogni cambio di sorgente o di locatori.
//
// Il drag&drop di un file sulla riga del pannello, sulla barra del pad o
// dentro la modale passa da view.initWaveDrop().

sourceView = (function () {

	function log() {
		let pars = ['source-view'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	const AXIS = { x: 'X', y: 'Y' };
	const MIN_SECONDS = 5, MAX_SECONDS = 300;	// buffer dell'ingresso audio
	const MAX_SILENCE = 300;

	// disegno della forma d'onda, in pixel
	const GRAB = 10;		// distanza a cui si afferra un locatore
	const SNAP = 6;			// distanza a cui si aggancia a inizio / fine campione
	// spazio oltre campione e locatori, frazione della vista: e' quanto silenzio
	// si puo' aggiungere con un solo drag
	const VIEW_MARGIN = .06;

	// configurazione dell'ingresso audio proposta dalla modale, per canale;
	// all'apertura si riallinea a quella in uso (model.getInputSource)
	let inputConfig = {
		x: { channel: 'mix', mode: 'buffered', seconds: 60 },
		y: { channel: 'mix', mode: 'buffered', seconds: 60 },
	};

	let $modal = null;				// contenuto della modale, finche' e' aperta
	let current = null;				// canale della modale aperta
	let viewport = null;			// { from, to } in campioni: la parte disegnata
	let peaks = null;				// { data, from, to, width, min, max }: cache del disegno
	let cursorFrame = 0;			// requestAnimationFrame del cursore di listen
	let dragging = null;			// 'left' | 'right' durante il drag di un locatore

	function init() {
		$('.source-panel .source-choose').on('click', function () {
			open($(this).attr('data-index'));
		});
	}

	function _isOpen() {
		return !!$modal && document.body.contains($modal[0]);
	}

	function open(index) {
		if (_isOpen())
			return;
		current = index;
		$modal = _build(index);
		view.openModal($modal, `${AXIS[index]} source`, null, 'Close').then(_closed);
		// Esc vale come Close. Se la modale e' stata chiusa da altri
		// (closeModals) l'handler e' rimasto: si stacca prima
		$(document).off('keydown.source-view').on('keydown.source-view', evt => {
			if (evt.key == 'Escape') {
				evt.preventDefault();
				view.closeModals();
				_closed();
			}
		});
		refresh(index);
	}

	function _closed() {
		$(document).off('keydown.source-view');
		cancelAnimationFrame(cursorFrame);
		$modal = null;
		peaks = null;
	}

	function _build(index) {
		const A = AXIS[index];
		const cfg = Object.assign(inputConfig[index], model.getInputSource(index));
		const m = $(`<div class="source-modal">
			<div class="sm-current-name"></div>

			<div class="sm-wave draggable">
				<canvas></canvas>
				<div class="sm-cursor"></div>
				<div class="sm-no-wave"></div>
			</div>

			<fieldset class="sm-edit">
				<div class="sm-row">
					<label>left <input type="number" class="sm-left" step=".01"> s</label>
					<label>right <input type="number" class="sm-right" step=".01"> s</label>
					<span class="sm-hint">length <span class="sm-length"></span> s</span>
					<span class="sm-space"></span>
					<button class="sm-listen" title="play this source alone, in loop at its own speed, bypassing the vocoder and the effects">listen</button>
					<button class="sm-reset" title="use the whole sample">reset</button>
					<button class="sm-freeze" title="cut the sample and add the silence for real: cannot be undone">freeze</button>
				</div>
				<div class="sm-row">
					<label>add silence <input type="number" class="sm-silence" min="0" max="${MAX_SILENCE}" step=".1" value="1"> s</label>
					<button class="sm-add" data-side="left">head</button>
					<button class="sm-add" data-side="right">tail</button>
					<button class="sm-add" data-side="both">both</button>
					<span class="sm-hint">not on a side that is cut: freeze first</span>
				</div>
			</fieldset>

			<div class="sm-row sm-sources">
				<select class="sm-load">
					<option value="">Load…</option>
					<option value="disk">from disk…</option>
					<option value="url">from URL…</option>
					<option value="random">random sample</option>
					<option value="realtime">realtime audio in…</option>
					<option value="buffered">buffered audio in…</option>
					<optgroup label="library"></optgroup>
				</select>
				<button class="sm-copy" data-from="y" data-to="x">Y → X</button>
				<button class="sm-copy" data-from="x" data-to="y">X → Y</button>
				<button class="sm-swap">swap X ⇄ Y</button>
				<button class="sm-rec" title="use the recording, in mono">rec → ${A}</button>
				<span class="sm-hint">or drop an audio file here</span>
			</div>

			<div class="sm-row sm-page sm-page-url">
				<input type="url" class="sm-url" placeholder="https://… (the server must allow CORS)">
				<button class="sm-url-load">load</button>
			</div>

			<div class="sm-page sm-page-input">
				<div class="sm-row">
					<b class="sm-input-mode"></b>
					<label><input type="radio" name="sm-channel" value="left"> left</label>
					<label><input type="radio" name="sm-channel" value="right"> right</label>
					<label><input type="radio" name="sm-channel" value="mix"> mix (L+R)</label>
					<label class="sm-seconds-label">buffer
						<input type="number" class="sm-seconds" min="${MIN_SECONDS}" max="${MAX_SECONDS}" step="1"> s</label>
					<button class="sm-apply">use as ${A} source</button>
				</div>
				<div class="sm-hint sm-input-hint"></div>
			</div>

			<div class="sm-error"></div>
		</div>`);

		// --- Load…: le voci con altri dati da chiedere aprono la loro riga
		const showPage = page => {
			$('.sm-page', m).hide();
			if (page)
				$('.sm-page-' + page, m).show();
		};
		const library = $('.sm-load optgroup', m);
		for (let { file, name } of demoWaves)
			$('<option></option>').attr('value', 'lib:' + file).text(name).appendTo(library);
		$('.sm-load', m).on('change', async function () {
			const what = $(this).val();
			$(this).val('');
			showPage(what == 'url' ? 'url' : what == 'realtime' || what == 'buffered' ? 'input' : null);
			if (what == 'disk') {
				let { name, content } = await view.loadFile('audio/*');
				_run(m, () => model.setWave(index, content, getFileName(name)));
			}
			else if (what == 'url')
				$('.sm-url', m).trigger('focus');
			else if (what == 'random')
				_run(m, () => model.randomWave(index));
			else if (what == 'realtime' || what == 'buffered') {
				cfg.mode = what;
				showInputMode();
			}
			else if (what.startsWith('lib:'))
				_run(m, () => model.loadWave(index, what.slice(4).replace('./', wavePrefix)));
		});

		const loadUrl = () => {
			let url = $('.sm-url', m).val().trim();
			if (url)
				_run(m, () => model.loadWave(index, url));
		};
		$('.sm-url-load', m).on('click', loadUrl);
		$('.sm-url', m).on('keydown', evt => {
			if (evt.key == 'Enter')
				loadUrl();
		});

		// --- ingresso audio: si applica col bottone
		const showInputMode = () => {
			const buffered = cfg.mode == 'buffered';
			$('.sm-input-mode', m).text(cfg.mode + ' audio in');
			$('.sm-seconds-label', m).toggle(buffered);
			$('.sm-input-hint', m).text((buffered
				? `records the last seconds of input; the ${A} position goes back in time (left = oldest, right = most recent)`
				: `always the most recent sound, about ${realtimeLatencyMs()} ms late; the ${A} position has no effect`)
				+ ' · the browser may ask permission to use the microphone');
		};
		$('input[name=sm-channel]', m).val([cfg.channel]).on('change', function () {
			cfg.channel = $(this).val();
		});
		$('.sm-seconds', m).val(cfg.seconds).on('change', function () {
			let s = Math.round(Number($(this).val()));
			cfg.seconds = s ? Math.min(Math.max(s, MIN_SECONDS), MAX_SECONDS) : 60;
			$(this).val(cfg.seconds);
		});
		$('.sm-apply', m).on('click', () => _run(m, () => model.setAudioInput(index, cfg)));

		// --- fra i canali e dalla registrazione
		$('.sm-copy', m).on('click', function () {
			_run(m, () => model.copySource($(this).attr('data-from'), $(this).attr('data-to')));
		});
		$('.sm-swap', m).on('click', () => _run(m, () => model.swapSources()));
		$('.sm-rec', m).on('click', () => _run(m, () => model.recordToWave(index)));

		// --- locatori e silenzi
		$('.sm-left', m).on('change', function () {
			_moveLocator('left', $(this).val() * audioContext.sampleRate);
		});
		$('.sm-right', m).on('change', function () {
			_moveLocator('right', $(this).val() * audioContext.sampleRate);
		});
		$('.sm-listen', m).on('click', () => model.isListening() ? model.stopListen() : model.startListen(index));
		$('.sm-reset', m).on('click', () => model.setWaveRange(index, 0, model.getWave(index).data.length));
		$('.sm-freeze', m).on('click', () => _run(m, () => model.freezeWave(index)));
		$('.sm-add', m).on('click', function () {
			const side = $(this).attr('data-side');
			const s = Math.min(Math.max(Number($('.sm-silence', m).val()), 0), MAX_SILENCE);
			const n = Math.round(s * audioContext.sampleRate);
			const { left, right } = model.getWave(index);
			model.setWaveRange(index, side == 'right' ? left : left - n, side == 'left' ? right : right + n);
		});

		_initLocatorDrag($('canvas', m));

		// droppabile tutta la modale, non solo la forma d'onda: un file lasciato
		// appena fuori finirebbe al browser, che lo aprirebbe al posto dell'app
		view.initWaveDrop(m, index);

		return m;
	}

	// esegue un'azione; se va male la modale dice perche'
	async function _run(m, action) {
		_showError(m, '');
		try {
			await action();
		} catch (e) {
			log(e);
			_showError(m, e.message || String(e));
		}
	}

	function _showError(m, text) {
		$('.sm-error', m).text(text).toggle(!!text);
	}

	// ritardo indicativo dell'ingresso realtime: mezza finestra di analisi e
	// mezzo hop (il centro del frame), il margine del punto di lettura (v.
	// REALTIME_MIN_SLACK in vocoder.js) e la scorta di 3 frame del worklet.
	// Esclusi i buffer di ingresso e uscita del dispositivo
	function realtimeLatencyMs() {
		const hop = fftSize / overlap;
		const samples = fftSize / 2 + hop / 2 + Math.max(hop, 3 * 512) + 3 * hop;
		return Math.round(samples / audioContext.sampleRate * 1000);
	}

	// ---------------------------------------------- stato della modale aperta

	// la sorgente index, i suoi locatori o la registrazione sono cambiati. I
	// bottoni di copia dipendono da entrambi i canali: si riallinea comunque
	function refresh(index) {
		if (!_isOpen())
			return;
		const m = $modal;
		const wave = model.getWave(current);
		const has = i => !!(model.getInputSource(i) || model.getWave(i));

		$('.sm-current-name', m).text(view.getWaveName(current) || '(none)');
		$('.sm-copy', m).each(function () {
			$(this).prop('disabled', !has($(this).attr('data-from')));
		});
		$('.sm-swap', m).prop('disabled', !has('x') || !has('y'));
		$('.sm-rec', m).prop('disabled', !model.canRecordToWave());
		$('.sm-edit', m).prop('disabled', !wave);
		$('.sm-listen', m).toggleClass('on', model.isListening());
		$('.sm-no-wave', m).text(wave ? '' : model.getInputSource(current) ? 'audio input: no waveform' : 'no sample');

		if (index == current && wave)
			viewport = _fitView(wave);
		_showLocators(wave);
		cancelAnimationFrame(cursorFrame);
		_moveCursor();
	}

	// cursore di listen: scorre finche' l'ascolto e' acceso
	function _moveCursor() {
		const pos = model.getListenPosition();
		const cursor = $('.sm-cursor', $modal).toggle(pos !== null);
		if (pos === null)
			return;
		const x = (pos - viewport.from) / (viewport.to - viewport.from) * $('canvas', $modal)[0].clientWidth;
		cursor.css('transform', `translateX(${x}px)`);
		cursorFrame = requestAnimationFrame(_moveCursor);
	}

	function _showLocators(wave) {
		const m = $modal;
		const secs = n => (n / audioContext.sampleRate).toFixed(3);
		$('.sm-left', m).val(wave ? secs(wave.left) : '');
		$('.sm-right', m).val(wave ? secs(wave.right) : '');
		$('.sm-length', m).text(wave ? secs(wave.right - wave.left) : '-');
		if (wave) {
			const cutLeft = wave.left > 0, cutRight = wave.right < wave.data.length;
			const moved = wave.left != 0 || wave.right != wave.data.length;
			$('.sm-reset, .sm-freeze', m).prop('disabled', !moved);
			$('.sm-add[data-side=left]', m).prop('disabled', cutLeft);
			$('.sm-add[data-side=right]', m).prop('disabled', cutRight);
			$('.sm-add[data-side=both]', m).prop('disabled', cutLeft || cutRight);
		}
		_draw(wave);
	}

	// sposta un locatore fermandolo contro l'altro
	function _moveLocator(side, pos) {
		const { left, right, minSection } = model.getWave(current);
		if (side == 'left')
			model.setWaveRange(current, Math.min(pos, right - minSection), right, !!dragging);
		else
			model.setWaveRange(current, left, Math.max(pos, left + minSection), !!dragging);
	}

	// ------------------------------------------------------------ forma d'onda

	// tutto il campione e i silenzi, piu' un margine
	function _fitView({ data, left, right }) {
		const from = Math.min(left, 0), to = Math.max(right, data.length);
		const margin = (to - from) * VIEW_MARGIN;
		return { from: from - margin, to: to + margin };
	}

	function _initLocatorDrag(canvas) {
		const c = canvas[0];
		const toX = pos => (pos - viewport.from) / (viewport.to - viewport.from) * c.clientWidth;
		const toPos = x => viewport.from + x / c.clientWidth * (viewport.to - viewport.from);
		// locatore sotto il mouse; se sono sovrapposti decide il lato
		const pick = (wave, x) => {
			const dl = Math.abs(x - toX(wave.left)), dr = Math.abs(x - toX(wave.right));
			if (Math.min(dl, dr) > GRAB)
				return null;
			return dl < dr || (dl == dr && x < toX(wave.left)) ? 'left' : 'right';
		};
		canvas.on('pointerdown', evt => {
			const wave = model.getWave(current);
			dragging = wave && pick(wave, evt.offsetX);
			if (dragging)
				c.setPointerCapture(evt.pointerId);
			else if (wave)
				model.seekListen(toPos(evt.offsetX));	// solo con listen acceso
		});
		canvas.on('pointermove', evt => {
			const wave = model.getWave(current);
			if (!dragging) {
				canvas.css('cursor', wave && pick(wave, evt.offsetX) ? 'ew-resize' : '');
				return;
			}
			if (!wave)
				return;
			const x = Math.min(Math.max(evt.offsetX, 0), c.clientWidth);
			let pos = toPos(x);
			for (let edge of [0, wave.data.length])
				if (Math.abs(x - toX(edge)) <= SNAP)
					pos = edge;
			_moveLocator(dragging, pos);
			_showLocators(model.getWave(current));
		});
		// al rilascio si rifanno pad e scala della vista (refresh, via model)
		canvas.on('pointerup pointercancel', () => {
			if (!dragging)
				return;
			dragging = null;
			const wave = model.getWave(current);
			if (wave)
				model.setWaveRange(current, wave.left, wave.right);
		});
	}

	// min e max per pixel: si rifanno solo se cambiano campione, vista o
	// larghezza, non a ogni movimento di un locatore
	function _getPeaks(data, width) {
		const { from, to } = viewport;
		if (peaks && peaks.data == data && peaks.from == from && peaks.to == to && peaks.width == width)
			return peaks;
		const min = new Float32Array(width), max = new Float32Array(width);
		const step = (to - from) / width;
		for (let p = 0; p < width; p++) {
			const i0 = Math.floor(from + p * step);
			const i1 = Math.min(Math.max(Math.floor(from + (p + 1) * step), i0 + 1), data.length);
			for (let i = Math.max(i0, 0); i < i1; i++) {
				if (data[i] < min[p]) min[p] = data[i];
				if (data[i] > max[p]) max[p] = data[i];
			}
		}
		peaks = { data, from, to, width, min, max };
		return peaks;
	}

	function _draw(wave) {
		const c = $('canvas', $modal)[0];
		const w = c.width = c.clientWidth, h = c.height = c.clientHeight;
		if (!wave || !w)
			return;
		const css = getComputedStyle(document.documentElement);
		const color = name => css.getPropertyValue(name).trim();
		const ctx = c.getContext('2d');
		const toX = pos => (pos - viewport.from) / (viewport.to - viewport.from) * w;
		const xl = toX(wave.left), xr = toX(wave.right);

		// sezione usata, silenzi compresi
		ctx.fillStyle = color('--tint-selected');
		ctx.fillRect(xl, 0, xr - xl, h);
		ctx.fillStyle = color('--border-panel');
		ctx.fillRect(0, h / 2, w, 1);

		const { min, max } = _getPeaks(wave.data, w);
		let peak = 0;
		for (let p = 0; p < w; p++)
			peak = Math.max(peak, -min[p], max[p]);
		const scale = peak ? (h / 2 - 4) / peak : 0;
		const used = color('--accent'), unused = color('--border-panel');
		for (let p = 0; p < w; p++) {
			ctx.fillStyle = p >= xl && p < xr ? used : unused;
			ctx.fillRect(p, h / 2 - max[p] * scale, 1, Math.max((max[p] - min[p]) * scale, 1));
		}

		ctx.font = 'bold 11px sans-serif';
		ctx.textBaseline = 'middle';
		ctx.textAlign = 'center';
		// le targhette stanno verso l'interno della sezione, una in alto e una in
		// basso: restano leggibili anche coi locatori vicini
		for (let [text, x, dx, y] of [['L', xl, 7, 8], ['R', xr, -7, h - 8]]) {
			ctx.fillStyle = color('--cursor');
			ctx.fillRect(x - 1, 0, 2, h);
			ctx.fillRect(x + dx - 7, y - 8, 14, 16);
			ctx.fillStyle = color('--on-accent');
			ctx.fillText(text, x + dx, y);
		}
	}

	return {
		init,
		open,
		refresh,
	};

})();
