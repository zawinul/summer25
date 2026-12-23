/*
	spectral-view.js - il tab "spectral" (v. spectral-spec.md).

	In alto due righe, gain e transpose, ciascuna con X, Y e Out. Poi il blocco
	merge: copie collegate del selettore, dello slider mix e dei cursori p1..p8.
	Gli equalizzatori stanno in un tab a parte, "eq" (.eq-controls), ma li
	gestisce sempre questo file: tre sezioni a fisarmonica X, Y e Out, una riga
	compatta con lo spettro dal vivo e la curva dell'EQ, che con un clic si
	espande nell'editor completo (nodi trascinabili + riga dei valori). Lo
	spettro dal vivo si chiede al worker solo mentre e' visibile il tab eq.

	Lo stato vero sta nei controlli [par] (transposeS, gainS, l'hidden eqS col
	JSON dell'EQ) e in paramStore: questo file li legge e li scrive, non tiene
	una copia propria. La curva la calcola eqResponse() di common.js, la stessa
	funzione che usa il worker per applicarla.

	Solo situazione desktop: su mobile init() non viene chiamata.
*/

let spectralView = (function () {

	function log() {
		let pars = ['spectral'];
		for (let i = 0; i < arguments.length; i++)
			pars.push(arguments[i]);
		console.log(...pars);
	}

	const SECTIONS = ['X', 'Y', 'M'];
	const PARAM_NAMES = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
	const CIRCLED = ['①', '②', '③', '④', '⑤'];
	const TYPE_LABELS = { lowcut: 'Low cut', lowshelf: 'Low shelf', peak: 'Peak', highshelf: 'High shelf', highcut: 'High cut' };

	// asse y dell'editor (dB della curva) e scala dello spettro di sfondo (dB
	// rispetto a una sinusoide a piena scala, come i meter di view.js)
	const AXIS_BANDS = { min: -24, max: 18, step: 6 };
	// free: sotto EQ_FREE_DB_MIN (la riga -inf) un po' di margine per i nodi
	const AXIS_FREE = { min: -66, max: 15, step: 12 };
	const SPEC_DB_MIN = -84, SPEC_DB_MAX = 6;
	const NODE_RADIUS = 7;		// px CSS
	const POINT_RADIUS = 5;		// punti dell'EQ free
	const HIT_RADIUS = 12;

	let initialized = false;
	let visible = false;
	let openSec = null;			// sezione espansa, o null (stato della vista, non va nei preset)
	let fMin = EQ_FREQ_MIN, fMax = EQ_FREQ_MAX;
	let colors = {};

	// per sezione: eq (oggetto, da paramStore), cache delle curve per il canvas
	const state = {};
	let lastSpectra = null;

	// trascinamento di un nodo
	let drag = null;			// { sec, band, pointerId } (band = indice del punto nell'EQ free)
	let hover = null;			// { sec, band }
	let selected = {};			// sec -> ultima banda toccata (bersaglio della rotella fuori dai nodi)

	function $sec(sec) {
		return $(`.eq-controls .sp-section[data-sec="${sec}"]`);
	}

	function sampleRate() {
		return (typeof audioContext != 'undefined' && audioContext) ? audioContext.sampleRate : 48000;
	}

	// ------------------------------------------------------------ init

	function init() {
		if (initialized)
			return;
		initialized = true;
		fMax = Math.min(EQ_FREQ_MAX, sampleRate() / 2);

		const css = getComputedStyle(document.documentElement);
		const tok = (n, d) => (css.getPropertyValue(n) || '').trim() || d;
		colors = {
			accent: tok('--accent', '#007bff'),
			grid: tok('--meter-grid', '#dcdcdc'),
			ink: tok('--ink', '#333'),
			muted: tok('--ink-hint', '#808080'),
			contour: tok('--contour', '#e8590c'),
			surface: tok('--surface', '#fff'),
		};

		for (const sec of SECTIONS) {
			state[sec] = { eq: eqParse(paramStore.get('eq' + sec)), curve: null, bandCurves: null, curveW: 0 };
			initSection(sec);
		}
		$('.eq-controls .sp-eq-type button').on('click', function () {
			setType($(this).attr('data-type'));
		});
		showType();
		initMergeCopies();
		initParams();
		paramStore.subscribe(onParamStoreChange);

		// non il resize della finestra: view.js riapplica il layout (e quindi la
		// misura del tab) con 200 ms di ritardo
		const ro = new ResizeObserver(() => {
			if (visible)
				syncSizes();
		});
		for (const sec of SECTIONS)
			ro.observe($sec(sec).find('.sp-canvas')[0]);
	}

	function initSection(sec) {
		const $s = $sec(sec);
		const canvas = $s.find('.sp-canvas')[0];

		// doppio clic sugli slider: torna a 0
		$(`.spectral-controls [par="gain${sec}"], .spectral-controls [par="transpose${sec}"]`).on('dblclick', function () {
			setParValue($(this).attr('par'), 0);
		});

		// clic sull'intestazione della sezione aperta (fuori dai controlli): chiude
		$s.find('.sp-head').on('click', function (evt) {
			if (openSec == sec)
				setOpen(null);
		});

		canvas.addEventListener('pointerdown', evt => onPointerDown(sec, evt));
		canvas.addEventListener('pointermove', evt => onPointerMove(sec, evt));
		canvas.addEventListener('pointerup', evt => onPointerUp(sec, evt));
		canvas.addEventListener('pointercancel', evt => onPointerUp(sec, evt));
		canvas.addEventListener('pointerleave', () => {
			if (hover && hover.sec == sec && !drag) {
				hover = null;
				drawSection(sec);
			}
		});
		canvas.addEventListener('dblclick', evt => onDblClick(sec, evt));
		canvas.addEventListener('wheel', evt => onWheel(sec, evt), { passive: false });
		canvas.addEventListener('contextmenu', evt => onContextMenu(sec, evt));

		buildValues(sec);
		$('<div class="sp-free-hint"></div>').text('click: add a point · drag: move · double click: delete').appendTo($s);
		showHeader(sec);
	}

	// ------------------------------------------------- lettura / scrittura

	function cloneEq(sec) {
		return JSON.parse(JSON.stringify(state[sec].eq));
	}

	// scrive il JSON nell'hidden [par] e lancia un input nativo: lo vede il
	// listener in capture di paramStore (e da li' updateSpectralParams -> worker)
	function writeEq(sec, eq) {
		const el = $(`[par="eq${sec}"]`)[0];
		el.value = JSON.stringify(eq);
		el.dispatchEvent(new Event('input', { bubbles: true }));
	}

	// un solo tipo per i tre EQ; ogni JSON porta entrambi i set, quindi cambiare
	// tipo non tocca ne' le bande ne' i punti
	function setType(type) {
		closeMenu();
		for (const sec of SECTIONS) {
			const eq = cloneEq(sec);
			eq.type = type;
			writeEq(sec, eq);
		}
	}

	function isFree(sec) {
		return state[sec].eq.type == 'free';
	}

	function showType() {
		for (const sec of SECTIONS)
			$sec(sec).toggleClass('free', isFree(sec));
		$('.eq-controls .sp-eq-type button').each(function () {
			$(this).toggleClass('on', $(this).attr('data-type') == state.X.eq.type);
		});
	}

	function setParValue(name, value) {
		const el = $par(name)[0];
		if (!el)
			return;
		el.value = value;
		el.dispatchEvent(new Event('input', { bubbles: true }));
		el.dispatchEvent(new Event('change', { bubbles: true }));
	}

	function onParamStoreChange(name, value) {
		let m = /^(eq|gain|transpose)([XYM])$/.exec(name);
		if (m) {
			const sec = m[2];
			if (m[1] == 'eq') {
				state[sec].eq = eqParse(value, msg => log(`eq${sec}: ${msg}`));
				state[sec].curve = null;
				syncValues(sec);
				showType();
			}
			showHeader(sec);
			if (visible)
				drawSection(sec);
			return;
		}
		if (name == 'merge-mode' || name == 'merge-mix') {
			syncMergeCopies();
			return;
		}
		m = /^merge\.(p[1-8])$/.exec(name);
		if (m)
			showParam(m[1], value);
	}

	function fmtSigned(v, digits) {
		v = Number(v) || 0;
		return (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(digits);
	}

	function showHeader(sec) {
		const $c = $('.spectral-controls');
		$c.find(`[data-show="transpose${sec}"]`).text(fmtSigned(paramStore.get('transpose' + sec), 2) + ' st');
		$c.find(`[data-show="gain${sec}"]`).text(fmtSigned(paramStore.get('gain' + sec), 1) + ' dB');
	}

	// ------------------------------------------------------ fisarmonica

	function setOpen(sec) {
		openSec = sec;
		for (const s of SECTIONS)
			$sec(s).toggleClass('open', s == sec);
		syncSizes();
	}

	// visible = tab eq aperto (canvas da disegnare, spettri da chiedere); il
	// tab spectral ha solo slider, basta risincronizzare le copie del merge
	function onModeChange(mode) {
		if (!initialized)
			return;
		if (mode == 'spectral')
			syncMergeCopies();
		const v = mode == 'eq';
		if (v == visible)
			return;
		visible = v;
		if (visible)
			syncSizes();
	}

	function isVisible() {
		return visible;
	}

	// buffer dei canvas = dimensione CSS x devicePixelRatio
	function syncSizes() {
		const dpr = window.devicePixelRatio || 1;
		for (const sec of SECTIONS) {
			const c = $sec(sec).find('.sp-canvas')[0];
			const w = Math.max(1, Math.round(c.clientWidth * dpr));
			const h = Math.max(1, Math.round(c.clientHeight * dpr));
			if (c.width != w || c.height != h) {
				c.width = w;
				c.height = h;
				state[sec].curve = null;
			}
		}
		drawAll();
	}

	function getGraphRequest() {
		const c = $sec('X').find('.sp-canvas')[0];
		return { size: Math.max(16, c.width), minFreq: fMin, maxFreq: fMax };
	}

	// --------------------------------------------------------- geometria

	const logSpan = () => Math.log(fMax / fMin);
	const freqToX = (f, w) => w * Math.log(f / fMin) / logSpan();
	const xToFreq = (x, w) => fMin * Math.exp(x / w * logSpan());
	const axisOf = sec => isFree(sec) ? AXIS_FREE : AXIS_BANDS;
	const dbToY = (db, h, ax) => h * (ax.max - db) / (ax.max - ax.min);
	const yToDb = (y, h, ax) => ax.max - y / h * (ax.max - ax.min);
	const ampToDb = a => a > 0 ? 20 * Math.log10(a) : -120;

	// curva totale e delle singole bande, una per pixel; rifatte solo quando
	// cambia l'EQ o la larghezza
	function ensureCurves(sec, w) {
		const st = state[sec];
		if (st.curve && st.curveW == w)
			return;
		const freqs = new Float32Array(w);
		for (let p = 0; p < w; p++)
			freqs[p] = xToFreq(p + .5, w);
		const sr = sampleRate();
		st.curve = eqResponse(st.eq, freqs, sr);
		st.bandCurves = isFree(sec) ? [] : st.eq.bands.map(b => {
			if (!b.on)
				return null;
			const c = eqBandCoefs(b, sr);
			const out = new Float32Array(w);
			for (let p = 0; p < w; p++)
				out[p] = eqBandAmp(c, freqs[p]);
			return out;
		});
		st.curveW = w;
	}

	// posizione del nodo della banda in px di buffer: x = freq, y = gain (per i
	// cut, che non hanno gain, la risposta della banda alla sua frequenza)
	function nodePos(sec, i, w, h) {
		if (isFree(sec)) {
			const p = state[sec].eq.points[i];
			return { x: freqToX(p.freq, w), y: dbToY(p.gain, h, AXIS_FREE) };
		}
		const b = state[sec].eq.bands[i];
		let db = b.gain;
		if (eqIsCut(b.type))
			db = ampToDb(eqBandAmp(eqBandCoefs(b, sampleRate()), b.freq));
		return { x: freqToX(b.freq, w), y: dbToY(db, h, AXIS_BANDS) };
	}

	// --------------------------------------------------------- disegno

	function drawSpectra(data) {
		lastSpectra = data;
		if (visible)
			drawAll();
	}

	function drawAll() {
		for (const sec of SECTIONS)
			drawSection(sec);
	}

	const SPEC_KEY = { X: 'x', Y: 'y', M: 'm' };

	function drawSection(sec) {
		const canvas = $sec(sec).find('.sp-canvas')[0];
		const w = canvas.width, h = canvas.height;
		if (w < 2 || h < 2)
			return;
		const ctx = canvas.getContext('2d');
		const dpr = window.devicePixelRatio || 1;
		const expanded = openSec == sec;
		const st = state[sec];
		const ax = axisOf(sec);
		ctx.clearRect(0, 0, w, h);

		if (expanded)
			drawGrid(ctx, w, h, dpr, ax);
		else {
			// riga compatta: solo lo 0 dB
			ctx.strokeStyle = colors.grid;
			ctx.lineWidth = 1;
			ctx.beginPath();
			const y0 = Math.round(dbToY(0, h, ax)) + .5;
			ctx.moveTo(0, y0);
			ctx.lineTo(w, y0);
			ctx.stroke();
		}

		// spettro dal vivo, dopo l'EQ
		const spec = lastSpectra && lastSpectra[SPEC_KEY[sec]];
		if (spec && spec.length) {
			const ref = fftSize * .27;
			ctx.beginPath();
			ctx.moveTo(0, h);
			for (let p = 0; p < w; p++) {
				const v = spec[Math.min(spec.length - 1, Math.floor(p * spec.length / w))];
				const db = v > 0 ? 20 * Math.log10(v / ref) : -200;
				const y = h * (SPEC_DB_MAX - Math.max(db, SPEC_DB_MIN)) / (SPEC_DB_MAX - SPEC_DB_MIN);
				ctx.lineTo(p, y);
			}
			ctx.lineTo(w, h);
			ctx.closePath();
			ctx.fillStyle = hexAlpha(colors.accent, expanded ? .16 : .22);
			ctx.fill();
		}

		ensureCurves(sec, w);
		const bypass = st.eq.bypass;

		// risposte delle singole bande, in trasparenza
		if (expanded) {
			st.bandCurves.forEach((bc, i) => {
				if (!bc)
					return;
				const sel = (hover && hover.sec == sec && hover.band == i) || (drag && drag.sec == sec && drag.band == i);
				ctx.strokeStyle = hexAlpha(colors.contour, sel ? .55 : .25);
				ctx.lineWidth = dpr;
				ctx.beginPath();
				for (let p = 0; p < w; p++) {
					const y = dbToY(ampToDb(bc[p]), h, ax);
					if (p == 0) ctx.moveTo(p, y); else ctx.lineTo(p, y);
				}
				ctx.stroke();
			});
		}

		// curva totale: tratteggiata e grigia in bypass
		ctx.strokeStyle = bypass ? colors.muted : colors.contour;
		ctx.lineWidth = (expanded ? 2 : 1.5) * dpr;
		ctx.setLineDash(bypass ? [4 * dpr, 4 * dpr] : []);
		ctx.beginPath();
		for (let p = 0; p < w; p++) {
			let db = ampToDb(st.curve[p]);
			// lo zero si disegna sulla riga -inf, non fuori dal canvas
			if (isFree(sec))
				db = Math.max(db, EQ_FREE_DB_MIN);
			const y = dbToY(db, h, ax);
			if (p == 0) ctx.moveTo(p, y); else ctx.lineTo(p, y);
		}
		ctx.stroke();
		ctx.setLineDash([]);

		if (expanded)
			drawNodes(ctx, sec, w, h, dpr);
	}

	function drawGrid(ctx, w, h, dpr, ax) {
		ctx.lineWidth = 1;
		ctx.font = `${Math.round(10 * dpr)}px sans-serif`;
		ctx.textBaseline = 'top';
		ctx.textAlign = 'left';
		// ottave sui do: C1 = 32.7 Hz
		for (let oct = 0; oct <= 10; oct++) {
			const f = 440 * Math.pow(2, (12 * (oct + 1) - 69) / 12);
			if (f < fMin || f > fMax)
				continue;
			const x = Math.round(freqToX(f, w)) + .5;
			ctx.strokeStyle = colors.grid;
			ctx.beginPath();
			ctx.moveTo(x, 0);
			ctx.lineTo(x, h);
			ctx.stroke();
			ctx.fillStyle = colors.muted;
			const hz = f >= 1000 ? (f / 1000).toFixed(f >= 10000 ? 0 : 1) + 'k' : Math.round(f);
			ctx.fillText(`C${oct} ${hz}`, x + 2 * dpr, h - 12 * dpr);
		}
		// dB: una riga ogni ax.step, lo 0 marcato
		ctx.textAlign = 'right';
		for (let db = ax.min + 6; db < ax.max; db += ax.step) {
			const y = Math.round(dbToY(db, h, ax)) + .5;
			ctx.strokeStyle = db == 0 ? colors.muted : colors.grid;
			ctx.beginPath();
			ctx.moveTo(0, y);
			ctx.lineTo(w, y);
			ctx.stroke();
			ctx.fillStyle = colors.muted;
			// -inf sta sopra la riga: sotto ci sono le etichette delle frequenze
			if (ax == AXIS_FREE && db == EQ_FREE_DB_MIN)
				ctx.fillText('−∞', w - 3 * dpr, y - 12 * dpr);
			else
				ctx.fillText((db > 0 ? '+' : '') + db, w - 3 * dpr, y + 2 * dpr);
		}
	}

	function drawNodes(ctx, sec, w, h, dpr) {
		const eq = state[sec].eq;
		if (isFree(sec)) {
			eq.points.forEach((p, i) => {
				const { x, y } = nodePos(sec, i, w, h);
				const active = (hover && hover.sec == sec && hover.band == i) || (drag && drag.sec == sec && drag.band == i);
				ctx.beginPath();
				ctx.arc(x, y, POINT_RADIUS * dpr, 0, 2 * Math.PI);
				ctx.fillStyle = active ? colors.contour : colors.surface;
				ctx.fill();
				ctx.strokeStyle = colors.contour;
				ctx.lineWidth = 1.5 * dpr;
				ctx.stroke();
			});
			return;
		}
		ctx.font = `bold ${Math.round(10 * dpr)}px sans-serif`;
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		eq.bands.forEach((b, i) => {
			const { x, y } = nodePos(sec, i, w, h);
			const r = NODE_RADIUS * dpr;
			const active = (hover && hover.sec == sec && hover.band == i) || (drag && drag.sec == sec && drag.band == i);
			ctx.beginPath();
			ctx.arc(x, y, r, 0, 2 * Math.PI);
			ctx.fillStyle = !b.on ? colors.surface : active ? colors.contour : hexAlpha(colors.contour, .8);
			ctx.fill();
			ctx.strokeStyle = b.on ? colors.contour : colors.muted;
			ctx.lineWidth = 1.5 * dpr;
			ctx.stroke();
			ctx.fillStyle = b.on ? colors.surface : colors.muted;
			ctx.fillText(String(i + 1), x, y + .5);
		});
	}

	function hexAlpha(color, a) {
		const m = /^#([0-9a-f]{6})$/i.exec(color);
		if (!m)
			return color;
		const n = parseInt(m[1], 16);
		return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
	}

	// ------------------------------------------------------- interazione

	function canvasPoint(evt) {
		const c = evt.currentTarget;
		const r = c.getBoundingClientRect();
		return { x: (evt.clientX - r.left) * c.width / r.width, y: (evt.clientY - r.top) * c.height / r.height, c };
	}

	function hitNode(sec, pt) {
		const dpr = window.devicePixelRatio || 1;
		let best = -1, bestD = HIT_RADIUS * dpr;
		const n = isFree(sec) ? state[sec].eq.points.length : 5;
		for (let i = 0; i < n; i++) {
			const { x, y } = nodePos(sec, i, pt.c.width, pt.c.height);
			const d = Math.hypot(x - pt.x, y - pt.y);
			if (d <= bestD) {
				bestD = d;
				best = i;
			}
		}
		return best;
	}

	function onPointerDown(sec, evt) {
		closeMenu();
		// riga compatta: un clic la espande (e chiude l'altra)
		if (openSec != sec) {
			if (evt.button == 0)
				setOpen(sec);
			return;
		}
		if (evt.button != 0)
			return;
		const pt = canvasPoint(evt);
		let i = hitNode(sec, pt);
		if (isFree(sec)) {
			evt.preventDefault();
			// fuori dai punti: ne aggiunge uno, che si puo' subito trascinare
			if (i < 0)
				i = addPoint(sec, pt);
			drag = { sec, band: i };
			evt.currentTarget.setPointerCapture(evt.pointerId);
			drawSection(sec);
			return;
		}
		if (i < 0)
			return;
		selected[sec] = i;
		evt.preventDefault();
		if (evt.altKey) {
			const eq = cloneEq(sec);
			eq.bands[i].on = !eq.bands[i].on;
			writeEq(sec, eq);
			return;
		}
		drag = { sec, band: i };
		evt.currentTarget.setPointerCapture(evt.pointerId);
		drawSection(sec);
	}

	const pointFreq = pt => roundFreq(Math.min(fMax, Math.max(fMin, xToFreq(pt.x, pt.c.width))));
	const pointGain = pt => Math.round(Math.min(EQ_CURVE_MAX_DB, Math.max(EQ_FREE_DB_MIN, yToDb(pt.y, pt.c.height, AXIS_FREE))) * 10) / 10;

	function addPoint(sec, pt) {
		const eq = cloneEq(sec);
		const freq = pointFreq(pt);
		let i = eq.points.findIndex(p => p.freq > freq);
		if (i < 0)
			i = eq.points.length;
		eq.points.splice(i, 0, { freq, gain: pointGain(pt) });
		writeEq(sec, eq);
		return i;
	}

	function onPointerMove(sec, evt) {
		if (openSec != sec)
			return;
		const pt = canvasPoint(evt);
		if (drag && drag.sec == sec) {
			const eq = cloneEq(sec);
			if (isFree(sec)) {
				// un punto non scavalca i vicini: arrivato alla stessa frequenza
				// si ferma li', e il segmento diventa verticale
				const i = drag.band, ps = eq.points;
				const lo = i > 0 ? ps[i - 1].freq : fMin;
				const hi = i < ps.length - 1 ? ps[i + 1].freq : fMax;
				ps[i] = { freq: Math.min(hi, Math.max(lo, pointFreq(pt))), gain: pointGain(pt) };
				writeEq(sec, eq);
				return;
			}
			const b = eq.bands[drag.band];
			b.freq = roundFreq(Math.min(fMax, Math.max(fMin, xToFreq(pt.x, pt.c.width))));
			if (!eqIsCut(b.type))
				b.gain = Math.round(Math.min(EQ_BAND_GAIN_MAX, Math.max(-EQ_BAND_GAIN_MAX, yToDb(pt.y, pt.c.height, AXIS_BANDS))) * 10) / 10;
			writeEq(sec, eq);
			return;
		}
		const i = hitNode(sec, pt);
		const h = i < 0 ? null : { sec, band: i };
		const key = o => o ? o.sec + o.band : '';
		if (key(h) != key(hover)) {
			hover = h;
			pt.c.style.cursor = h ? 'grab' : '';
			drawSection(sec);
		}
	}

	function onPointerUp(sec, evt) {
		if (!drag || drag.sec != sec)
			return;
		drag = null;
		drawSection(sec);
	}

	function onDblClick(sec, evt) {
		if (openSec != sec)
			return;
		const i = hitNode(sec, canvasPoint(evt));
		if (i < 0)
			return;
		const eq = cloneEq(sec);
		if (isFree(sec)) {
			// tolto l'ultimo punto, eqParse rimette i due di default (piatto)
			eq.points.splice(i, 1);
			hover = null;
			writeEq(sec, eq);
			return;
		}
		eq.bands[i] = eqDefaultBand(i);
		writeEq(sec, eq);
	}

	// rotella: Q del nodo sotto il puntatore, o dell'ultima banda toccata
	function onWheel(sec, evt) {
		if (openSec != sec || isFree(sec))
			return;
		let i = hitNode(sec, canvasPoint(evt));
		if (i < 0)
			i = selected[sec];
		if (i === undefined || i < 0)
			return;
		evt.preventDefault();
		const eq = cloneEq(sec);
		const b = eq.bands[i];
		const k = Math.exp((evt.deltaY < 0 ? 1 : -1) * .08);
		b.q = Math.round(Math.min(EQ_Q_MAX, Math.max(EQ_Q_MIN, b.q * k)) * 100) / 100;
		selected[sec] = i;
		writeEq(sec, eq);
	}

	function roundFreq(f) {
		const step = f < 100 ? 1 : f < 1000 ? 5 : f < 10000 ? 10 : 50;
		return Math.round(f / step) * step;
	}

	// clic destro su un nodo: menu con tipo (bande 1 e 5), slope, on/off, reset
	function onContextMenu(sec, evt) {
		if (openSec != sec || isFree(sec))
			return;
		const i = hitNode(sec, canvasPoint(evt));
		if (i < 0)
			return;
		evt.preventDefault();
		openMenu(sec, i, evt.clientX, evt.clientY);
	}

	function openMenu(sec, i, cx, cy) {
		closeMenu();
		const b = state[sec].eq.bands[i];
		const menu = $('<div class="sp-menu"></div>');
		const item = (text, checked, fn) => $('<div class="sp-menu-item"></div>')
			.toggleClass('checked', !!checked)
			.text(text)
			.on('click', () => {
				const eq = cloneEq(sec);
				fn(eq.bands[i]);
				writeEq(sec, eq);
				closeMenu();
			})
			.appendTo(menu);
		$('<div class="sp-menu-title"></div>').text(`${CIRCLED[i]} band ${i + 1}`).appendTo(menu);
		if (EQ_BAND_TYPES[i].length > 1) {
			for (const t of EQ_BAND_TYPES[i])
				item(TYPE_LABELS[t], b.type == t, x => x.type = t);
			$('<div class="sp-menu-sep"></div>').appendTo(menu);
			for (const sl of EQ_SLOPES)
				item(`cut slope ${sl} dB/oct`, eqIsCut(b.type) && b.slope == sl, x => {
					x.slope = sl;
					x.type = EQ_BAND_TYPES[i].find(eqIsCut);
				});
			$('<div class="sp-menu-sep"></div>').appendTo(menu);
		}
		item(b.on ? 'turn off' : 'turn on', false, x => x.on = !x.on);
		item('reset band', false, x => Object.assign(x, eqDefaultBand(i)));
		menu.appendTo('body').css({ left: cx, top: cy });
		// non oltre il bordo della finestra
		const r = menu[0].getBoundingClientRect();
		if (r.right > window.innerWidth)
			menu.css('left', Math.max(0, cx - r.width));
		if (r.bottom > window.innerHeight)
			menu.css('top', Math.max(0, cy - r.height));
		setTimeout(() => $(document).on('pointerdown.spmenu', e => {
			if (!$(e.target).closest('.sp-menu').length)
				closeMenu();
		}), 0);
	}

	function closeMenu() {
		$('.sp-menu').remove();
		$(document).off('pointerdown.spmenu');
	}

	// --------------------------------------------------- riga dei valori

	// una tabella a 5 colonne (una per banda): on, tipo, freq, gain, Q, slope
	function buildValues(sec) {
		const box = $sec(sec).find('.sp-values').empty();
		const table = $('<table class="sp-table"></table>').appendTo(box);
		const rows = {};
		for (const r of ['head', 'type', 'freq', 'gain', 'q', 'slope']) {
			rows[r] = $('<tr></tr>').appendTo(table);
			$('<th></th>').text({ head: '', type: 'type', freq: 'Hz', gain: 'dB', q: 'Q', slope: 'slope' }[r]).appendTo(rows[r]);
		}
		for (let i = 0; i < 5; i++) {
			const td = r => $('<td></td>').attr('data-band', i).appendTo(rows[r]);
			$('<label class="sp-on" title="band on/off (alt+click on the node)"></label>')
				.append($('<input type="checkbox" data-f="on">'))
				.append(document.createTextNode(' ' + CIRCLED[i]))
				.appendTo(td('head'));
			if (EQ_BAND_TYPES[i].length > 1) {
				const s = $('<select data-f="type"></select>');
				for (const t of EQ_BAND_TYPES[i])
					$('<option></option>').attr('value', t).text(TYPE_LABELS[t]).appendTo(s);
				s.appendTo(td('type'));
			}
			else
				$('<span class="sp-type"></span>').text(TYPE_LABELS.peak).appendTo(td('type'));
			$(`<input type="number" data-f="freq" min="${EQ_FREQ_MIN}" max="${EQ_FREQ_MAX}" step="1">`).appendTo(td('freq'));
			$(`<input type="number" data-f="gain" min="${-EQ_BAND_GAIN_MAX}" max="${EQ_BAND_GAIN_MAX}" step="0.1">`).appendTo(td('gain'));
			$(`<input type="number" data-f="q" min="${EQ_Q_MIN}" max="${EQ_Q_MAX}" step="0.05">`).appendTo(td('q'));
			if (EQ_BAND_TYPES[i].length > 1) {
				const s = $('<select data-f="slope"></select>');
				for (const sl of EQ_SLOPES)
					$('<option></option>').attr('value', sl).text(sl + ' dB/oct').appendTo(s);
				s.appendTo(td('slope'));
			}
			else
				td('slope');
		}

		box.on('input change', '[data-f]', function (evt) {
			const i = Number($(this).closest('td').attr('data-band'));
			const f = $(this).attr('data-f');
			const eq = cloneEq(sec);
			const b = eq.bands[i];
			if (f == 'on')
				b.on = this.checked;
			else if (f == 'type' || f == 'slope') {
				if (f == 'type')
					b.type = this.value;
				else
					b.slope = Number(this.value);
			}
			else {
				// numeri: si applicano solo se validi, e senza riscrivere il
				// campo mentre ci si sta scrivendo (lo riallinea il blur)
				const v = Number(this.value);
				if (this.value === '' || !isFinite(v))
					return;
				const lim = { freq: [EQ_FREQ_MIN, EQ_FREQ_MAX], gain: [-EQ_BAND_GAIN_MAX, EQ_BAND_GAIN_MAX], q: [EQ_Q_MIN, EQ_Q_MAX] }[f];
				if (evt.type == 'input' && (v < lim[0] || v > lim[1]))
					return;
				b[f] = Math.min(lim[1], Math.max(lim[0], v));
			}
			selected[sec] = i;
			writeEq(sec, eq);
		});
		box.on('blur', 'input[type="number"]', () => syncValues(sec));
		syncValues(sec);
	}

	function syncValues(sec) {
		const eq = state[sec].eq;
		const box = $sec(sec).find('.sp-values');
		const focused = document.activeElement;
		eq.bands.forEach((b, i) => {
			const cells = box.find(`td[data-band="${i}"]`);
			const set = (f, v) => {
				const el = cells.find(`[data-f="${f}"]`)[0];
				if (!el || el == focused)
					return;
				if (el.type == 'checkbox')
					el.checked = v;
				else
					el.value = v;
			};
			set('on', b.on);
			set('type', b.type);
			set('freq', Math.round(b.freq));
			set('gain', b.gain.toFixed(1));
			set('q', b.q.toFixed(2));
			set('slope', b.slope || 12);
			const cut = eqIsCut(b.type);
			cells.find('[data-f="gain"]').prop('disabled', cut);
			cells.find('[data-f="q"]').prop('disabled', cut && b.slope != 12);
			cells.find('[data-f="slope"]').prop('disabled', !cut);
			cells.toggleClass('off', !b.on);
		});
	}

	// --------------------------------------------- copie di merge e mix

	function initMergeCopies() {
		const orig = $par('merge-mode')[0];
		const copy = $('.spectral-controls [par-link="merge-mode"]');
		copy.on('change', function () {
			orig.value = this.value;
			orig.dispatchEvent(new Event('input', { bubbles: true }));
			orig.dispatchEvent(new Event('change', { bubbles: true }));
		});
		// customEdit ripopola il select originale (libreria + preset utente)
		new MutationObserver(syncMergeCopies).observe(orig, { childList: true, subtree: true });

		const mix = $par('merge-mix');
		const mixCopy = $('.spectral-controls [par-link="merge-mix"]');
		mixCopy.attr({ min: mix.attr('min'), max: mix.attr('max'), step: mix.attr('step'), list: mix.attr('list') });
		mixCopy.on('input', function () {
			const el = mix[0];
			el.value = this.value;
			el.dispatchEvent(new Event('input', { bubbles: true }));
		});
		mixCopy.on('change', () => mix[0].dispatchEvent(new Event('change', { bubbles: true })));
		mixCopy.on('dblclick', () => {
			mixCopy.val(.5).trigger('input');
		});
		syncMergeCopies();
	}

	function syncMergeCopies() {
		const orig = $par('merge-mode');
		const copy = $('.spectral-controls [par-link="merge-mode"]');
		if (copy.html() != orig.html())
			copy.html(orig.html());
		copy.val(orig.val());
		const mixCopy = $('.spectral-controls [par-link="merge-mix"]');
		if (document.activeElement != mixCopy[0])
			mixCopy.val($par('merge-mix').val());
	}

	// ------------------------------------------------------ p1..p8

	function initParams() {
		const grid = $('.spectral-controls .sp-params').empty();
		for (const n of PARAM_NAMES) {
			const cell = $('<div class="sp-param"></div>').attr('data-p', n).attr('title', n).appendTo(grid);
			$('<div class="sp-param-label"></div>').text(n).appendTo(cell);
			const row = $('<div class="sp-param-row"></div>').appendTo(cell);
			$('<input type="range" min="0" max="1" step="0.01" list="spectral-param-ticks">')
				.on('input', function () {
					customEdit.setParam(n, Number(this.value));
				})
				.appendTo(row);
			$('<span class="sp-param-val"></span>').appendTo(row);
			const v = paramStore.get('merge.' + n);
			showParam(n, v === undefined ? .5 : v);
		}
		showParamNames(customEdit.getParamNames());
		customEdit.onParamNamesChange(showParamNames);
	}

	function showParam(n, v) {
		const cell = $(`.spectral-controls .sp-param[data-p="${n}"]`);
		const input = cell.find('input')[0];
		v = Number(v);
		if (input && document.activeElement != input)
			input.value = v;
		cell.find('.sp-param-val').text(isFinite(v) ? v.toFixed(2) : '');
	}

	// la label e' il nome dato dallo script; il tooltip dice sempre pN (nome
	// della variabile negli script e del mapping MIDI)
	function showParamNames(names) {
		for (const n of PARAM_NAMES) {
			const name = (names && names[n]) || n;
			const cell = $(`.spectral-controls .sp-param[data-p="${n}"]`);
			cell.find('.sp-param-label').text(name);
			cell.attr('title', name == n ? n : `${n}: ${name}`);
		}
	}

	return {
		init,
		onModeChange,
		isVisible,
		getGraphRequest,
		drawSpectra,
	};
})();
