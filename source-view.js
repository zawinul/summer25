//"use strict";
//
// source-view — scelta della sorgente dei canali X e Y: i pannelli "X source"
// / "Y source" della colonna di sinistra (nome della sorgente + bottone) e la
// modale che si apre da li' (o con Shift+X / Shift+Y).
//
// Una sorgente e' un campione (libreria demo, a caso, da disco, da URL, per
// drag&drop) oppure l'ingresso audio del browser (left / right / mix,
// buffered / realtime, lunghezza del buffer - v. audio-in.js).
//
// Il drag&drop di un file sul pannello, sulla barra del pad o dentro la
// modale passa da view.initWaveDrop(), come prima.

sourceView = (function () {

	function log() {
		let pars = ['source-view'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	const AXIS = { x: 'X', y: 'Y' };
	const MIN_SECONDS = 5, MAX_SECONDS = 300;

	// configurazione dell'ingresso audio proposta dalla modale, per canale;
	// all'apertura si riallinea a quella in uso (model.getInputSource)
	let inputConfig = {
		x: { channel: 'mix', mode: 'buffered', seconds: 60 },
		y: { channel: 'mix', mode: 'buffered', seconds: 60 },
	};

	let $modal = null;				// contenuto della modale, finche' e' aperta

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
		$modal = _build(index);
		view.openModal($modal, `${AXIS[index]} source`, null, 'Close').then(() => {
			$(document).off('keydown.source-view');
			$modal = null;
		});
		// Esc vale come Close: si esce senza aver cambiato niente. Il drop di un
		// file chiude la modale da view (closeModals), senza passare di qui: si
		// stacca un eventuale handler rimasto da quella volta
		$(document).off('keydown.source-view').on('keydown.source-view', evt => {
			if (evt.key == 'Escape') {
				evt.preventDefault();
				_close();
			}
		});
	}

	function _close() {
		$(document).off('keydown.source-view');
		view.closeModals();
		$modal = null;
	}

	function _build(index) {
		const A = AXIS[index];
		const cfg = inputConfig[index];
		const m = $(`<div class="source-modal">
			<div class="sm-current">current ${A} source: <b class="sm-current-name"></b></div>

			<div class="sm-kinds">
				<label class="sm-kind"><input type="radio" name="sm-kind" value="sample">
					<b>Sample</b>
					<span class="sm-hint">an audio file; the ${A} position of the pad picks the point to play</span>
				</label>
				<label class="sm-kind"><input type="radio" name="sm-kind" value="input">
					<b>Audio input</b>
					<span class="sm-hint">the live sound from the microphone / line in selected in the browser's settings</span>
				</label>
			</div>

			<div class="sm-page sm-sample">
				<div class="sm-grid">
					<label>random</label>
					<div><button class="sm-random">pick a random demo sample</button></div>

					<label>library</label>
					<div><select class="sm-library"><option value="">choose a demo sample…</option></select></div>

					<label>your disk</label>
					<div><button class="sm-disk">open an audio file…</button></div>

					<label>URL</label>
					<div class="sm-url-row">
						<input type="url" class="sm-url" placeholder="https://… (the server must allow CORS)">
						<button class="sm-url-load">load</button>
					</div>

					<label>drag&amp;drop</label>
					<div class="sm-drop draggable">drop an audio file here (or anywhere in this window)</div>
				</div>
				<div class="sm-hint">any choice above replaces the ${A} source right away and closes this window</div>
			</div>

			<div class="sm-page sm-input">
				<div class="sm-grid">
					<label>channel</label>
					<div class="sm-options">
						<label><input type="radio" name="sm-channel" value="left"> left</label>
						<label><input type="radio" name="sm-channel" value="right"> right</label>
						<label><input type="radio" name="sm-channel" value="mix"> mix (L+R)</label>
					</div>

					<label>mode</label>
					<div class="sm-options sm-modes">
						<label><input type="radio" name="sm-mode" value="buffered"> <b>buffered</b>
							<span class="sm-hint">records the last seconds of input; the ${A} position goes back in time
							(left = oldest, right = most recent)</span></label>
						<label><input type="radio" name="sm-mode" value="realtime"> <b>realtime</b>
							<span class="sm-hint">always the most recent sound; the ${A} position has no effect on this source</span></label>
					</div>

					<label class="sm-seconds-label">buffer length</label>
					<div class="sm-seconds-row">
						<input type="number" class="sm-seconds" min="${MIN_SECONDS}" max="${MAX_SECONDS}" step="1"> seconds
					</div>
				</div>
				<div class="sm-apply-row">
					<button class="sm-apply">use the audio input as ${A} source</button>
					<span class="sm-hint sm-apply-hint"></span>
				</div>
			</div>

			<div class="sm-error"></div>
		</div>`);

		$('.sm-current-name', m).text(view.getWaveName(index) || '(none)');

		// pagina iniziale: quella della sorgente attuale
		const current = model.getInputSource(index);
		if (current)
			Object.assign(cfg, current);
		const showPage = kind => {
			$('input[name=sm-kind]', m).val([kind]);
			$('.sm-sample', m).toggle(kind == 'sample');
			$('.sm-input', m).toggle(kind == 'input');
			_showError(m, '');
		};
		$('input[name=sm-kind]', m).on('change', function () {
			showPage($(this).val());
		});
		showPage(current ? 'input' : 'sample');

		// --- campioni: ogni scelta e' gia' la conferma
		$('.sm-random', m).on('click', () => _loadAndClose(m, () => model.randomWave(index)));

		const library = $('.sm-library', m);
		for (let { file, name } of demoWaves)
			$('<option></option>').attr('value', file).text(name).appendTo(library);
		library.on('change', function () {
			let file = $(this).val();
			if (file)
				_loadAndClose(m, () => model.loadWave(index, file.replace('./', wavePrefix)));
		});

		$('.sm-disk', m).on('click', async () => {
			let { name, content } = await view.loadFile('audio/*');
			if (name != null)
				_loadAndClose(m, () => model.setWave(index, content, getFileName(name)));
		});

		const loadUrl = () => {
			let url = $('.sm-url', m).val().trim();
			if (url)
				_loadAndClose(m, () => model.loadWave(index, url));
		};
		$('.sm-url-load', m).on('click', loadUrl);
		$('.sm-url', m).on('keydown', evt => {
			if (evt.key == 'Enter')
				loadUrl();
		});

		// droppabile tutta la modale, non solo il riquadro: un file lasciato
		// appena fuori finirebbe al browser, che lo aprirebbe al posto dell'app
		view.initWaveDrop(m, index);

		// --- ingresso audio: si applica col bottone
		$('input[name=sm-channel]', m).val([cfg.channel]).on('change', function () {
			cfg.channel = $(this).val();
		});
		const showMode = () => {
			let buffered = cfg.mode == 'buffered';
			$('.sm-seconds-label, .sm-seconds-row', m).toggle(buffered);
			$('.sm-apply-hint', m).text('the browser may ask permission to use the microphone'
				+ (buffered ? '' : ` · about ${realtimeLatencyMs()} ms of delay at fftsize ${fftSize}`));
		};
		$('input[name=sm-mode]', m).val([cfg.mode]).on('change', function () {
			cfg.mode = $(this).val();
			showMode();
		});
		showMode();
		$('.sm-apply', m).on('click', () => _applyAndClose(m, () => model.setAudioInput(index, cfg)));
		$('.sm-seconds', m).val(cfg.seconds).on('change', function () {
			let s = Math.round(Number($(this).val()));
			cfg.seconds = isFinite(s) ? Math.min(Math.max(s, MIN_SECONDS), MAX_SECONDS) : 60;
			$(this).val(cfg.seconds);
		});

		return m;
	}

	// carica un campione; se va male la modale resta aperta e dice perche'
	function _loadAndClose(m, load) {
		return _applyAndClose(m, load, 'could not load the sample');
	}

	async function _applyAndClose(m, apply, what = 'could not open the audio input') {
		_showError(m, '');
		try {
			await apply();
			_close();
		} catch (e) {
			log(what, e);
			_showError(m, `${what}: ${e.message || e}`);
		}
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

	function _showError(m, text) {
		$('.sm-error', m).text(text).toggle(!!text);
	}

	return {
		init,
		open,
	};

})();
