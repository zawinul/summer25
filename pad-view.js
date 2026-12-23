// pad-view — canvas layers, pointer/keyboard input, mode switching,
// waveform display, cursor rendering: everything DOM/canvas for the XY pad.
// Exposed as "mousepad" (same public name/shape as before the split) so
// model.js/view.js/mobile.js don't need to change. The
// interaction/business logic (drag target, motion/effects parameter
// fan-out) lives in pad-model.js, exposed as "padModel"; this file calls
// into it, and it calls back into a couple of already-public mousepad.xxx
// functions (setMode, clearInfo) plus the new mousepad.debugStatus.
const NO_DRAW = true;
mousepad = (function () {

	// Width of the side bands (top and left) used as waveform rulers
	let BANDW = 50;
	// Gap between each band and the central pad area
	const BANDGAP = 6;
	// Waveform data for the X and Y axes
	let waves = { x: {}, y: {} };
	let xrange, yrange;
	// Current size of the (square) pad canvas
	let w;
	let mousex, mousey;
	// Descriptor map for each canvas layer (CSS class and z-index)
	let canvases = {
		wave: { class: 'wave', zIndex: 100 },
		wavebar: { class: 'wavebar', zIndex: 100 },
		cursor: { class: 'cursor', zIndex: 120 },
		cursorpoint: { class: 'cursorpoint', zIndex: 120 },
		info: { class: 'info', zIndex: 130 },
	};

	// Last status snapshot received from the oscillator worker
	let curOscStatus = {};

	// Maps each mode name to its background colour and the CSS selectors
	// of the elements that should be visible in that mode.
	const modes = {
		drag: { bgcolor: '#ffffff', show: '.wave, .wavebar, .cursor, .cursorpoint' },
		help: { bgcolor: '#fffff0', show: '.wave, .wavebar, .cursor, .cursorpoint, .help-on-line' },
		motion: { bgcolor: '#fff0f0', show: '.wave, .wavebar, .cursor, .cursorpoint, .motion-controls' },
		motion_temp: { bgcolor: '#fff0f0', show: '.wave, .wavebar, .cursor, .cursorpoint, .motion-controls' },
		effects: { bgcolor: '#fff0f0', show: '.wave, .wavebar, .cursor, .cursorpoint, .effects-controls' },
		effects_temp: { bgcolor: '#fff0f0', show: '.wave, .wavebar, .cursor, .cursorpoint, .effects-controls' },
		spectral: { bgcolor: '#fff0f0', show: '.wave, .wavebar, .cursor, .cursorpoint, .spectral-controls' },
		eq: { bgcolor: '#fff0f0', show: '.wave, .wavebar, .cursor, .cursorpoint, .eq-controls' },
	};

	let mode = null;
	// Hint text shown the first few times the user enters drag mode
	let dragInfo =
		`- click and drag to move the cursor
	- ctrl+click to move cursor instantly
	- hold <shift> to set motion parameters`;
	let showInfoCount = 0;

	// Switch the pad to a new interaction mode, updating the UI accordingly.
	function setMode(_mode) {
		if (!_mode)
			return;

		if (_mode == 'drag' && !isSuspended) {
			if (showInfoCount++ < 5)
				showInfo(dragInfo, true);
		}
		else
			clearInfo();

		if (mode == _mode)
			return;

		mode = curstatus.mode = _mode;
		$('body').attr('mode', mode);

		let m2 = mode.replace('_temp', '');
		console.log('m2=' + m2);
		$('.padmode').removeClass('on');
		$('.padmode[data-mode="' + m2 + '"]').addClass('on');
		if (!modes[mode])
			return;
		padStatus.mode = mode;
		curstatus.mode = mode;
		$('.hideable').not(modes[mode].show).toggleClass('hidden', true);
		$('.hideable').filter(modes[mode].show).toggleClass('hidden', false);
		// i diagrammi del motion prendono la misura dal riquadro che li
		// contiene: disegnati a tab nascosto avrebbero dimensione zero
		if (mode == 'motion' || mode == 'motion_temp') {
			designLFOShape();
			designLinShape();
		}

		padModel.checkStatusChange();
		if (typeof spectralView != 'undefined')
			spectralView.onModeChange(mode);
	}

	// Entry point: set up the UI and paint the initial layout.
	function init() {
		initUI();
		reposition();
		setMode('drag');
	}


	// Wire up all DOM event listeners and populate dynamic UI controls.
	function initUI() {
		initIrSelector();

		// Track modifier key state (Shift, Control, Alt, Meta) on keydown/keyup
		$(document).on("keydown keyup", function (e) {
			switch (e.key) {
				case "Shift":
					padModel.savestatus();
					curstatus.shift = e.type === "keydown";
					padModel.checkStatusChange();
					break;
				case "Control":
					padModel.savestatus();
					curstatus.control = e.type === "keydown";
					padModel.checkStatusChange();
					break;
				case "Alt":
					padModel.savestatus();
					curstatus.alt = e.type === "keydown";
					padModel.checkStatusChange();
					break;
				case "Meta": // Windows su PC, Command su Mac
					padModel.savestatus();
					curstatus.meta = e.type === "keydown";
					padModel.checkStatusChange();
			}
		});

		// Handle all mouse/pointer events to update curstatus and drive update()
		$(document).on("mousemove  click pointerdown pointermove pointercancel pointerup pointerout", function (evt) {
			// console.log(`Mouse or pointer event: ${evt.type}`);

			// gli eventi dentro una finestra modale (editor degli script, MIDI,
			// dialoghi) non sono per il pad: le coordinate cadrebbero comunque sul
			// canvas sottostante e trascinare uno slider o spostare / ridimensionare
			// la finestra muoverebbe anche il punto del drag
			if ($(evt.target).closest('.code-editor-overlay, .modal-overlay, .midi-modal, .modal').length)
				return;

			// Sulla situazione mobile evita che il drag sul pad faccia
			// scrollare/zoomare la pagina (v. anche touch-action: none in
			// situations/mobile/style.css). I controlli veri (pausa, volume, le
			// checkbox del pannello debug) vanno esclusi: preventDefault() su un
			// click qui annulla l'activation behavior del controllo - una checkbox
			// torna indietro e non emette mai 'change'
			const onControl = $(evt.target).closest('input, button, select, textarea, label, .debug-panel').length > 0;
			if (window.APP_SITUATION == 'mobile' && mode == 'drag' && !onControl) {
				evt.preventDefault();
				evt.stopPropagation();
			}

			let where = 'out';
			let canvas = canvases.wave.jc;
			if (!canvas)
				return;
			let x = mousex = evt.clientX - canvas.offset().left;
			let y = mousey = evt.clientY - canvas.offset().top;
			if (leftband.contains(x, y))
				where = 'left';
			else if (topband.contains(x, y))
				where = 'top';
			else if (space.contains(x, y))
				where = 'in';

			curstatus.left = (evt.buttons & 1) == 1;// || (evt.type == 'click') || (evt.type == 'mousedown');
			curstatus.right = (evt.buttons & 2) == 2;
			curstatus.x = x;
			curstatus.y = y;
			curstatus.where = where;
			curstatus.shift = evt.shiftKey;
			curstatus.alt = evt.altKey;
			curstatus.control = evt.ctrlKey;
			curstatus.meta = evt.metaKey;
			curstatus.pointerType = 'mouse';
			padModel.checkStatusChange();
		});



		// Switch mode when the user clicks a mode button
		$('.padmode').on('click', function () {
			let mode = $(this).attr('data-mode');

			setMode(mode);
		});

		// Populate the speed-multiplier dropdowns for X and Y axes
		for (let axis of ['x', 'y']) {
			let parname = 'speedmult' + axis;
			let sel = $(`[par="${parname}"]`);
			for (let val = 0; val <= 8; val++) {
				sel.append(`<option value="${val}">${axis.toUpperCase()} = ${val}</option>`);
			}
			sel.val(1);
			paramStore.set(parname, $parval(parname), { source: 'ui' });
		}


		// Forward motion control changes to the audio worker
		$('.motion-controls [par]').on('input change', function (evt) {
			let par = $(this).attr('par');
			//let val = $(this).val();
			let val = $parval(par);
			// console.log(`set ${par}=${val}`);
			let data = {};
			data[par] = val;

			vocoderWorker.postMessage({ type: 'set-status', data })
			updateMotionUI();
		});




		$('.effects-controls [par]').on('input change', padModel.updateEffectsParams);
		$('.spectral-controls [par], .eq-controls [par]').on('input change', padModel.updateSpectralParams);

		$('.enable-feature').on('click', function (evt) {
			let t = this;
			setTimeout(function () {
				let val = t.checked;
				let dest = $(t).attr('dest');
				$par(dest).val(val + '').trigger('change');
			}, 10);
		});

		for (let i = -12; i <= 12; i++)
			$(`<option value="${i}" label="${i}"></option>`).appendTo('#transpose-values');

		initLinSpeedControls();
	}

	// Stop della velocita' lineare (posizioni dello slider calcolate con
	// l'inversa della curva) e checkbox loop / inv. Le checkbox sono solo
	// la faccia visibile degli hidden [par] speed?loop / speed?inv: scrivono
	// li', e si riallineano quando li cambia un preset.
	const LINSPEED_STOPS = [0, .25, .5, 1, 1.5, 2];
	const LINSPEED_LOOP_STOPS = [0, .25, .5, 1, 2, 3, 4, 5, 10];
	// linearSpeedToSlider arriva da common.js, che finisce su window solo in
	// initAudio (model.js), dopo mousepad.init: per questo e' una funzione a
	// parte, chiamata da li'
	function fillLinSpeedStops() {
		$('#lin-speed-list, #lin-speed-loop-list').empty();
		for (let v of LINSPEED_STOPS)
			$(`<option value="${linearSpeedToSlider(v, false).toFixed(4)}"></option>`).appendTo('#lin-speed-list');
		for (let v of LINSPEED_LOOP_STOPS)
			$(`<option value="${linearSpeedToSlider(v, true).toFixed(4)}"></option>`).appendTo('#lin-speed-loop-list');
	}

	function initLinSpeedControls() {
		// via paramStore e non con .val().trigger(): il trigger di jQuery non
		// genera un evento nativo, e il listener in capture di param-store.js
		// non lo vedrebbe (il preset salverebbe il valore vecchio). Lo store
		// poi lo riflette sull'hidden [par], che lo manda al worker
		$('.speed-flag').on('change', function () {
			paramStore.set($(this).attr('dest'), this.checked, { source: 'checkbox' });
		});
		$par('speedxloop,speedyloop,speedxinv,speedyinv').on('change', syncLinSpeedFlags);
		syncLinSpeedFlags();
	}

	function syncLinSpeedFlags() {
		for (let axis of ['x', 'y']) {
			let loop = $parval(`speed${axis}loop`);
			$(`.speed-flag[dest="speed${axis}loop"]`).prop('checked', loop);
			$(`.speed-flag[dest="speed${axis}inv"]`).prop('checked', $parval(`speed${axis}inv`));
			$par(`speed${axis}`).attr('list', loop ? 'lin-speed-loop-list' : 'lin-speed-list');
		}
	}

	// velocita' lineare con segno di un asse, letta dai controlli
	function linSpeed(axis) {
		return linearSpeedRescale($parval(`speed${axis}`), $parval(`speed${axis}loop`), $parval(`speed${axis}inv`));
	}

	// Refresh the human-readable labels next to each motion control.
	function updateMotionUI() {
		// if (NO_DRAW)
		// 	return;
		let p, x;
		for (let axis of ['x', 'y']) {
			p = $par(`speed${axis}`);
			x = linSpeed(axis);
			$('.spaceright', p.parent()).text($parval(`speed${axis}loop`) ? x.toFixed(2) + ' loop/s' : x.toFixed(3) + ' *');
		}

		p = $par("traction");
		x = Math.round((p.val() - 0) * 100).toFixed(1);
		$('.spaceright', p.parent()).text(x + ' %');

		p = $par("lfofreq");
		x = lfoSpeedRescale(p.val() - 0);
		$('.spaceright', p.parent()).text(x.toFixed(2) + ' Hz');

		p = $par("lfoxamp");
		x = lfoAmpRescale(p.val() - 0);
		$('.spaceright', p.parent()).text(x.toFixed(3));

		p = $par("lfoyamp");
		x = lfoAmpRescale(p.val() - 0);
		$('.spaceright', p.parent()).text(x.toFixed(3));

		p = $par("lfodeltaph");
		x = (p.val() - 0) * 180 / Math.PI;
		$('.spaceright', p.parent()).text("±" + Math.round(x) + '°');

		designLFOShape();
		designLinShape();
	}

	// Returns a debounced version of func that fires only after `timeout` ms of inactivity.
	function debounce(func, timeout = 300) {
		let timer;
		return (...args) => {
			clearTimeout(timer);
			timer = setTimeout(() => { func.apply(this, args); }, timeout);
		};
	}

	// Redraws both the X and Y centre waveforms (unbounced).
	function _redrawCenterWaves() {
		canvases.wave.ctx.clearRect(space.left, space.top, space.width, space.height);
		redrawCenterWave('x');
		redrawCenterWave('y');
	}

	// Throttled version — avoids excessive redraws while parameters are being tweaked.
	const redrawCenterWaves = debounce(_redrawCenterWaves, 100);

	// Store new waveform data for the given axis ('x' or 'y') and trigger a redraw.
	// wave null: sorgente senza campione (ingresso audio), niente da disegnare
	function setWave(index, wave) {
		index = (index.toLowerCase() == 'y') ? 'y' : 'x';
		let len = wave ? wave.length : 0;
		waves[index] = {
			data: wave,
			len,
			range: [0, len]
		};
		redraw();
	}

	// Convenience helper: creates a rectangle object with derived geometry
	// (bottom, right, centre, and a contains() hit-test method).
	function rect(left, top, width, height) {
		let r = { left, top, width, height };
		r.bottom = top + height;
		r.right = left + width;
		r.cx = left + width / 2;
		r.cy = top + height / 2;
		r.contains = (x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
		return r;
	}

	// Creates (or resizes) a named canvas layer and appends it to the container.
	function createCanvas(name, size, container) {
		let desc = canvases[name];
		// Il canvas si crea una volta sola e poi si riusa: ricrearlo a ogni
		// reposition() lasciava desc.jc/desc.c a puntare al nodo staccato dal
		// DOM, quindi si continuava a disegnare su canvas invisibili.
		// isConnected copre il caso di un container ricostruito da altri.
		if (!desc.jc || !desc.c.isConnected) {
			let jc = $(`<canvas
					id="mousepad-canvas-${name}"
					class="mousepad hideable"
					width="${size}" height="${size}"
					style="z-index:${desc.zIndex}"></canvas>`)
				.appendTo(container)
				.addClass('dynamic')
				.addClass(desc.class);
			desc.jc = jc;
			desc.c = jc[0];
			desc.ctx = desc.c.getContext('2d');
		}
		desc.c.width = size;
		desc.c.height = size;
		desc.ctx.clearRect(0, 0, size, size);
	}

	// Recalculate layout geometry, resize the canvas layers, and repaint
	// everything. Called on startup and (via view.js) on window resize.
	function reposition() {
		// innerWidth/innerHeight e non outer*: quelle comprendono la cornice del
		// browser e su mobile non seguono la rotazione in modo affidabile.
		let ww = window.innerWidth;
		let left, top;
		let outer = $('.pad-area');
		let inner = $('.canvas-container');
		// Azzera le misure inline lasciate da un passaggio precedente PRIMA di
		// misurare: altrimenti outer.width()/height() qui sotto leggono il
		// layout vecchio (tipico dopo una rotazione del telefono).
		outer.css({ left: '', top: '', width: '', height: '', minHeight: '' });
		if (vertical) {
			w = ww;
			left = 0;
			top = 0;
		}
		else {
			w = Math.min(outer.width(), outer.height()) - 30;
			let bottom = (outer.height() - w) / 2;
			if (bottom < 30)
				bottom = 30;
			top = outer.height() - w - bottom;
			if (top < 0)
				top = 0;
			left = (outer.width() - w) / 2;
		}

		// le bande restano allineate all'area centrale (stessa x per la banda
		// in alto, stessa y per quella a sinistra), staccate di BANDGAP pixel
		let inset = BANDW + BANDGAP;
		topband = rect(inset, 0, w - inset, BANDW);
		leftband = rect(0, inset, BANDW, w - inset);
		space = rect(inset, inset, w - inset, w - inset);
		inner.css({
			left: left,
			top: top,
			width: w,
			height: w
		});
		if (vertical)
			outer.css({
				left: left,
				top: top,
				width: w,
				height: w,
				minHeight: w
			});


		$('#top-drop-bar').css({ top: topband.top, left: topband.left, width: topband.width, height: topband.height });
		$('#left-drop-bar').css({ top: leftband.top, left: leftband.left, width: leftband.width, height: leftband.height });
		// i fondi chiari di bande e area centrale, sotto i canvas: separano le
		// tre zone al posto dei vecchi bordi scuri
		for (let [name, r] of [['top', topband], ['left', leftband], ['space', space]]) {
			let bg = $('.pad-bg-' + name, inner);
			if (!bg.length)
				bg = $(`<div class="pad-bg pad-bg-${name}"></div>`).appendTo(inner);
			bg.css({ top: r.top, left: r.left, width: r.width, height: r.height });
		}
		$('.panel-controls').css({ paddingLeft: left, width: w });

		for (let k in canvases)
			createCanvas(k, w, inner);

		$('.subpanel').css({ paddingLeft: space.left, paddingTop: space.top });

		redraw();
		$('body').css('opacity', 1);
	}

	// Full repaint: clears all canvas layers and redraws band and centre waveforms.
	function redraw() {
		// if (NO_DRAW)
		// 	return;
		canvases.wave.ctx.clearRect(0, 0, w, w);
		canvases.wavebar.ctx.clearRect(0, 0, w, w);

		redrawBandWave('x');
		redrawBandWave('y');
		redrawCenterWave('x');
		redrawCenterWave('y');
		redrawInfo();
	}

	// Downsample `data` into `n` buckets, returning per-bucket min/max and global extremes.
	function getMinMax(data, n) {

		let min = [], max = [], globalmin = 999999, globalmax = -999999;
		let len = data.length;
		for (let i = 0; i < n; i++) {
			min[i] = 0;
			max[i] = 0;
		}
		for (let i = 0; i < len; i++) {
			let p = Math.round(i * n / len);
			let s = data[i];
			if (s < min[p]) {
				min[p] = s;
				if (s < globalmin)
					globalmin = s;
			}
			if (s > max[p]) {
				max[p] = s;
				if (s > globalmax)
					globalmax = s;
			}
		}
		let globalrange = globalmax - globalmin;
		if (globalrange == 0)
			globalrange = 1;

		return { min, max, globalmin, globalmax, globalrange }
	}

	// Ingresso audio: niente campione sul main thread, il worker manda ogni
	// ~100ms un inviluppo min/max del buffer (dal piu' vecchio al piu' recente,
	// v. postInputEnvelopes in vocoder.js). Si ridisegna al piu' una volta per
	// animation frame anche con X e Y entrambi su ingresso. Un inviluppo
	// arrivato in ritardo, dopo che la sorgente e' tornata un campione, si scarta
	let inputRedrawPending = false;

	function setInputEnvelope(index, min, max, realtime) {
		if (waves[index].data)
			return;
		waves[index].env = { min, max, realtime };
		if (inputRedrawPending)
			return;
		inputRedrawPending = true;
		requestAnimationFrame(() => {
			inputRedrawPending = false;
			redraw();
		});
	}

	// min/max di un campione, ricalcolato solo se cambia la larghezza: con un
	// ingresso audio sull'altro asse si ridisegna ~10 volte al secondo, e
	// rifare getMinMax su milioni di campioni a ogni giro pesa sul main thread
	// (che e' anche il ponte dei frame). setWave crea un oggetto nuovo, quindi
	// la cache si azzera da sola cambiando campione
	function cachedMinMax(wave, key, extent, compute) {
		let cache = wave.cache || (wave.cache = {});
		if (!cache[key] || cache[key].extent != extent)
			cache[key] = { extent, r: compute() };
		return cache[key].r;
	}

	// scala minima dell'inviluppo: un ingresso quasi muto resta piatto invece
	// di essere ingrandito fino a riempire la banda
	const INPUT_MIN_SCALE = .05;

	// come getMinMax, ma ricampionando un inviluppo su n pixel. abs: per la
	// heatmap centrale, che usa solo l'ampiezza
	function getEnvMinMax(env, n, abs) {
		let min = [], max = [], peak = INPUT_MIN_SCALE;
		let count = env.min.length;
		for (let i = 0; i < n; i++) {
			let b0 = Math.floor(i * count / n);
			let b1 = Math.max(b0 + 1, Math.floor((i + 1) * count / n));
			let lo = 0, hi = 0;
			for (let b = b0; b < b1 && b < count; b++) {
				lo = Math.min(lo, env.min[b]);
				hi = Math.max(hi, env.max[b]);
			}
			if (abs) {
				hi = Math.max(-lo, hi);
				lo = 0;
			}
			min[i] = lo;
			max[i] = hi;
			peak = Math.max(peak, -lo, hi);
		}
		if (abs)
			return { min, max, globalmin: 0, globalmax: peak, globalrange: peak };
		return { min, max, globalmin: -peak, globalmax: peak, globalrange: 2 * peak };
	}

	// Draw the waveform for `index` axis in the corresponding side ruler band.
	function redrawBandWave(index) {
		// if (NO_DRAW)
		// 	return;
		let c = canvases.wavebar.ctx;
		let wave = waves[index];
		if (!wave.data && !wave.env)
			return;
		let start, extent = space.width;
		let { min, max, globalmin, globalmax, globalrange } = wave.data
			? cachedMinMax(wave, 'band', extent, () => getMinMax(wave.data, extent))
			: getEnvMinMax(wave.env, extent, false);
		let v0, v1;
		if (index == 'x') {
			v0 = topband.bottom - 5;
			v1 = topband.top + 5;
			start = topband.left;
		}
		else {
			v0 = leftband.right - 5;
			v1 = leftband.left + 5;
			start = leftband.bottom;
		}

		c.lineWidth = 1;
		c.strokeStyle = '#007bff';

		let gmin, gmax;
		if (index == 'x') {
			gmin = min.map(v => v0 + (v - globalmin) * (v1 - v0) / globalrange);
			gmax = max.map(v => v0 + (v - globalmin) * (v1 - v0) / globalrange);
		}
		else {
			gmin = min.map(v => v0 + (v - globalmin) * (v1 - v0) / globalrange);
			gmax = max.map(v => v0 + (v - globalmin) * (v1 - v0) / globalrange);
		}

		for (let i = 0; i < extent; i++) {
			c.beginPath();
			if (index == 'x') {
				c.moveTo(start + i, gmin[i]);
				c.lineTo(start + i, gmax[i]);
			}
			else {
				c.moveTo(gmin[i], start - i);
				c.lineTo(gmax[i], start - i);

			}
			c.stroke();
		}
	}

	// Draw the waveform for `index` axis as a translucent heatmap across the main pad area.
	// Ingresso realtime: niente heatmap, la posizione su quell'asse non conta.
	function redrawCenterWave(index) {
		let c = canvases.wave.ctx;
		let wave = waves[index];
		if (!wave.data && !(wave.env && !wave.env.realtime))
			return;

		let extent = space.width;
		let { min, max, globalmin, globalmax, globalrange } = wave.data
			? cachedMinMax(wave, 'center', extent, () => getMinMax(wave.data.map(x => Math.abs(x)), extent))
			: getEnvMinMax(wave.env, extent, true);
		let v0 = 0;
		let v1 = 1;
		c.lineWidth = 1;
		c.strokeStyle = 'black';
		let alphamax = max.map(v => v / globalmax);

		for (let i = 0; i < extent; i++) {
			let alpha = alphamax[i];
			alpha = Math.pow(alpha, padStatus.cont);
			alpha = alpha * padStatus.lum;
			c.globalAlpha = Math.max(0, Math.min(alpha, 1));
			c.beginPath();
			if (index == 'x') {
				c.moveTo(space.left + i, space.top);
				c.lineTo(space.left + i, space.bottom);
			}
			else {
				c.moveTo(space.left, space.bottom - i);
				c.lineTo(space.right, space.bottom - i);
			}
			c.stroke();
		}
		c.globalAlpha = 1;

	}

	// Shorthand to draw a line segment on canvas context `c`.
	function line(c, x1, y1, x2, y2) {
		c.beginPath();
		c.moveTo(x1, y1);
		c.lineTo(x2, y2);
		c.stroke();
	}

	// Placeholder for drawing text overlays on the info canvas (currently unused).
	function redrawInfo() {

	}

	// Max size of the small preview diagram drawn for LFO and linear motion
	// shapes: it shrinks to fit the canvas box when that is smaller
	const DSIZE = 130;

	// Render a preview of the current LFO shape inside the motion panel.
	function designLFOShape() {
		const NPERCYCLE = 1000;
		const NCYCLES = 1;
		const GW = .85;
		let canvas = $('#lfo-shape-canvas');
		let w = canvas.width(), h = canvas.height();
		canvas[0].width = w;
		canvas[0].height = h;
		let ctx = canvas[0].getContext('2d');
		let dsize = Math.min(DSIZE, w, h);
		let bb = rect(w - dsize, (h - dsize) / 2, dsize, dsize);

		ctx.strokeStyle = "gray";

		ctx.beginPath();
		ctx.moveTo(bb.left, bb.cy);
		ctx.lineTo(bb.right, bb.cy);
		ctx.stroke();

		ctx.beginPath();
		ctx.moveTo(bb.cx, bb.bottom);
		ctx.lineTo(bb.cx, bb.top);
		ctx.stroke();

		ctx.strokeStyle = "#007bff";
		ctx.fillStyle = "#007bff";
		let ph = 0, step = Math.PI * 2 / NPERCYCLE;
		let shape = $par("lfowave").val() - 0;
		let deltaph = $par("lfodeltaph").val() - 0;
		let steps = $par("steps").val() - 0;
		let speedmultx = $par("speedmultx").val() - 0;
		let speedmulty = $par("speedmulty").val() - 0;

		let x = lfowaveX(shape, ph * speedmultx, deltaph);
		let y = lfowaveY(shape, ph * speedmulty, deltaph);

		for (let i = 0; i < NPERCYCLE * NCYCLES; i++) {
			ph += step;
			let x = lfowaveX(shape, ph * speedmultx, deltaph);
			let y = lfowaveY(shape, ph * speedmulty, deltaph);
			let gx = bb.cx + GW * x * dsize / 2;
			let gy = bb.cy - GW * y * dsize / 2;
			ctx.fillRect(gx, gy, 1, 1);
		}

		if (steps > 0) {
			ph = 0;
			for (let i = 0; i < NCYCLES * steps; i++) {
				let x = lfowaveX(shape, ph * speedmultx, deltaph);
				let y = lfowaveY(shape, ph * speedmulty, deltaph);
				let gx = bb.cx + GW * x * dsize / 2;
				let gy = bb.cy - GW * y * dsize / 2;
				ctx.beginPath();
				ctx.arc(gx, gy, 4, 0, 2 * Math.PI);
				ctx.fill();
				ph += 2 * Math.PI / steps;
			}
		}
	}

	// Render a preview arrow showing the current linear-motion direction.
	function designLinShape() {
		const GW = .85;
		let canvas = $('#lin-shape-canvas');
		let w = canvas.width(), h = canvas.height();
		canvas[0].width = w;
		canvas[0].height = h;
		let ctx = canvas[0].getContext('2d');
		let dsize = Math.min(DSIZE, w, h);
		let bb = rect(w - dsize, (h - dsize) / 2, dsize, dsize);

		ctx.strokeStyle = "gray";

		ctx.beginPath();
		ctx.moveTo(bb.left, bb.cy);
		ctx.lineTo(bb.right, bb.cy);
		ctx.stroke();

		ctx.beginPath();
		ctx.moveTo(bb.cx, bb.bottom);
		ctx.lineTo(bb.cx, bb.top);
		ctx.stroke();

		ctx.strokeStyle = "#007bff";
		ctx.fillStyle = "#007bff";

		// direzione in frazioni di pad al secondo: in normale dipende dalla
		// lunghezza del campione, in loop e' gia' giri/s
		let sr = audioContext ? audioContext.sampleRate : 48000;
		let sx = linSpeed('x');
		let sy = linSpeed('y');
		if (waves.x.len && !$parval('speedxloop'))
			sx = sx * sr / waves.x.len;
		if (waves.y.len && !$parval('speedyloop'))
			sy = sy * sr / waves.y.len;
		if (sx != 0 || sy != 0) {
			let angle = Math.atan2(sy, sx);
			let x = bb.cx + Math.cos(angle) * GW * dsize / 2;
			let y = bb.cy - Math.sin(angle) * GW * dsize / 2;
			drawArrow(ctx, bb.cx, bb.cy, x, y, { color: '#0056b3' });
		}
	}

	// Il cursore (croce rossa, trattini sulle bande, scia) resta nascosto
	// finche' non si preme play la prima volta: il worker manda lo stato anche
	// a audio sospeso. Lo accende showCursor(), da togglePause() in model.js
	let cursorVisible = false;

	function showCursor() {
		if (cursorVisible)
			return;
		cursorVisible = true;
		if (curOscStatus.posx !== undefined)
			showOscStatus(curOscStatus);
	}

	// Update the cursor canvas with the latest oscillator position and LFO offset.
	// `s` is the status object received from the oscillator worklet.
	function showOscStatus(s) {
		// if (NO_DRAW)
		// 	return;
		curOscStatus = s;
		if (!cursorVisible)
			return;
		let x, y, lx, ly;
		let c = canvases.cursor.ctx;
		let cp = canvases.cursorpoint.ctx;
		c.clearRect(0, 0, w, w);

		c.lineWidth = 2;
		c.strokeStyle = '#a00000';
		c.fillStyle = '#a00000';

		// center area
		{
			let { left, top, right, bottom, width, height } = space;
			x = left + s.posx * width;
			y = bottom - s.posy * height;
			const limit01 = v => v < 0 ? v + 1 : (v > 1 ? v - 1 : v);
			lx = left + limit01(s.posx + s.lfox) * width;
			ly = bottom - limit01(s.posy + s.lfoy) * height;

			c.beginPath();
			c.moveTo(x, top);
			c.lineTo(x, bottom);
			c.stroke();
			c.beginPath();
			c.moveTo(left, y);
			c.lineTo(right, y);
			c.stroke();
		}

		// top band
		{
			let { left, top, right, bottom, width, height, cx, cy } = topband;
			c.beginPath();
			c.moveTo(lx, cy - height * .3);
			c.lineTo(lx, cy + height * .3);
			c.stroke();
		}

		// left band
		{
			let { left, top, right, bottom, width, height, cx, cy } = leftband;
			c.beginPath();
			c.moveTo(cx - width * .3, ly);
			c.lineTo(cx + width * .3, ly);
			c.stroke();
		}


		cp.fillStyle = "rgba(0, 0, 0, 0.05)";
		cp.globalCompositeOperation = "destination-out";
		cp.fillRect(0, 0, w, w);
		cp.globalCompositeOperation = "source-over";

		cp.strokeStyle = '#a00000';
		cp.fillStyle = '#a00000';
		cp.beginPath();
		cp.arc(lx, ly, 3, 0, 2 * Math.PI);
		cp.stroke();
		cp.fill();


		let lin = $parval('enable-linear');
		if (lin /*&& !dragging*/ && waves.x.data && waves.y.data) {
			// incx/incy sono gia' frazioni di pad per frame (vocoder.js)
			let gfx = oscOutStatus.incx;
			let gfy = -oscOutStatus.incy;
			let angle = Math.atan2(gfy, gfx);


			let points = lineSquareIntersections(space, x, y, angle)
			if (points.length == 2) {
				c.save();
				c.lineWidth = 1;
				c.strokeStyle = '#700000';
				c.setLineDash([5, 15]);

				c.beginPath();
				c.moveTo(points[0].x, points[0].y);
				c.lineTo(points[1].x, points[1].y);
				c.stroke();

				c.restore();
			}
		}

		if (dragging) {
			let { left, top, right, bottom, width, height } = space;
			c.save();
			c.fillStyle = '#0056b3';
			c.strokeStyle = '#0056b3';
			let tx = left + (oscInStatus.targetx) * width;
			let ty = bottom - (oscInStatus.targety) * height;
			c.beginPath();
			c.arc(tx, ty, 3, 0, 2 * Math.PI);
			c.stroke();
			c.fill();

			c.beginPath();
			c.moveTo(tx, ty)
			c.lineTo(x, y);
			c.setLineDash([2, 2]);
			c.lineWidth = 1;
			c.stroke();
			c.restore();
		}
		// debugStatus();
	}

	// Return the two points where a line through (px, py) at `angle` crosses the rectangle.
	// Used to draw the motion-direction guideline across the pad.
	function lineSquareIntersections(rect, px, py, angle) { // thanks to GPT
		const m = Math.tan(angle);
		const points = [];

		// Check vertical sides
		[rect.left, rect.left + rect.width].forEach(xSide => {
			const y = py + m * (xSide - px);
			if (y >= rect.top && y <= rect.top + rect.height) {
				points.push({ x: xSide, y });
			}
		});

		// Check horizontal sides (skip when slope is near-zero to avoid division by zero)
		if (Math.abs(m) > 1e-10) {
			[rect.top, rect.top + rect.height].forEach(ySide => {
				const x = px + (ySide - py) / m;
				if (x >= rect.left && x <= rect.left + rect.width) {
					points.push({ x, y: ySide });
				}
			});
		}

		// At this point `points` contains exactly 2 intersection coordinates
		return points;
	}

	// Draw an arrow from (x1,y1) to (x2,y2) on the given canvas context.
	function drawArrow(ctx, x1, y1, x2, y2, opts = {}) { // thanks to GPT
		const {
			color = '#111',
			width = 4,
			headLength = 12,
			headAngle = Math.PI / 8,
			lineDash = [],
			cap = 'round'
		} = opts;

		// Compute the direction angle of the arrow shaft
		const dx = x2 - x1;
		const dy = y2 - y1;
		const angle = Math.atan2(dy, dx);

		ctx.save();
		ctx.strokeStyle = color;
		ctx.fillStyle = color;
		ctx.lineWidth = width;
		ctx.setLineDash(lineDash);
		ctx.lineCap = cap;
		ctx.lineJoin = 'round';

		// Draw the arrow shaft
		ctx.beginPath();
		ctx.moveTo(x1, y1);
		ctx.lineTo(x2, y2);
		ctx.stroke();

		// Draw the filled isosceles arrowhead
		const x3 = x2 - headLength * Math.cos(angle - headAngle);
		const y3 = y2 - headLength * Math.sin(angle - headAngle);
		const x4 = x2 - headLength * Math.cos(angle + headAngle);
		const y4 = y2 - headLength * Math.sin(angle + headAngle);

		ctx.beginPath();
		ctx.moveTo(x2, y2);
		ctx.lineTo(x3, y3);
		ctx.lineTo(x4, y4);
		ctx.closePath();
		ctx.fill();

		ctx.restore();
	}

	// Riempie il monitor di debug. Solo le righe che servono: la finestra e'
	// piccola, e un pannello pieno di numeri che non si guardano nasconde quelli
	// che contano. Prefissi: a.= AudioContext (main thread), w.= worklet,
	// m.= worker (merge/frame), o.= posizione dell'oscillatore, i.= ingressi.
	function debugStatus() {
		let d = {};
		const n2 = v => typeof v == 'number' ? v.toFixed(2) : v;

		// Posizione dell'oscillatore e bersaglio del pad: se o.pos non si muove il
		// suono resta spettralmente fermo, e la causa e' a monte (motion, drag);
		// se o.pos si muove ma il suono e' fermo, i frame non arrivano al worklet
		// (v. w.starved_s)
		if (oscOutStatus)
			d['o.pos'] = `${n2(oscOutStatus.posx)} ${n2(oscOutStatus.posy)}`;
		if (oscOutStatus)
			d['o.lfo'] = `${n2(oscOutStatus.lfox)} ${n2(oscOutStatus.lfoy)}`;
		if (oscInStatus) {
			d['i.target'] = `${n2(oscInStatus.targetx)} ${n2(oscInStatus.targety)}`;
			d['i.dragging'] = oscInStatus.dragging;
		}

		// Percorso dei frame, dal worker al worklet. w.wraps_s e' quanti frame
		// l'oscillatore consuma in un secondo (~47 a 48kHz) ed e' il metro di
		// tutti gli altri: received_s quanti ne arrivano, starved_s quante volte
		// la coda era vuota e si e' ripetuto l'ultimo frame (suono immobile se
		// succede sempre, click se succede a tratti), dropped_s quanti se ne
		// buttano perche' la coda e' piena
		d['w.wraps_s'] = oscMonitor.wraps_s ?? 'n/d';
		d['w.received_s'] = oscMonitor.received_s ?? 'n/d';
		d['w.starved_s'] = oscMonitor.starved_s ?? 'n/d';
		d['w.dropped_s'] = oscMonitor.dropped_s ?? 'n/d';
		d['w.queued'] = oscMonitor.frames_queued ?? 'n/d';

		// Il worker: frame consegnati al secondo, costo per frame contro il budget
		// disponibile (un hop). m.frame_max_ms vicino a m.budget_ms vuol dire che
		// il worker e' al limite. m.waves a 0/0 = nessuna wave caricata, il worker
		// produce zeri e non c'e' suono
		d['m.delivered_s'] = workerMonitor.delivered_s ?? 'n/d';
		d['m.frame_ms_s'] = workerMonitor.frame_time_acc ?? 'n/d';
		d['m.frame_max_ms'] = workerMonitor.frame_max_ms ?? 'n/d';
		d['m.budget_ms'] = n2(workerMonitor.budget_ms ?? 'n/d');
		d['m.waves'] = `${workerMonitor.wave_x ?? '?'} ${workerMonitor.wave_y ?? '?'}`;
		d['m.in_resync'] = workerMonitor.in_resync ?? 'n/d';
		d['m.merge_max_ms'] = workerMonitor.call_max_ms ?? 'n/d';

		// Il thread audio: tempo speso in process() nell'ultimo secondo e chiamata
		// piu' lenta (sopra il render quantum e' un click), e la raffica piu'
		// lunga di quantum consecutivi - se e' alta il thread audio renderizza a
		// scatti e la coda dei frame deve coprire un intero scatto
		d['w.ms_s'] = oscMonitor.time_acc ?? 'n/d';
		d['w.call_max_ms'] = oscMonitor.call_max_ms ?? 'n/d';
		d['w.burst'] = oscMonitor.max_quanta_burst ?? 'n/d';

		// L'uscita audio: buffer interno del contesto e latenza di uscita, frame
		// del vocoder che stanno in un buffer (da cui si dimensiona la coda, v.
		// sizeFrameQueue), e gli underrun contati dal dispositivo - se crescono,
		// il vuoto si crea sotto l'applicazione (v. test-tone.html)
		for (let k in audioLatency)
			d['a.' + k] = n2(audioLatency[k]);
		if (playbackStats && playbackStats.underrunEvents !== undefined) {
			d['a.underruns'] = playbackStats.underrunEvents;
			d['a.underrun_s'] = n2(playbackStats.underrunDuration);
		}

		function getVal(k) {
			if (typeof (d[k]) == 'number') return d[k].toFixed(4);
			return d[k];
		}
		let txt = Object.keys(d).map(x => `${x.padStart(14, ' ')}: ${getVal(x)}`).join('\n');
		$('.debug-monitor').text(txt);
	}

	// Render a text message on the info canvas overlay.
	// Skips redundant redraws unless `forced` is true.
	function showInfo(txt, forced) {
		if (NO_DRAW)
			return;
		if (txt == showInfo.lastTxt && !forced)
			return;
		showInfo.lastTxt = txt;
		canvases.info.jc.stop();
		canvases.info.jc.fadeIn(0);
		let c = canvases.info.ctx;
		c.font = '20px sans-serif';
		c.fillStyle = '#0056b3';
		let x = 20 + space.left;
		let y = 50 + space.top;
		c.clearRect(0, 0, w, w);
		for (let line of txt.split('\n')) {
			c.fillText(line, x, y);
			y += 30;
		}
	}

	// Fade out the info canvas overlay.
	function clearInfo() {
		canvases.info.jc.fadeOut(3000, () => canvases.info.jc.stop());
	}

	// Fetch the list of impulse-response files and populate the reverb-type selector.
	async function initIrSelector() {
		let irs = await fetch('rev-ir-lr.json').then(r => r.json());
		let sel = $('[par="revtype"]');
		for (let i = 0; i < irs.length; i++) {
			sel.append(`<option value="${irs[i]}">${irs[i]}</option>`);
		}
		sel.val(irs[0]);
		paramStore.set('revtype', $parval('revtype'), { source: 'ui' });
	}


	// Handle fullscreen toggle by recalculating the pad layout.
	function setFullscreen(value) {
		reposition();
	}

	// Il resize non ha piu' un listener suo qui: lo gestisce view.js con un
	// unico debounce, che aggiorna `vertical` e poi chiama mousepad.reposition().
	// Con due listener indipendenti (debounce 0 ms qui, 200 ms la') niente
	// garantiva l'ordine fra le due cose.

	// Public API exposed to the rest of the application (unchanged shape,
	// plus debugStatus which pad-model.js needs to call).
	return {
		init, reposition, redraw,
		redrawInfo,
		setWave,
		setInputEnvelope,
		setMode,
		getMode: () => mode,
		showOscStatus,
		showCursor,
		getStatus: () => padModel.getStatus(),
		setStatus: x => padModel.setStatus(x),
		updateMotionUI,
		fillLinSpeedStops,
		updateEffectsParams: () => padModel.updateEffectsParams(),
		updateMotionParams: () => padModel.updateMotionParams(),
		clearInfo,
		forcePosition: () => padModel.forcePosition(),
		setFullscreen,
		setTarget: (x, y) => padModel.setTarget(x, y),
		midiTarget: (x, y) => padModel.midiTarget(x, y),
		debugStatus,
	}
})();
