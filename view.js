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

	let loadPresetDiv, loadXWaveDiv, loadYWaveDiv;

	const blue = '#007bff', darkGray = '#606060';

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
		// un merge e un effetto custom sono sempre in onda: riprendono l'ultimo
		// scelto, o il preset neutro di libreria se non c'era nessuna scelta
		// precedente (v. custom-merge-edit.js/custom-effect-edit.js applyDefault).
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
		$par('amp').on('input', function () {
			const value = parseFloat($(this).val());
			model.setAmp(value);
			$('#amp-value, .transport-mirror .tm-amp-value').text(value.toFixed(1) + ' dB');
			$('.transport-mirror .tm-amp').val(value);
		});

		// merge-mode e' il selettore di preset della custom merge: se ne occupa
		// customEdit.init() (bind del 'change' e popolamento delle option)
		$par("merge-mix").on('input change', model.onMergeMixChange);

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
		loadXWaveDiv = $('#modal-load-wave').detach();
		loadYWaveDiv = loadXWaveDiv.clone();

		let wmodals = { x: loadXWaveDiv, y: loadYWaveDiv };
		for (let index in wmodals) {
			let c = wmodals[index];
			let wContainer = $('#select-wave', c);
			for (let p of demoWaves) {
				let { file, name } = p;
				$(`<option value="${file}">${name}</option>`).appendTo(wContainer);
			}
			wContainer.val(null).on('change', async function () {
				let file = $(this).val();
				if (file) {
					let url = file.replace('./', wavePrefix);
					await model.loadWave(index, url);
					closeModals();
				}
			});

			wContainer.val(null);
		}

		$('#load-x-wave').on('click', function (evt) {
			openModal(loadXWaveDiv, "Load X wave", null, "Close");
		});
		$('#load-y-wave').on('click', function (evt) {
			openModal(loadYWaveDiv, "Load Y wave", null, "Close");
		});

		let wx = loadXWaveDiv.add('#top-drop-bar,.file-input.wx');
		initDragAndDrop(wx, onDropFile, onDropFileContent, 'wavex');

		let wy = loadYWaveDiv.add('#left-drop-bar,.file-input.wy');
		initDragAndDrop(wy, onDropFile, onDropFileContent, 'wavey');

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

	}

	// Toggle audio pause/resume then refresh the button label.
	function togglePauseUI() {
		model.togglePause();
		$('#btn-pause-text, .transport-mirror .tm-pause-text').text(isSuspended ? 'play' : 'pause');
	}

	// Copia gemella di play/pause e volume per l'header del code editor (custom
	// merge / custom effect), cosi' non serve chiudere la modale per fermare
	// l'audio. Nessun attributo par: il valore vero resta nello slider [par=amp]
	// (preset compresi), la copia lo pilota via 'input' e viene riallineata dai
	// due handler qui sopra. Creata a ogni apertura, sparisce con la modale.
	function buildTransportMirror() {
		const amp = $par('amp');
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
		closeModals();
		spinnerOn();
		if (params == 'wavex') {
			await model.setWave('x', bytes, getFileName(file.name));
		}
		if (params == 'wavey') {
			spinnerOn();
			await model.setWave('y', bytes, getFileName(file.name));
		}
		if (params == 'preset') {
			let ok = model.restoreBytes(bytes);
			if (ok) {
				showPresetName(getFileName(file.name));
				mousepad.setMode('drag', true);
			}
		}
		spinnerOff();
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

	//let drawMeterMax = 0;
	let drawMeterXMax = 0;
	let drawMeterYMax = 0;
	let drawMeterCMax = 0;
	const MAX_DECAY = 1 - .01;

	function getMeterSize() {
		return Math.round($('.meter .cx').width());
	}

	function drawMeters(data) {
		let x = data.x.reduce((max, x) => Math.max(max, x), 0);
		let y = data.y.reduce((max, y) => Math.max(max, y), 0);
		let c = data.m.reduce((max, m) => Math.max(max, m), 0);
		drawMeterXMax = Math.max(x, drawMeterXMax * MAX_DECAY, .0001);
		drawMeterYMax = Math.max(y, drawMeterYMax * MAX_DECAY, .0001);
		drawMeterCMax = Math.max(c, drawMeterCMax * MAX_DECAY, .0001);

		// data.cx/cy/cm sono presenti solo se il preset in onda li ha assegnati
		// (contourDisplay): drawCountour non disegna nulla quando mancano
		drawMeter($('.meter .cx')[0], data.x, 'X', blue, drawMeterXMax);
		drawCountour($('.meter .cx')[0], data.cx, darkGray, drawMeterXMax);

		drawMeter($('.meter .cy')[0], data.y, 'Y', blue, drawMeterYMax);
		drawCountour($('.meter .cy')[0], data.cy, darkGray, drawMeterYMax);

		drawMeter($('.meter .cxy')[0], data.m, 'merged', blue, drawMeterCMax);
		drawCountour($('.meter .cxy')[0], data.cm, darkGray, drawMeterCMax);
	}

	const toDB = x => 20 * Math.log10(x);
	const MINDB = -12;
	const LOG_Y = false;
	function drawMeter(canvas, data, title, color, max) {
		let w = canvas.width, h = canvas.height;
		let ctx = canvas.getContext('2d');
		ctx.clearRect(0, 0, w, h);
		ctx.strokeStyle = color;
		ctx.fillStyle = color;

		ctx.font = "20px Arial";
		ctx.textAlign = "right";  // allinea a destra rispetto alla x data
		ctx.textBaseline = "top"; // il punto di riferimento verticale è il top del testo

		ctx.strokeStyle = blue;
		ctx.fillStyle = blue;
		ctx.fillText(title, w - 5, 5);

		ctx.strokeStyle = color;
		ctx.fillStyle = color;

		if (LOG_Y) {
			const gmax = 0;
			const gmin = MINDB;
			for (let i = 0; i < data.length; i++) {
				let ynorm = toDB(data[i] / max);
				let ypos = (1 - (ynorm - gmin) / (gmax - gmin)) * h;
				ctx.beginPath();
				ctx.moveTo(i, h);
				ctx.lineTo(i, ypos);
				ctx.stroke();
			}
		}
		else {
			for (let i = 0; i < data.length; i++) {
				let ynorm = data[i] / max;
				let ypos = (1 - ynorm) * h;
				ctx.beginPath();
				ctx.moveTo(i, h);
				ctx.lineTo(i, ypos);
				ctx.stroke();
			}

		}
	}

	function drawCountour(canvas, data, color, max) {
		if (!data)
			return;
		let w = canvas.width, h = canvas.height;
		let ctx = canvas.getContext('2d');
		ctx.strokeStyle = color;
		ctx.fillStyle = color;
		const gmax = 0;
		const gmin = MINDB;
		ctx.beginPath();
		for (let i = 0; i < data.length; i++) {
			let ynorm = toDB(data[i] / max);
			let ypos = (1 - (ynorm - gmin) / (gmax - gmin)) * h;
			if (i == 0)
				ctx.moveTo(i, ypos);
			else
				ctx.lineTo(i, ypos);
		}
		ctx.stroke();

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
			if (('[p][d][m][e][x][y][#][f1][#][tab]').indexOf(c) >= 0)
				evt.preventDefault();

			if (c == 'x' && evt.altKey) model.randomWave('x');
			else if (c == '#')
				$('.debug-panel').toggleClass('hidden');
			else if (c == 'y' && evt.altKey) model.randomWave('y');
			else if (c == 'x' && evt.shiftKey) openModal(loadXWaveDiv, "Load X wave", null, "Close");
			else if (c == 'y' && evt.shiftKey) openModal(loadYWaveDiv, "Load Y wave", null, "Close");
			else if (c == 'p' && evt.shiftKey) $('#load-preset').trigger('click')

			else if (c == 'p' || c == ' ') togglePauseUI();
			else if (c == 'd') mousepad.setMode('drag');
			else if (c == 'e') mousepad.setMode('effects');
			else if (c == 'm') mousepad.setMode('motion');
			else if (c == 'f1') mousepad.setMode('help');
			else if (c == 'tab') {
				const nextmode = { drag: 'motion', motion: 'effects', effects: 'help', help: 'drag' };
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
		openModal,
		closeModals,
		setRecordingIndicator,
		buildTransportMirror,
	};

})();
