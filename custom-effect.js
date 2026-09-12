/*
	custom-effect.js - compilazione ed esecuzione degli scriptlet dell'audio effect
	dentro l'AudioWorklet.

	Fa per il worklet quello che custom-merge.js fa per il worker: gli script utente
	vengono compilati con new Function, senza sandbox. E' voluto.

	L'effetto riceve l'oscillatore mono (prima del pan) e restituisce la coppia
	stereo: il pan e' un parametro come p1..p8, non piu' qualcosa di gia' applicato
	a monte. L'effetto "neutro" (nessuno scriptlet in onda, v. _defaultProcess) si
	limita infatti a fare il pan.

	I tre scriptlet vedono i parametri di cfg come variabili locali e l'oggetto mem
	come memoria persistente fra una chiamata e l'altra:

		init      una volta sola, quando gli script vengono applicati
		onChange  a ogni variazione dei parametri
		process   per ogni campione; ha in scope sample (il campione mono in
		          ingresso) e t (indice del campione), e DEVE ritornare [left, right]

	process non e' compilata direttamente ma prodotta da una factory: i parametri
	vengono destrutturati una volta sola nella chiusura, cosi' il ciclo per campione
	non paga la destrutturazione. La factory viene rieseguita a ogni onChange e a
	ogni aggiornamento di motion (setMotion), cosi' process vede sempre cx/cy freschi.

	Posizione sul pad, tutti 0..1:
		ux, uy   dove punta l'utente (targetx/targety nel worker). Cambiano -> onChange
		cx, cy   posizione corrente col motion applicato (posx/posy). NON fanno onChange

	wleft, wright   pesi equal-power del pan (cos/sin di pan*pi/2), ricalcolati
	                da _updatePanWeights() ogni volta che pan cambia via setParams
*/

// utilita' offerte agli scriptlet: conversione Hz <-> numero di nota MIDI
// (69 = A4 = 440 Hz), es. hzToKey(440) === 69
const hzToKey = hz => 69 + 12 * Math.log2(hz / 440);
const keyToHz = key => 440 * Math.pow(2, (key - 69) / 12);

// init puo' assegnare cfg.paramNames.pN per rinominare la label sotto al
// cursore nella modale: p1..p8 restano invece i nomi delle variabili viste
// da onChange/process, sempre e comunque (v. _resolveParamNames piu' sotto)
const PARAM_KEYS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];

function _defaultParamNames() {
	const o = {};
	for (let k of PARAM_KEYS)
		o[k] = k;
	return o;
}

const cfg = {
	sampleRate: 0,
	pan: .5,
	wleft: 0, wright: 0,
	p1: .5, p2: .5, p3: .5, p4: .5,
	p5: .5, p6: .5, p7: .5, p8: .5,
	paramNames: _defaultParamNames(),
	ux: .5, uy: .5,
	cx: .5, cy: .5,
	hzToKey, keyToHz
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
const PROCESS_PREAMBLE = 2;

function init(sampleRate) {
	cfg.sampleRate = sampleRate;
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
// dell'ingresso mono (equal-power, coerente col vecchio pan applicato a monte)
function _defaultProcess(sample) {
	return [sample * cfg.wleft, sample * cfg.wright];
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
		const processText = `let { ${baseVars} } = _;\n`
			+ 'return function (sample, t) {\n'
			+ (scripts.process || '') + '\n};';
		const _processFactory = new Function('_', 'mem', processText);

		stage = 'onChange';
		_changeFunction(cfg, mem);

		stage = 'process';
		const _processFunction = _processFactory(cfg, mem);
		const probe = _processFunction(0, 0);
		if (!Array.isArray(probe) || probe.length < 2 || !isFinite(probe[0]) || !isFinite(probe[1]))
			throw new Error('lo scriptlet process deve ritornare [left, right] con due numeri');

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
function setParams(value) {
	Object.assign(cfg, value);
	_updatePanWeights();
	if (!ready)
		return { ok: true };

	try {
		changeFunction(cfg, mem);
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

function process(sample, t) {
	return ready ? processFunction(sample, t) : _defaultProcess(sample);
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
	process,
	isReady,
	reset
};
