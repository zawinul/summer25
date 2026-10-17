/*
	custom-effect.js - compilazione ed esecuzione degli scriptlet dell'audio effect
	dentro l'AudioWorklet.

	Fa per il worklet quello che custom-merge.js fa per il worker: gli script utente
	vengono compilati con new Function, senza sandbox. E' voluto.

	L'effetto riceve l'oscillatore mono (prima del pan) e restituisce la coppia
	stereo: il pan e' un parametro come p1..p8, non piu' qualcosa di gia' applicato
	a monte. L'effetto "neutro" (nessuno scriptlet in onda, v. _defaultProcessBlock) si
	limita infatti a fare il pan.

	I tre scriptlet vedono i parametri di cfg come variabili locali e l'oggetto mem
	come memoria persistente fra una chiamata e l'altra:

		init      una volta sola, quando gli script vengono applicati
		onChange  a ogni variazione dei parametri
		process   per ogni campione; ha in scope sample (il campione mono in
		          ingresso) e t (indice del campione), e DEVE assegnare due
		          numeri finiti a left e right (non un return: v. sotto)

	process non e' compilata come funzione a se': il testo dello scriptlet viene
	immerso in un ciclo per-blocco generato intorno, cosi' l'intero render quantum
	(tipicamente 128 campioni) resta un'unica funzione compilata da new Function,
	che il worklet chiama una volta sola per blocco (v. setup()). E' il motivo per
	cui process assegna left/right invece di fare return: un return dentro lo
	scriptlet, immerso nel ciclo, uscirebbe dall'intero blocco invece che dalla
	singola iterazione. I parametri vengono comunque destrutturati una volta sola
	nella chiusura della factory, non ad ogni campione. La factory viene rieseguita
	a ogni onChange e a ogni aggiornamento di motion (setMotion), cosi' process
	vede sempre cx/cy freschi.

	Posizione sul pad, tutti 0..1:
		ux, uy   dove punta l'utente (targetx/targety nel worker). Cambiano -> onChange
		cx, cy   posizione corrente col motion applicato (posx/posy). NON fanno onChange

	wleft, wright   pesi equal-power del pan (cos/sin di pan*pi/2), ricalcolati
	                da _updatePanWeights() ogni volta che pan cambia via setParams

	midi   stato MIDI (note, cc, pitchBend, ...), v. _emptyMidi. Una sua variazione
	       arriva con custom-effect-params, quindi rilancia onChange
*/

// utilita' offerte agli scriptlet (oltre a mem): copia identica di quelle di
// custom-merge.js (il worklet non puo' fare importScripts), cosi' i due tipi di
// scriptlet hanno in mano gli stessi strumenti. Se ne cambi una, cambia
// anche l'altra copia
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
// valori scorrelati): hash dei 64 bit del double con il finalizer di murmur3.
// Non alloca nulla, si puo' chiamare per campione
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

// init puo' assegnare cfg.paramNames.pN per rinominare la label sotto al
// cursore nella modale: p1..p8 restano invece i nomi delle variabili viste
// da onChange/process, sempre e comunque (v. _resolveParamNames piu' sotto)
const PARAM_KEYS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];

// stato MIDI (v. MIDI.md sez. 6 e midi-model.js), visto dagli scriptlet come
// variabile midi. Arriva dal main thread dentro custom-effect-params; finche'
// non arriva (MIDI spento, ?nomidi, useMidi dell'effetto non spuntato) e' lo
// stato vuoto qui sotto. events sono i messaggi arrivati dall'onChange
// precedente: validi solo dentro onChange, svuotati subito dopo (v.
// _consumeMidiEvents). Copia identica in custom-merge.js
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

function _defaultParamNames() {
	const o = {};
	for (let k of PARAM_KEYS)
		o[k] = k;
	return o;
}

const cfg = {
	sampleRate: 0,
	fftSize: 0,
	nbands: 0,
	pan: .5,
	wleft: 0, wright: 0,
	p1: .5, p2: .5, p3: .5, p4: .5,
	p5: .5, p6: .5, p7: .5, p8: .5,
	paramNames: _defaultParamNames(),
	ux: .5, uy: .5,
	cx: .5, cy: .5,
	midi: _emptyMidi(),
	clamp, lerp,
	hzToKey, keyToHz,
	hzToBand, bandToHz,
	rnd
};
const mem = {};

// wleft/wright sono i pesi equal-power del pan (derivati, non impostabili
// da fuori): tenuti in cfg cosi' gli scriptlet li vedono come p1..p8, senza
// dover ricalcolare cos/sin ad ogni campione
function _updatePanWeights() {
	cfg.wleft = Math.cos(cfg.pan * .5 * Math.PI);
	cfg.wright = Math.sin(cfg.pan * .5 * Math.PI);
}
_updatePanWeights();

let changeFunction = null;
let processFactory = null;
let processFunction = null;
let ready = false;

// righe di preambolo iniettate prima dello script utente: servono a rimappare i
// numeri di riga degli errori su quelli che l'utente vede nell'editor
const INIT_PREAMBLE = 1;
const PROCESS_PREAMBLE = 4;

function init(sampleRate, fftSize) {
	cfg.sampleRate = sampleRate;
	cfg.fftSize = fftSize;
	cfg.nbands = fftSize / 2;
}

function isReady() {
	return ready;
}

function reset() {
	ready = false;
	changeFunction = processFactory = processFunction = null;
	for (let k in mem)
		delete mem[k];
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

// effetto neutro: nessuno scriptlet utente in onda, si limita a fare il pan
// dell'ingresso mono (equal-power, coerente col vecchio pan applicato a monte).
// Blocco intero in un colpo solo, come processBlock, cosi' il worklet non deve
// distinguere i due casi a monte
function _defaultProcessBlock(input, outL, outR) {
	for (let i = 0, len = input.length; i < len; i++) {
		outL[i] = input[i] * cfg.wleft;
		outR[i] = input[i] * cfg.wright;
	}
}

/*
	Compila e collauda i tre scriptlet. Non tocca l'effetto attivo finche' tutto
	non e' andato a buon fine, cosi' un errore non lascia mai l'audio a meta'.
	Ritorna { ok: true } oppure { ok: false, message, script, line, column }.
*/
function setup(scripts) {
	scripts = scripts || {};
	const baseVars = Object.keys(cfg).join(', ');
	let stage = 'init';

	try {
		Object.assign(cfg.paramNames, _defaultParamNames());

		const initText = `let { ${baseVars} } = _;\n` + (scripts.init || '');
		const _initFunction = new Function('_', 'mem', initText);

		// collaudo a freddo: una passata di ognuno prima di mandare in onda
		for (let k in mem)
			delete mem[k];

		stage = 'init';
		_initFunction(cfg, mem);

		// init puo' aver rinominato le label di p1..p8 (cfg.paramNames): non
		// influenza lo scope, solo cosa torna a code-editor.js per i cursori
		const names = _resolveParamNames();

		stage = 'onChange';
		const changeText = `let { ${baseVars} } = _;\n` + (scripts.onChange || '');
		const _changeFunction = new Function('_', 'mem', changeText);

		stage = 'process';
		// il ciclo per-campione e' generato intorno allo scriptlet e compilato
		// insieme (v. commento in testa al file): un return dentro lo scriptlet
		// uscirebbe dall'intero blocco, quindi il contratto e' assegnare
		// left/right invece di ritornarli
		const processText = `let { ${baseVars} } = _;\n`
			+ 'return function (input, outL, outR, t0) {\n'
			+ '\tfor (let i = 0, len = input.length; i < len; i++) {\n'
			+ '\t\tlet sample = input[i], t = t0 + i, left, right;\n'
			+ (scripts.process || '') + '\n'
			+ '\t\toutL[i] = left; outR[i] = right;\n'
			+ '\t}\n'
			+ '};';
		const _processFactory = new Function('_', 'mem', processText);

		stage = 'onChange';
		_changeFunction(cfg, mem);
		_consumeMidiEvents();

		stage = 'process';
		const _processFunction = _processFactory(cfg, mem);
		// collaudo su un blocco di un solo campione: l'output e' avvelenato con
		// NaN prima della chiamata, cosi' uno scriptlet che esce presto (es. un
		// return residuo del vecchio contratto, che qui uscirebbe dall'intero
		// blocco invece che dalla singola iterazione, lasciando left/right mai
		// assegnati) viene rilevato invece di leggere lo zero di un array appena
		// allocato
		const probeOutL = new Float32Array(1).fill(NaN);
		const probeOutR = new Float32Array(1).fill(NaN);
		_processFunction(new Float32Array(1), probeOutL, probeOutR, 0);
		if (!isFinite(probeOutL[0]) || !isFinite(probeOutR[0]))
			throw new Error('lo scriptlet process deve assegnare due numeri finiti a left e right');

		changeFunction = _changeFunction;
		processFactory = _processFactory;
		processFunction = _processFunction;
		ready = true;
		return { ok: true, paramNames: names };
	}
	catch (e) {
		ready = false;
		return errorResult(e, stage);
	}
}

/*
	Aggiorna i parametri e rilancia onChange, che rigenera la chiusura di process.
*/
// gli eventi MIDI li vede un onChange solo: quello successivo (magari per un
// cursore mosso) non deve rivederli, e process non li deve ripetere a ogni campione
function _consumeMidiEvents() {
	if (cfg.midi.events.length)
		cfg.midi.events = [];
}

function setParams(value) {
	Object.assign(cfg, value);
	_updatePanWeights();
	if (!ready)
		return { ok: true };

	try {
		changeFunction(cfg, mem);
		_consumeMidiEvents();
		processFunction = processFactory(cfg, mem);
		return { ok: true };
	}
	catch (e) {
		ready = false;
		return errorResult(e, 'onChange');
	}
}

/*
	Aggiorna la sola posizione col motion (cx, cy) e rigenera la chiusura di
	process, senza rilanciare onChange: e' l'uscita continua del motion, non un
	gesto dell'utente.
*/
function setMotion(value) {
	Object.assign(cfg, value);
	if (!ready)
		return { ok: true };

	try {
		processFunction = processFactory(cfg, mem);
		return { ok: true };
	}
	catch (e) {
		ready = false;
		return errorResult(e, 'process');
	}
}

// input/outL/outR sono i Float32Array del render quantum, t0 e' il conteggio
// campioni all'inizio del blocco. Un solo attraversamento del confine
// worklet -> custom-effect per blocco, invece che uno per campione
function processBlock(input, outL, outR, t0) {
	if (ready)
		processFunction(input, outL, outR, t0);
	else
		_defaultProcessBlock(input, outL, outR);
}

function errorResult(e, script) {
	const preamble = script == 'process' ? PROCESS_PREAMBLE : INIT_PREAMBLE;
	let line = 0;
	let column = 0;

	// gli errori a runtime portano la posizione dentro il testo compilato:
	// va scalata del preambolo per tornare alle righe dell'editor
	const m = /<anonymous>:(\d+):(\d+)/.exec(e.stack || '');
	if (m && m[1] - preamble > 0) {
		line = m[1] - preamble;
		column = m[2] - 0;
	}

	let message = `${e.name || 'Error'}: ${e.message}\n\nscriptlet: ${script}`;
	if (line)
		message += `\nline ${line}, column ${column}`;
	if (e.stack)
		message += `\n\n${e.stack}`;

	return { ok: false, script, line, column, message };
}

export const customEffect = {
	init,
	setup,
	setParams,
	setMotion,
	processBlock,
	isReady,
	reset
};
