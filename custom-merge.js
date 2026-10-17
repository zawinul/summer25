/*
	custom-merge.js - compilazione ed esecuzione degli scriptlet del merge custom
	dentro il worker vocoder.

	Fa per il worker quello che custom-effect.js fa per il worklet: gli script
	utente vengono compilati con new Function, senza sandbox. E' voluto.

	I tre scriptlet vedono le chiavi di cfg come variabili locali e l'oggetto mem
	come memoria persistente fra una chiamata e l'altra:

		init      una volta sola, quando gli script vengono applicati
		onChange  a ogni variazione di mix / p1..p8
		process   per ogni frame di analisi

	Contratto di process:
		in scope, oltre a mem:
			nbands       numero di bande (= fftSize / 2)
			sampleRate   frequenza di campionamento
			sx, sy       array di nbands oggetti { f, a }, indice = banda:
			             f = frequenza reale della banda (centro + deviazione di
			             fase), a = magnitude. Riusati fra i frame: leggerli, non
			             conservarne i riferimenti.
			sm           come sx/sy, ma l'uscita del merge del frame PRECEDENTE,
			             gia' compattata per banda (stesso { f, a } per banda, non
			             i punti grezzi passati a emit). Al primo frame a = 0 per
			             ogni banda. Riusato fra i frame come sx/sy.
			mix          crossfade X/Y (0..1), alias merge
			p1..p8       gli otto parametri utente della modale (0..1, salvati col preset)
			mousex/mousey, t, count
			rnd(x)       casuale in [0,1): senza argomento Math.random(), con
			             argomento pseudo-casuale deterministico (stesso x, stesso valore)
			midi         stato MIDI (note, cc, pitchBend, ...), v. _emptyMidi.
			             Una sua variazione rilancia onChange
			contour      inviluppo delle ampiezze di uno spettro (v. sotto)
			contourDisplay  { x, y, m }, di default null: process puo' assegnare a
			             ciascun campo una funzione di contour (v. sopra) per farla
			             disegnare nei meter di X, Y e merged. Azzerato a ogni frame
			             prima di chiamare process: chi non la riassegna resta null.
			clamp, lerp  utilita'
			hzToKey, keyToHz  conversione Hz <-> numero di nota MIDI
			hzToBand, bandToHz  conversione Hz <-> indice (intero) di banda
			emit(f, a)   DEVE chiamarla una volta per ogni punto dello spettro
			             d'uscita, senza vincoli sul numero di chiamate (non piu'
			             un return: emit scrive in un pool di oggetti { f, a }
			             riusato fra i frame, invece di allocarne un array nuovo
			             a ogni frame - erano migliaia di oggetti/frame, una fonte
			             concreta di garbage collection sul worker). In
			             ricostruzione ogni punto emesso viene ributtato nella
			             banda piu' vicina: le ampiezze della stessa banda si
			             sommano, la frequenza della banda e' la media delle
			             frequenze pesata per l'ampiezza gia' accumulata.

	A differenza di custom-effect, process gira una volta per frame (non per
	campione), quindi non serve la factory: la destrutturazione si paga una volta
	per frame ed e' trascurabile.
*/

let customMerge = (function () {

	function log() {
		let pars = ['cust-merge'];
		for (let i = 0; i < arguments.length; i++)
			pars.push(arguments[i]);
		console.log(...pars);
	}

	// utilita' offerte agli scriptlet (oltre a mem). clamp..rnd sono copiate
	// identiche in custom-effect.js (il worklet non puo' fare importScripts):
	// se ne cambi una, cambia anche l'altra copia
	const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;
	const lerp = (a, b, t) => a + (b - a) * t;
	// conversione Hz <-> numero di nota MIDI (69 = A4 = 440 Hz), es. hzToKey(440) === 69
	const hzToKey = hz => 69 + 12 * Math.log2(hz / 440);
	const keyToHz = key => 440 * Math.pow(2, (key - 69) / 12);
	// conversione Hz <-> indice di banda: la banda i e' centrata su
	// i * sampleRate / fftSize, quindi si arrotonda al centro piu' vicino e si
	// limita a 0..fftSize/2, come calcolaIndiceEDifferenzaFaseDaFrequenza (common.js)
	const hzToBand = hz => Math.round(clamp(hz * cfg.fftSize / cfg.sampleRate, 0, cfg.fftSize / 2));
	const bandToHz = band => band * cfg.sampleRate / cfg.fftSize;
	// rnd(): Math.random(). rnd(x): pseudo-casuale in [0,1) funzione solo di x
	// (stesso x, stesso valore), anche per x vicini fra loro (1 e 1.001 danno
	// valori scorrelati): hash dei 64 bit del double con il finalizer di murmur3
	const rndF64 = new Float64Array(1);
	const rndU32 = new Uint32Array(rndF64.buffer);
	function rnd(x) {
		if (x === undefined)
			return Math.random();
		rndF64[0] = x;
		let h = rndU32[0] ^ Math.imul(rndU32[1] ^ 0x5bd1e995, 0x9e3779b1);
		h ^= h >>> 16;
		h = Math.imul(h, 0x85ebca6b);
		h ^= h >>> 13;
		h = Math.imul(h, 0xc2b2ae35);
		h ^= h >>> 16;
		return (h >>> 0) / 4294967296;
	}

	/*
		Inviluppo delle ampiezze di uno spettro { f, a } (sx o sy), campionato in
		chiave (MIDI) da calcolaProfiloChiave (contour-key.js), non per banda:
		resolution va da 0 (poche mosse ampie) a 1 (un punto per banda circa),
		ma i punti sono equispaziati in semitoni, non in Hz - vedi il commento in
		testa a contour-key.js. Ritorna non l'inviluppo in se', ma una funzione
		frequenza -> ampiezza che lo interroga interpolando fra i due punti-chiave
		piu' vicini a quella frequenza - utile per riprodurre "X * contour(Y)" e
		affini valutando il profilo di uno spettro alle frequenze dell'altro.
	*/
	// range di chiavi campionate: fisso per sampleRate, non dipende dal
	// contenuto dello spettro (altrimenti il grid dei punti "traballerebbe"
	// da un frame all'altro)
	let keyRangeSampleRate = -1, keyMinCache = 0, keyMaxCache = 0;
	function contour(spectrum, resolution) {
		if (cfg.sampleRate !== keyRangeSampleRate) {
			keyRangeSampleRate = cfg.sampleRate;
			keyMinCache = hzToKey(20);
			keyMaxCache = hzToKey(cfg.sampleRate / 2);
		}
		const { keyMin, keySpacing, amps } =
			calcolaProfiloChiave(spectrum, resolution, keyMinCache, keyMaxCache, hzToKey);
		const nPoints = amps.length;
		return f => {
			const idx = clamp((hzToKey(f > 0 ? f : 1e-6) - keyMin) / keySpacing, 0, nPoints - 1);
			const i0 = Math.floor(idx);
			const i1 = Math.min(i0 + 1, nPoints - 1);
			return lerp(amps[i0], amps[i1], idx - i0);
		};
	}

	// pool per i punti { f, a } emessi da process: riusato fra i frame invece di
	// allocare un array e altrettanti oggetti letterali ogni volta (erano
	// migliaia di oggetti/frame, garbage continuo sul worker). Cresce solo se
	// uno scriptlet emette piu' punti della capacita' attuale (raro: il caso
	// comune, una volta stabilizzata la dimensione, non alloca piu' nulla qui)
	let outPool = [];
	let outCount = 0;
	function emit(f, a) {
		if (outCount >= outPool.length)
			outPool.push({ f: 0, a: 0 });
		const p = outPool[outCount++];
		p.f = f;
		p.a = a;
	}

	// init puo' assegnare cfg.paramNames.pN per rinominare la label sotto al
	// cursore nella modale: p1..p8 restano invece i nomi delle variabili viste
	// da onChange/process, sempre e comunque (v. _resolveParamNames piu' sotto)
	const PARAM_KEYS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];

	// stato MIDI (v. MIDI.md sez. 6 e midi-model.js), visto dagli scriptlet come
	// variabile midi. Arriva dal main thread dentro custom-merge-params; finche'
	// non arriva e' lo stato vuoto qui sotto. events sono i messaggi arrivati
	// dall'onChange precedente: validi solo dentro onChange, svuotati subito dopo
	// (v. _consumeMidiEvents). Copia identica in custom-effect.js
	function _emptyMidi() {
		return {
			enabled: false,
			notes: new Uint8Array(128),
			cc: new Uint8Array(128),
			program: 0,
			pitchBend: 0,
			pressure: 0,
			activeCount: 0,
			lastNote: -1,
			events: []
		};
	}

	// gli eventi MIDI li vede un onChange solo: quello successivo (per il mix o
	// un cursore) non deve rivederli, e process non li deve ripetere a ogni frame
	function _consumeMidiEvents() {
		if (cfg.midi.events.length)
			cfg.midi.events = [];
	}

	function _defaultParamNames() {
		const o = {};
		for (let k of PARAM_KEYS)
			o[k] = k;
		return o;
	}

	const cfg = {
		global: {},
		t0: Date.now(),
		count: 0,
		t: 0,
		nbands: 0,
		sampleRate: 0,
		fftSize: 0,
		overlap: 0,
		mix: .5,
		merge: .5,
		p1: .5, p2: .5, p3: .5, p4: .5,
		p5: .5, p6: .5, p7: .5, p8: .5,
		paramNames: _defaultParamNames(),
		mousex: .5,
		mousey: .5,
		midi: _emptyMidi(),
		sx: [],
		sy: [],
		sm: [],
		contour,
		contourDisplay: { x: null, y: null, m: null },
		clamp,
		lerp,
		hzToKey,
		keyToHz,
		hzToBand,
		bandToHz,
		rnd,
		emit
	};
	const mem = {};

	let initFunction = null;
	let changeFunction = null;
	let procFunction = _defaultProc;
	let ready = false;			// true quando gli scriptlet utente sono compilati e collaudati

	// una riga di preambolo iniettata prima dello script utente (la destrutturazione)
	const PREAMBLE = 1;

	// accumulatori per la ricostruzione dello spettro (riusati ad ogni frame)
	let accF = null;
	let accA = null;
	// ultimo valore del mix, per far scattare onChange solo quando cambia
	let lastMix = NaN;

	// merge di default (nessuno scriptlet utente): semplice crossfade X/Y
	function _defaultProc(_, _mem) {
		const { sx, sy, mix, nbands, emit } = _;
		for (let i = 0; i < nbands; i++) {
			emit(sx[i].f, sx[i].a * (1 - mix));
			emit(sy[i].f, sy[i].a * mix);
		}
	}

	function init(_fftSize, _overlap, _sampleRate) {
		cfg.fftSize = _fftSize;
		cfg.overlap = _overlap;
		cfg.sampleRate = _sampleRate;
		cfg.nbands = _fftSize / 2;
		cfg.t0 = Date.now();

		// array di input riusati: un oggetto per banda, indice === banda
		cfg.sx = Array.from({ length: cfg.nbands }, () => ({ f: 0, a: 0 }));
		cfg.sy = Array.from({ length: cfg.nbands }, () => ({ f: 0, a: 0 }));
		cfg.sm = Array.from({ length: cfg.nbands }, () => ({ f: 0, a: 0 }));

		// +1 perche' calcolaIndiceEDifferenzaFaseDaFrequenza puo' arrivare a fftSize/2
		accF = new Float32Array(cfg.nbands + 1);
		accA = new Float32Array(cfg.nbands + 1);
	}

	function isReady() {
		return ready;
	}

	// { x, y, m }: le funzioni di contour (v. sopra) che l'ultimo process ha
	// assegnato per il display, o null per chi non le usa
	function getContourDisplay() {
		return cfg.contourDisplay;
	}

	/*
		Torna al merge di default: nessuno scriptlet utente in onda.
	*/
	function reset() {
		ready = false;
		initFunction = changeFunction = null;
		procFunction = _defaultProc;
		for (let k in mem)
			delete mem[k];
		lastMix = NaN;
		Object.assign(cfg.paramNames, _defaultParamNames());
	}

	/*
		Legge cfg.paramNames (scritto da init) e lo completa: ogni voce non
		toccata, o non stringa, resta al default pN. E' solo la label mostrata
		sotto al cursore nella modale - non tocca lo scope degli scriptlet, che
		vedono sempre e comunque p1..p8.
	*/
	function _resolveParamNames() {
		const names = {};
		for (let k of PARAM_KEYS) {
			const name = cfg.paramNames[k];
			names[k] = (typeof name == 'string' && name) ? name : k;
		}
		return names;
	}

	/*
		Compila e collauda i tre scriptlet. Non tocca il merge attivo finche' tutto
		non e' andato a buon fine, cosi' un errore non lascia mai il merge a meta'.
		Ritorna { ok: true } oppure { ok: false, script, line, column, message }.
	*/
	function setup(scripts) {
		scripts = scripts || {};
		const baseVars = Object.keys(cfg).join(', ');
		let stage = 'init';

		try {
			Object.assign(cfg.paramNames, _defaultParamNames());

			const initText = `let { ${baseVars} } = _;\n` + (scripts.init || '');
			const _init = new Function('_', 'mem', initText);

			// collaudo a freddo: una passata di ognuno prima di mandare in onda
			for (let k in mem)
				delete mem[k];

			stage = 'init';
			_init(cfg, mem);

			// init puo' aver rinominato le label di p1..p8 (cfg.paramNames): non
			// influenza lo scope, solo cosa torna a code-editor.js per i cursori
			const names = _resolveParamNames();

			stage = 'onChange';
			const changeText = `let { ${baseVars} } = _;\n` + (scripts.onChange || '');
			const _change = new Function('_', 'mem', changeText);

			stage = 'process';
			const procText = `let { ${baseVars} } = _;\n` + (scripts.process || '') + '\n';
			const _proc = new Function('_', 'mem', procText);

			stage = 'onChange';
			_change(cfg, mem);
			_consumeMidiEvents();

			stage = 'process';
			// collaudo: basta che giri senza eccezioni. Non emettere nulla e'
			// legittimo (es. un filtro che parte "chiuso" sul frame di prova), non
			// e' piu' un errore come col vecchio contratto a return - ma un vecchio
			// scriptlet non aggiornato (out.push + return, mai emit) compilerebbe
			// comunque pulito e finirebbe silenzioso senza che nessuno se ne accorga:
			// se il return e' un array non vuoto e nessuno ha chiamato emit, e'
			// quasi certamente proprio quel caso, e conviene segnalarlo
			outCount = 0;
			const legacyReturn = _proc(cfg, mem);
			if (outCount === 0 && Array.isArray(legacyReturn) && legacyReturn.length > 0)
				throw new Error('lo scriptlet process deve chiamare emit(f, a) per ogni punto invece di ritornare un array (vecchio contratto)');

			initFunction = _init;
			changeFunction = _change;
			procFunction = _proc;
			ready = true;
			// forza un onChange col primo frame vero, coi valori live dei parametri
			lastMix = NaN;
			return { ok: true, paramNames: names };
		}
		catch (e) {
			ready = false;
			return _errorResult(e, stage);
		}
	}

	/*
		Aggiorna p1..p8 (i cursori della modale) e rilancia subito onChange: sono
		un gesto dell'utente nell'editor, non un valore che passa da doIt ad ogni
		frame come merge. Non tocca il merge attivo se lo scriptlet non e' pronto:
		i valori restano comunque in cfg, pronti per il prossimo setup().
	*/
	function setParams(value) {
		Object.assign(cfg, value);
		if (!ready)
			return { ok: true };

		try {
			changeFunction(cfg, mem);
			_consumeMidiEvents();
			return { ok: true };
		}
		catch (e) {
			ready = false;
			return _errorResult(e, 'onChange');
		}
	}

	function doIt(frame1, frame2, outFrame, mousex, mousey, merge) {
		const nbands = cfg.nbands;
		const { sx, sy, sm } = cfg;

		// sm va letto PRIMA che il ciclo qui sotto (o quello di ricostruzione piu'
		// sotto) sovrascriva outFrame: e' ancora l'uscita compattata del merge
		// del frame precedente, nello stesso formato { f, a } di sx/sy
		for (let i = 0; i < nbands; i++) {
			sx[i].f = calcolaFrequenzaDaDifferenzaFase(i, faseAttesa[i] + frame1.phaseDeviation[i]);
			sy[i].f = calcolaFrequenzaDaDifferenzaFase(i, faseAttesa[i] + frame2.phaseDeviation[i]);
			sm[i].f = calcolaFrequenzaDaDifferenzaFase(i, faseAttesa[i] + outFrame.phaseDeviation[i]);
			sx[i].a = frame1.magnitudes[i];
			sy[i].a = frame2.magnitudes[i];
			sm[i].a = outFrame.magnitudes[i];
		}

		cfg.t = Date.now() - cfg.t0;
		cfg.count++;
		cfg.mousex = mousex;
		cfg.mousey = mousey;
		cfg.mix = cfg.merge = merge;

		// onChange scatta solo quando cambia il mix, non la posizione (p1..p8
		// arrivano invece via setParams, un gesto esplicito nella modale).
		// Se esplode, l'eccezione propaga: vocoder.js la cattura e fa reset().
		if (ready && merge !== lastMix) {
			lastMix = merge;
			changeFunction(cfg, mem);
			_consumeMidiEvents();
		}

		// di default null a ogni frame: chi non la riassegna in process non
		// mostra nessun contour, invece di lasciare appesa la funzione del frame
		// (o del preset) precedente
		cfg.contourDisplay.x = null;
		cfg.contourDisplay.y = null;
		cfg.contourDisplay.m = null;

		// finche' gli scriptlet utente non sono collaudati (o dopo un errore) si
		// usa il crossfade di default, non l'ultima procFunction rimasta appesa.
		// I punti emessi finiscono nel pool (v. emit()), non in un valore di
		// ritorno: si azzera il cursore prima e si legge il pool dopo
		outCount = 0;
		(ready ? procFunction : _defaultProc)(cfg, mem);

		outFrame.magnitudes.fill(0);
		outFrame.phaseDeviation.fill(0);
		accF.fill(0);
		accA.fill(0);

		for (let k = 0; k < outCount; k++) {
			const p = outPool[k];
			const a = p.a;
			if (!(a > 0))
				continue;
			const f = p.f;
			const [band] = calcolaIndiceEDifferenzaFaseDaFrequenza(f);
			accF[band] = (f * a + accF[band] * accA[band]) / (accA[band] + a);
			accA[band] += a;
		}

		for (let band = 0; band <= nbands; band++) {
			if (accA[band] <= 0)
				continue;
			const [, , phdev] = calcolaIndiceEDifferenzaFaseDaFrequenza(accF[band]);
			outFrame.magnitudes[band] = accA[band];
			outFrame.phaseDeviation[band] = phdev;
		}
	}

	/*
		Traduce un'eccezione nella forma { ok:false, script, line, column, message }
		che il code editor sa mostrare, riscalando la riga del preambolo iniettato.
	*/
	function _errorResult(e, script) {
		let line = 0;
		let column = 0;

		const m = /<anonymous>:(\d+):(\d+)/.exec(e.stack || '');
		if (m && m[1] - PREAMBLE > 0) {
			line = m[1] - PREAMBLE;
			column = m[2] - 0;
		}

		let message = `${e.name || 'Error'}: ${e.message}\n\nscriptlet: ${script}`;
		if (line)
			message += `\nline ${line}, column ${column}`;
		if (e.stack)
			message += `\n\n${e.stack}`;

		return { ok: false, script, line, column, message };
	}

	return {
		init, setup, doIt, setParams, reset, isReady, getContourDisplay
	}
})();
