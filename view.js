//"use strict";
//
// view — wiring DOM, modali, tastiera, canvas dei meter, bootstrap
// dell'applicazione. I parametri restano nei controlli [par] (letti/scritti
// via $par/$parval): questo file non introduce uno store separato, si limita
// a leggerli/scriverli per conto della view.

let vertical = window.innerHeight > window.innerWidth;

//const $par = parameterName => $('[par="'+parameterName+'"]');
function $par(parameterNames, container) {
	let expList = parameterNames.split(',').map(x => `[par="${x.trim()}"]`);
	return $(expList.join(','), container);
}

function $parval(name, container) {
	let ctrl = $(`[par="${name}"]`, container);
	let v = ctrl.val();
	if (ctrl.attr('isString') !== undefined)
		return v;
	if (ctrl.attr('isBoolean') !== undefined)
		return (v == '1' || v == 'true');

	// is Number
	return v - 0;
}

const wlabel = x => x ? x.replace(/_/g, ' ').replace(/-/g, ' ') : ''

function getFileName(path) {
	try {
		let p = path.split('/');
		p = p[p.length - 1];
		p = p.split('\\');
		p = p[p.length - 1];
		p = p.split('.');
		p = p.slice(0, p.length - 1).join('.');
		return p;
	}
	catch (e) {
		console.log(e);
		return '';
	}
}

function getUrlParams() {
	let p = {}
	let urlParams = new URLSearchParams(window.location.search);
	for (let param of urlParams.entries()) {
		p[param[0]] = param[1];
	}
	return p;
}
const urlParams = getUrlParams();

view = (function () {

	function log() {
		let pars = ['view'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	let loadPresetDiv;

	const blue = '#007bff', contourColor = '#e8590c';

	async function init() {

		// la classe .vertical sul body arrivava solo al primo resize: il primo
		// layout (telefono in verticale, finestra stretta) partiva sbagliato
		updateVertical();
		demoWaves = await fetch('data/waves/demoWaves.json').then(r => r.json())
		await initUI();
		mousepad.init();
		await model.initAudio();
		// il recorder esiste solo dopo initAudio()
		syncCanvasBuffers();
		setMeterSampleRate(audioContext.sampleRate);
		// tab spectral: dopo initAudio (asse fino alla Nyquist) e customEdit.init
		// (label di p1..p8); niente tab sulla situazione mobile
		if (window.APP_SITUATION != 'mobile')
			spectralView.init();
		initVuMeter();
		// un merge e un effetto custom sono sempre in onda: all'apertura si parte
		// dai preset neutri di libreria, mix e bypass
		// (v. custom-merge-edit.js/custom-effect-edit.js applyDefault).
		// Con ?nomerge/?noeffect si salta anche questo: niente viene mai
		// compilato, worker e worklet restano sul crossfade/pan cablati
		if (!window.APP_NO_MERGE)
			await customEdit.applyDefault();
		if (!window.APP_NO_EFFECT)
			await customEffectEdit.applyDefault();
		model.onMergeMixChange();
		mousepad.updateEffectsParams();
		mousepad.updateMotionParams();

		initKeys();
	}

	async function initUI() {
		$('#btn-pause').on('click', togglePauseUI);
		initMeterZoom();
		$par('amp').on('input', function () {
			const value = parseFloat($(this).val());
			model.setAmp(value);
			$('#amp-value, .transport-mirror .tm-amp-value').text(value.toFixed(1) + ' dB');
			$('.transport-mirror .tm-amp').val(value);
		});

		// merge-mode e' il selettore di preset della custom merge: se ne occupa
		// customEdit.init() (bind del 'change' e popolamento delle option)
		$par("merge-mix").on('input change', function () {
			model.onMergeMixChange();
			$('.transport-mirror .tm-mix').val($(this).val());
		});

		loadPresetDiv = $('#modal-load-preset').detach();
		$('#save-preset').on('click', function (evt) {
			evt.stopPropagation();
			evt.preventDefault();
			model.savePreset();
			return false;
		});
		$('#load-preset').on('click', evt => openModal(loadPresetDiv, "Load a preset", null, "Close"));
		$('#load-preset-button', loadPresetDiv).on('click', async function (evt) {
			let { name, content } = await loadFile("s25");
			if (name != null) {
				let ok = model.restoreBytes(content);
				if (ok) {
					showPresetName(getFileName(name));
				}
				mousepad.setMode('drag', true);
				closeModals();
			}
		})
		let presetlist = await fetch('data/presets/list.json');
		presetlist = await presetlist.json();
		let listContainer = $('#select-preset', loadPresetDiv);
		for (let p of presetlist) {
			$(`<option value="${p.file}">${p.name}</option>`).appendTo(listContainer)
		}
		listContainer.val(null).on('change', async function () {
			let file = $(this).val();
			if (file) {

				let url = `data/presets/${file}.s25`
				await model.loadPreset(url);
				closeModals();
			}
		});
		// sorgenti X e Y: pannello e modale in source-view.js; il drop di un
		// file sulla riga del pannello o sulla barra del pad carica un campione e basta
		sourceView.init();
		initWaveDrop($('#top-drop-bar,.source-panel .wx'), 'x');
		initWaveDrop($('#left-drop-bar,.source-panel .wy'), 'y');

		let p = loadPresetDiv.add('#preset-area');
		initDragAndDrop(p, onDropFile, onDropFileContent, 'preset');

		let content = $('.help-on-line .content');
		$.get("data/help/help-ita.html", function (data) {
			content.append(data);
		});
		$.get("data/help/help-eng.html", function (data) {
			content.append(data);
		});
		content.on('click', '.switch img', function () {
			let lang = $(this).attr('lang');
			content.attr('lang', lang);
		});
		onResize();
		if (urlParams.preset) {
			async function f() {
				await new Promise(resolve => setTimeout(resolve, 500));
				await model.loadPresetByName(urlParams.preset);
				await new Promise(resolve => setTimeout(resolve, 500));
				if (urlParams.autoplay != undefined)
					togglePauseUI();
			};
			f(); // no await
		}

		if (urlParams.debug != undefined)
			$('.debug-panel').removeClass('hidden');

		// bottoni a due stati del pannello debug: bypass della richiesta di nuovi
		// frame e dell'intera generazione audio nel worklet - servono a isolare i
		// glitch su cellulare (v. setOscDebugFlags() in model.js). Il bind e'
		// delegato su document cosi' regge anche se il frammento HTML viene
		// reiniettato, e lo stato vero letto dal worklet torna nel pannello come
		// w.frames/w.audio (v. monitor() in vocoder-osc.worklet.js)
		$(document).on('click', '.debug-toggle', function (evt) {
			evt.preventDefault();
			let btn = $(this);
			let on = !btn.hasClass('on');
			btn.toggleClass('on', on);
			btn.text(`${btn.attr('data-label')}: ${on ? 'ON' : 'OFF'}`);
			model.setOscDebugFlags({
				framesEnabled: $('#debug-frames').hasClass('on'),
				audioEnabled: $('#debug-audio').hasClass('on')
			});
		});

		$('#btn-rec').on('click', () => model.toggleRecording());

		$('#rec-clear').on('click', function (evt) {
			recorder.clear();
		});
		$('#rec-save').on('click', function (evt) {
			recorder.downloadBlob();

		});

		await customEdit.init();
		await customEffectEdit.init();

		midiModel.init();
		midiView.init();
		audioDevices.init();

	}

	// Toggle audio pause/resume then refresh the button label.
	function togglePauseUI() {
		model.togglePause();
		$('#btn-pause-text, .transport-mirror .tm-pause-text').text(isSuspended ? 'play' : 'pause');
	}

	// Copia gemella di play/pause, volume e mix per l'header del code editor
	// (custom merge / custom effect), cosi' non serve chiudere la modale per
	// fermare l'audio. Nessun attributo par: il valore vero resta negli slider
	// [par=amp] e [par=merge-mix] (preset compresi), le copie li pilotano e
	// vengono riallineate dagli handler qui sopra. Il mix passa da paramStore
	// perche' il suo handler legge da li' e un trigger jQuery non raggiunge il
	// listener nativo dello store. Creata a ogni apertura, sparisce con la modale.
	function buildTransportMirror() {
		const amp = $par('amp');
		const mix = $par('merge-mix');
		const box = $('<div class="transport-mirror"></div>');
		$('<button type="button" class="tm-pause" title="play / pause"><span class="tm-pause-text"></span></button>')
			.on('click', togglePauseUI)
			.appendTo(box);
		$('<span class="tm-vol">🕩</span>').appendTo(box);
		$('<input type="range" class="tm-amp">')
			.attr({ min: amp.attr('min'), max: amp.attr('max'), step: amp.attr('step'), list: amp.attr('list') })
			.val(amp.val())
			.on('input', function () {
				amp.val($(this).val()).trigger('input');
			})
			.appendTo(box);
		$('<span class="tm-amp-value"></span>').appendTo(box);
		$('<span class="tm-side">X</span>').appendTo(box);
		$('<input type="range" class="tm-mix" title="mix">')
			.attr({ min: mix.attr('min'), max: mix.attr('max'), step: mix.attr('step'), list: mix.attr('list') })
			.val(mix.val())
			.on('input', function () {
				paramStore.set('merge-mix', Number($(this).val()), { source: 'mirror' });
			})
			.appendTo(box);
		$('<span class="tm-side">Y</span>').appendTo(box);
		$('.tm-pause-text', box).text(isSuspended ? 'play' : 'pause');
		$('.tm-amp-value', box).text(parseFloat(amp.val()).toFixed(1) + ' dB');
		return box;
	}

	function setRecordingIndicator(on) {
		$('body').toggleClass('recording', on);
	}

	function spinnerOn() {
		$('#spinner-overlay').show();
	}

	function spinnerOff() {
		$('#spinner-overlay').hide();
	}

	function showWaveName(index, name) {
		let sel = index == 'y' ? '.ywavename' : '.xwavename';
		$(sel).text(wlabel(name));
	}

	function getWaveName(index) {
		let sel = index == 'y' ? '.ywavename' : '.xwavename';
		return $(sel).text();
	}

	function showPresetName(name) {
		presetName = name;
		$('#preset-area .name').text(name);
	}

	function onDropFile(file, params) {
		if (params == 'wavex' || params == 'wavey') {
			if (!file.type.startsWith("audio/")) {
				alert("Il file non è un audio!");
				return false;
			}
		}
		spinnerOn();
	}

	async function onDropFileContent(file, bytes, params) {
		// un campione lasciato sulla modale delle sorgenti la tiene aperta
		if (params == 'preset')
			closeModals();
		spinnerOn();
		try {
			if (params == 'wavex') {
				await model.setWave('x', bytes, getFileName(file.name));
			}
			if (params == 'wavey') {
				await model.setWave('y', bytes, getFileName(file.name));
			}
			if (params == 'preset') {
				let ok = model.restoreBytes(bytes);
				if (ok) {
					showPresetName(getFileName(file.name));
					mousepad.setMode('drag', true);
				}
			}
		} catch (e) {
			// tipicamente un file che decodeAudioData non sa leggere: la
			// sorgente resta quella di prima
			console.warn('drop fallito', e);
		} finally {
			spinnerOff();
		}
	}

	function loadFile(acceptedExtensions = null) {
		return new Promise((resolve, reject) => {
			// crea l'input al volo
			const input = document.createElement("input");
			input.type = "file";
			if (acceptedExtensions)
				input.accept = acceptedExtensions;

			input.style.display = "none";

			document.body.appendChild(input);

			input.addEventListener("change", () => {
				const file = input.files[0];
				if (!file) {
					document.body.removeChild(input);
					return { name: null, content: null }
				}

				spinnerOn();
				const reader = new FileReader();
				reader.onload = e => {
					const arrayBuffer = e.target.result;
					spinnerOff();
					resolve({
						name: file.name,
						content: arrayBuffer
					});
					document.body.removeChild(input);
				};
				reader.onerror = err => {
					spinnerOff();
					reject(err);
					document.body.removeChild(input);
				};

				reader.readAsArrayBuffer(file);
			});

			// apri il file selector
			input.click();
		});
	}

	// drop di un file audio come campione del canale index ('x' | 'y'): pannelli,
	// barre del pad e zona di drop della modale delle sorgenti
	function initWaveDrop(div, index) {
		initDragAndDrop(div, onDropFile, onDropFileContent, 'wave' + index);
	}

	function initDragAndDrop(div, onFile, onFileContent, params) {
		div.addClass('_drag_initialized_');
		div.on('dragover', e => {
			e.preventDefault();
			let container = $(e.target).closest('.draggable');
			container.toggleClass('dragover', true);
		});

		div.on('dragleave', e => {
			e.preventDefault();
			let container = $(e.target).closest('.draggable');
			container.toggleClass('dragover', false);
		});

		div.on('drop', async e => {
			e.preventDefault();
			let container = $(e.target).closest('.draggable');
			container.toggleClass('dragover', false);
			div.toggleClass('dragover', false);

			const files = e.originalEvent.dataTransfer.files;
			if (files.length > 0) {
				const file = files[0];
				if (onFile) {
					let ret = onFile(file, params);
					if (ret === false)
						return;
				}
				const arrayBuffer = await file.arrayBuffer();
				if (onFileContent) {
					let ret = onFileContent(file, arrayBuffer, params);
					if (ret === false)
						return;
				}
			}
		})
	}

	// Zoom dei meter: due slider sotto i tre grafici (.meter-zoom), comuni a
	// tutti e tre cosi' X, Y e merged restano confrontabili a colpo d'occhio.
	// - X: frequenza massima, come numero di nota (semitoni, 69 = la 440 Hz).
	//   L'asse e' in semitoni e la mappatura la fa il worker, quindi va passata
	//   nella graph-data-request (getMeterMaxFreq(), v. model.js)
	// - Y: guadagno di disegno in dB su una dinamica fissa (METER_RANGE_DB):
	//   alzarlo porta in vista i suoni deboli. Il worker non ne sa niente
	// Preferenza del singolo browser, non del preset: sta in localStorage.
	const METER_ZOOM_KEY = 'summer25-meter-zoom';
	// 0 dB: magnitudine di una sinusoide a piena scala nella FFT di analisi
	// (finestra di Hamming non normalizzata, media 0.54 -> 0.54 * N/2)
	const METER_REF = fftSize * .27;
	let meterMaxNote = 137;
	const METER_RANGE_DB = 60;
	let meterGainDb = 24;
	let lastMeterData = null;
	// estremo sinistro dell'asse X, copia di GRAPH_MIN_FREQ in vocoder.js:
	// serve solo alla griglia
	const meterMinFreq = 55;

	const noteToFreq = n => 440 * Math.pow(2, (n - 69) / 12);
	const freqToNote = f => 69 + 12 * Math.log2(f / 440);

	function initMeterZoom() {
		try {
			let saved = JSON.parse(localStorage.getItem(METER_ZOOM_KEY));
			if (saved) {
				if (isFinite(saved.maxNote))
					meterMaxNote = saved.maxNote;
				if (isFinite(saved.gainDb))
					meterGainDb = saved.gainDb;
			}
		} catch (e) { }
		$('.meter-zoom .mz-freq').val(meterMaxNote).on('input', function () {
			meterMaxNote = Number($(this).val());
			onMeterZoomChange();
		});
		$('.meter-zoom .mz-db').val(meterGainDb).on('input', function () {
			meterGainDb = Number($(this).val());
			onMeterZoomChange();
			// a motore fermo non arrivano frame: lo zoom Y si puo' ridisegnare
			// subito sui dati che ci sono
			if (lastMeterData)
				drawMeters(lastMeterData);
		});
		showMeterZoom();
	}

	// il fondo scala dello slider X e' la Nyquist, nota solo con l'AudioContext
	function setMeterSampleRate(sampleRate) {
		let $f = $('.meter-zoom .mz-freq');
		let max = Math.floor(freqToNote(sampleRate / 2));
		let wasMax = meterMaxNote >= Number($f.attr('max'));
		$f.attr('max', max);
		if (wasMax || meterMaxNote > max)
			meterMaxNote = max;
		$f.val(meterMaxNote);
		showMeterZoom();
	}

	function onMeterZoomChange() {
		showMeterZoom();
		try {
			localStorage.setItem(METER_ZOOM_KEY, JSON.stringify({ maxNote: meterMaxNote, gainDb: meterGainDb }));
		} catch (e) { }
	}

	function showMeterZoom() {
		let f = noteToFreq(meterMaxNote);
		$('.meter-zoom .mz-freq-value').text(f >= 1000 ? (f / 1000).toFixed(1) + 'k' : Math.round(f));
		$('.meter-zoom .mz-db-value').text('+' + meterGainDb + 'dB');
	}

	function getMeterSize() {
		return Math.round($('.meter .cx').width());
	}

	function getMeterMaxFreq() {
		return noteToFreq(meterMaxNote);
	}

	function drawMeters(data) {
		lastMeterData = data;
		// data.cx/cy/cm sono presenti solo se il preset in onda li ha assegnati
		// (contourDisplay): drawCountour non disegna nulla quando mancano
		drawMeter($('.meter .cx')[0], data.x, 'X', blue);
		drawCountour($('.meter .cx')[0], data.cx, contourColor);

		drawMeter($('.meter .cy')[0], data.y, 'Y', blue);
		drawCountour($('.meter .cy')[0], data.cy, contourColor);

		drawMeter($('.meter .cxy')[0], data.m, 'merged', blue);
		drawCountour($('.meter .cxy')[0], data.cm, contourColor);
	}

	// magnitudine -> y in pixel sul canvas alto h: -meterGainDb in cima,
	// METER_RANGE_DB piu' in basso (e sotto, silenzio compreso) sul fondo
	function meterY(v, h) {
		let db = 20 * Math.log10(v / METER_REF) + meterGainDb;
		if (!(db > -METER_RANGE_DB))
			return h;
		return Math.max(0, -db / METER_RANGE_DB) * h;
	}

	// griglia leggera: una verticale per ogni la (55, 110, 220, 440 Hz, ...),
	// stessa mappatura in semitoni di getGraphData() nel worker, e
	// un'orizzontale ogni 12 dB di livello assoluto (0, -12, -24 dB, ...): col
	// guadagno le righe scorrono insieme allo spettro
	function drawMeterGrid(ctx, w, h) {
		ctx.strokeStyle = '#dcdcdc';
		ctx.beginPath();
		let fmax = noteToFreq(meterMaxNote);
		if (fmax > meterMinFreq) {
			let span = Math.log(fmax / meterMinFreq);
			for (let f = 27.5; f < fmax; f *= 2) {
				if (f <= meterMinFreq)
					continue;
				let x = Math.round(w * Math.log(f / meterMinFreq) / span) + .5;
				ctx.moveTo(x, 0);
				ctx.lineTo(x, h);
			}
		}
		const step = 12;
		for (let db = Math.ceil(meterGainDb / step) * step; db < meterGainDb + METER_RANGE_DB; db += step) {
			if (db <= meterGainDb)
				continue;
			let y = Math.round((db - meterGainDb) / METER_RANGE_DB * h) + .5;
			ctx.moveTo(0, y);
			ctx.lineTo(w, y);
		}
		ctx.stroke();
	}

	function drawMeter(canvas, data, title, color) {
		let w = canvas.width, h = canvas.height;
		let ctx = canvas.getContext('2d');
		ctx.clearRect(0, 0, w, h);
		drawMeterGrid(ctx, w, h);

		ctx.font = "20px Arial";
		ctx.textAlign = "right";  // allinea a destra rispetto alla x data
		ctx.textBaseline = "top"; // il punto di riferimento verticale è il top del testo

		ctx.fillStyle = blue;
		ctx.fillText(title, w - 5, 5);

		if (!data)
			return;
		ctx.strokeStyle = color;
		ctx.beginPath();
		for (let i = 0; i < data.length; i++) {
			let ypos = meterY(data[i], h);
			if (ypos >= h)
				continue;
			ctx.moveTo(i + .5, h);
			ctx.lineTo(i + .5, ypos);
		}
		ctx.stroke();
	}

	// VU meter digitale dell'uscita (canvas #vu-meter sotto lo slider del
	// volume, nella cornice .vu-box): picco di campione L/R da
	// model.getOutputPeaks(), scala in dBFS da VU_MIN_DB a VU_MAX_DB a
	// segmenti di VU_SEG_DB con lo 0 marcato, colori da banco (verde, giallo,
	// arancio, rosso oltre lo 0) ma attenuati, peak hold e spia CLIP che resta
	// accesa finche' non si clicca il meter
	const VU_MIN_DB = -48, VU_MAX_DB = 6, VU_SEG_DB = 3;
	const VU_FALL_DB_S = 24, VU_HOLD_MS = 1500, VU_HOLD_FALL_DB_S = 12;
	const VU_LABELS = [-48, -36, -24, -12, -6, 0, 6];
	const VU_CLIP_W = 30;
	let vuFont;

	function initVuMeter() {
		let canvas = $('#vu-meter')[0];
		if (!canvas)
			return;
		let level = [VU_MIN_DB, VU_MIN_DB];
		let hold = [VU_MIN_DB, VU_MIN_DB];
		let holdTime = [0, 0];
		let clip = false;
		let last = performance.now();
		$(canvas).on('click', () => clip = false);
		vuFont = '9px ' + getComputedStyle(document.body).getPropertyValue('--font-sans');

		function frame(now) {
			requestAnimationFrame(frame);
			// display:none (mobile) o modale a tutto schermo: niente da disegnare
			if (canvas.clientWidth == 0)
				return;
			let dt = Math.min((now - last) / 1000, .1);
			last = now;
			let peaks = model.getOutputPeaks();
			for (let ch = 0; ch < 2; ch++) {
				if (peaks[ch] >= 1)
					clip = true;
				let db = peaks[ch] > 0 ? 20 * Math.log10(peaks[ch]) : -Infinity;
				// salita istantanea, discesa a velocita' costante
				level[ch] = Math.max(db, level[ch] - VU_FALL_DB_S * dt, VU_MIN_DB);
				if (level[ch] >= hold[ch]) {
					hold[ch] = level[ch];
					holdTime[ch] = now;
				}
				else if (now - holdTime[ch] > VU_HOLD_MS)
					hold[ch] = Math.max(level[ch], hold[ch] - VU_HOLD_FALL_DB_S * dt);
			}
			drawVuMeter(canvas, level, hold, clip);
		}
		requestAnimationFrame(frame);
	}

	// colore del segmento che parte da db: acceso / spento
	function vuColor(db, lit) {
		if (!lit)
			return '#dfe3e8';
		if (db >= 0)
			return '#e5484d';
		if (db >= -3)
			return '#f59532';
		if (db >= -12)
			return '#f2c94c';
		return '#5bb974';
	}

	function drawVuMeter(canvas, level, hold, clip) {
		let dpr = window.devicePixelRatio || 1;
		let cw = canvas.clientWidth, ch = canvas.clientHeight;
		if (canvas.width != Math.round(cw * dpr) || canvas.height != Math.round(ch * dpr)) {
			canvas.width = Math.round(cw * dpr);
			canvas.height = Math.round(ch * dpr);
		}
		let ctx = canvas.getContext('2d');
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx.clearRect(0, 0, cw, ch);

		const top = 1, barH = 7, gap = 4, segGap = 2;
		let x0 = 12, x1 = cw - VU_CLIP_W - 8;
		let xOf = db => x0 + (db - VU_MIN_DB) / (VU_MAX_DB - VU_MIN_DB) * (x1 - x0);
		let nseg = Math.round((VU_MAX_DB - VU_MIN_DB) / VU_SEG_DB);
		let segW = (x1 - x0) / nseg;

		ctx.font = vuFont;
		ctx.textBaseline = 'middle';
		for (let c = 0; c < 2; c++) {
			let y = top + c * (barH + gap);
			ctx.fillStyle = '#9aa0a6';
			ctx.textAlign = 'left';
			ctx.fillText(c == 0 ? 'L' : 'R', 0, y + barH / 2 + .5);
			// il segmento di peak hold e' quello che contiene hold[c]
			let holdSeg = hold[c] > VU_MIN_DB ? Math.min(nseg - 1, Math.floor((hold[c] - VU_MIN_DB) / VU_SEG_DB)) : -1;
			for (let i = 0; i < nseg; i++) {
				let db = VU_MIN_DB + i * VU_SEG_DB;
				ctx.fillStyle = vuColor(db, level[c] > db || i == holdSeg);
				ctx.beginPath();
				ctx.roundRect(x0 + i * segW, y, segW - segGap, barH, 2);
				ctx.fill();
			}
		}

		// scala: tacche sotto le barre, quella dello 0 piu' lunga e scura
		let barsBottom = top + 2 * barH + gap;
		let ty = barsBottom + 10;
		ctx.textAlign = 'center';
		for (let db of VU_LABELS) {
			// le tacche cadono sull'inizio di un segmento: centrate nello spazio fra due
			let x = Math.round(xOf(db) - segGap / 2) - .5;
			let zero = db == 0;
			ctx.fillStyle = zero ? '#333' : '#c4c9cf';
			ctx.fillRect(x, barsBottom + 1, 1, zero ? 4 : 2);
			ctx.fillStyle = zero ? '#333' : db > 0 ? '#e5484d' : '#8a9096';
			ctx.font = (zero ? 'bold ' : '') + vuFont;
			ctx.fillText(zero ? '0 dB' : db > 0 ? '+' + db : String(db), x, ty);
		}

		// spia CLIP, alta quanto le due barre
		let cx = cw - VU_CLIP_W;
		ctx.beginPath();
		ctx.roundRect(cx + .5, top + .5, VU_CLIP_W - 1, barsBottom - top - 1, 4);
		ctx.fillStyle = clip ? '#e5484d' : '#eef0f3';
		ctx.fill();
		ctx.strokeStyle = clip ? '#c9373c' : '#d3d7dc';
		ctx.lineWidth = 1;
		ctx.stroke();
		ctx.fillStyle = clip ? '#fff' : '#b0b5bb';
		ctx.font = 'bold ' + vuFont;
		ctx.fillText('CLIP', cx + VU_CLIP_W / 2, top + (barsBottom - top) / 2 + .5);
	}

	function drawCountour(canvas, data, color) {
		if (!data)
			return;
		let h = canvas.height;
		let ctx = canvas.getContext('2d');
		ctx.beginPath();
		for (let i = 0; i < data.length; i++) {
			let ypos = meterY(data[i], h);
			if (i == 0)
				ctx.moveTo(i, ypos);
			else
				ctx.lineTo(i, ypos);
		}
		// linea spessa con un alone chiaro sotto, perche' si stacchi dalle
		// barre blu dello spettro
		ctx.save();
		ctx.lineJoin = 'round';
		ctx.strokeStyle = 'rgba(255, 255, 255, .8)';
		ctx.lineWidth = 4;
		ctx.stroke();
		ctx.strokeStyle = color;
		ctx.lineWidth = 2;
		ctx.stroke();
		ctx.restore();
	}

	// modal
	function openModal(div, captionText = "Confermi?", btnOkText = "OK", btnCancelText = "Cancel") {
		return new Promise((resolve) => {
			const overlay = $('<div class="modal-overlay"></div>');
			const modal = $('<div class="modal-window"></div>').appendTo(overlay);
			const caption = $('<div class="modal-caption"></div>').text(captionText).appendTo(modal);
			const content = div.addClass('detachable').appendTo(modal);
			const buttons = $('<div class="modal-buttons"></div>').appendTo(modal);

			if (btnOkText) {
				const btnOk = $('<button>' + btnOkText + '</button>').appendTo(buttons);
				btnOk.on("click", () => {
					closeModals();
					resolve(true);
				});
			}
			if (btnCancelText) {
				const btnCancel = $('<button>' + btnCancelText + '</button>').appendTo(buttons);
				btnCancel.on("click", () => {
					closeModals();
					resolve(false);
				});
			}

			$('body').append(overlay);
		});
	}

	function closeModals() {
		$('.modal-overlay .detachable').detach();
		$('.modal-overlay').remove();
		model.stopListen();
	}

	function initKeys() {
		$(document).on('keydown', evt => {
			if (customEdit.onKey(evt))
				return;
			let target = evt.target;
			if (target.tagName == 'INPUT' || target.tagName == 'TEXTAREA' || $(target).is('[contenteditable]'))
				return;
			let c = (evt.key || '').toLowerCase();
			console.log(`key: [${c}]`, evt.shiftKey)
			if (('[p][d][m][s][q][e][x][y][#][f1][#][tab]').indexOf(c) >= 0)
				evt.preventDefault();

			if (c == 'x' && evt.altKey) model.randomWave('x');
			else if (c == '#')
				$('.debug-panel').toggleClass('hidden');
			else if (c == 'y' && evt.altKey) model.randomWave('y');
			else if (c == 'x' && evt.shiftKey) sourceView.open('x');
			else if (c == 'y' && evt.shiftKey) sourceView.open('y');
			else if (c == 'p' && evt.shiftKey) $('#load-preset').trigger('click')

			else if (c == 'p' || c == ' ') togglePauseUI();
			else if (c == 'd') mousepad.setMode('drag');
			else if (c == 'e') mousepad.setMode('effects');
			else if (c == 'm') mousepad.setMode('motion');
			else if (c == 's' && window.APP_SITUATION != 'mobile') mousepad.setMode('spectral');
			else if (c == 'q' && window.APP_SITUATION != 'mobile') mousepad.setMode('eq');
			else if (c == 'f1') mousepad.setMode('help');
			else if (c == 'tab') {
				const nextmode = window.APP_SITUATION == 'mobile'
					? { drag: 'motion', motion: 'effects', effects: 'help', help: 'drag' }
					: { drag: 'motion', motion: 'spectral', spectral: 'eq', eq: 'effects', effects: 'help', help: 'drag' };
				mousepad.setMode(nextmode[mousepad.getMode()]);
			}
			else if (c == 'r') model.toggleRecording();
		});
	}


	// Unico gestore di resize dell'applicazione: aggiorna lo stato di layout
	// condiviso (`vertical` + classe sul body), riallinea i buffer dei canvas
	// dimensionati dal CSS e solo dopo rifa' il layout del pad. Prima c'erano
	// due listener indipendenti (questo e uno in pad-view.js) con debounce
	// diversi, e nessuno garantiva che `vertical` fosse aggiornato prima di
	// mousepad.reposition().
	let resizeTimeout = null;

	function updateVertical() {
		vertical = window.innerHeight > window.innerWidth;
		$('body').toggleClass('vertical', vertical);
	}

	// I canvas dimensionati dal CSS (width: 100%) mantengono il buffer di
	// disegno di default (300x150) finche' non lo si allinea a mano: drawMeter()
	// e getMeterSize() ragionano in pixel di buffer, quindi senza questo il
	// grafico esce stirato e i dati chiesti al worker non corrispondono alla
	// larghezza reale. Va rifatto a ogni resize.
	function syncCanvasBuffers() {
		$('.meter canvas').each(function () {
			let cw = Math.round(this.clientWidth), ch = Math.round(this.clientHeight);
			if (!cw || !ch || (this.width == cw && this.height == ch))
				return;
			this.width = cw;
			this.height = ch;
		});
		if (recorder && recorder.resize)
			recorder.resize();
	}

	// Statistiche mostrate in testa al monitor di debug (v. debugStatus() in
	// pad-view.js): rz.count conta i resize davvero applicati - cioe' le
	// chiamate ad applyLayout(), una per raffica di eventi dopo il debounce,
	// non i 'resize' grezzi del browser - rz.last_ms e rz.max_ms misurano
	// quanto dura il rifacimento del layout (vertical + buffer dei canvas +
	// reposition() del pad, tutto sincrono).
	let resizeCount = 0;
	let resizeLastMs = 0;
	let resizeMaxMs = 0;

	function getResizeStats() {
		return {
			'rz.count': String(resizeCount),
			'rz.last_ms': resizeLastMs.toFixed(1),
			'rz.max_ms': resizeMaxMs.toFixed(1),
		};
	}

	function applyLayout() {
		let t0 = performance.now();
		updateVertical();
		syncCanvasBuffers();
		mousepad.reposition();
		resizeCount++;
		resizeLastMs = performance.now() - t0;
		if (resizeLastMs > resizeMaxMs)
			resizeMaxMs = resizeLastMs;
		// il pannello si ridisegna solo sui cambi di stato del pad: senza questo
		// i contatori si vedrebbero solo al primo movimento successivo
		mousepad.debugStatus();
	}

	function onResize() {
		clearTimeout(resizeTimeout);
		resizeTimeout = setTimeout(applyLayout, 200);
	}

	window.addEventListener('resize', onResize);
	// Dopo una rotazione il 'resize' puo' arrivare con le misure ancora
	// vecchie: l'evento di orientamento ri-arma lo stesso debounce, cosi' il
	// layout viene rifatto sulle dimensioni definitive.
	if (screen.orientation)
		screen.orientation.addEventListener('change', onResize);
	else
		window.addEventListener('orientationchange', onResize);

	window.mainInit = init;

	return {
		spinnerOn,
		spinnerOff,
		getResizeStats,
		showWaveName,
		getWaveName,
		showPresetName,
		drawMeters,
		getMeterSize,
		getMeterMaxFreq,
		setMeterSampleRate,
		openModal,
		closeModals,
		loadFile,
		initWaveDrop,
		setRecordingIndicator,
		buildTransportMirror,
	};

})();
