/*
	custom-effect.js - compilazione ed esecuzione degli scriptlet dell'audio effect
	dentro l'AudioWorklet.

	Fa per il worklet quello che custom-merge.js fa per il worker: gli script utente
	vengono compilati con new Function, senza sandbox. E' voluto.

	I tre scriptlet vedono i parametri di cfg come variabili locali e l'oggetto mem
	come memoria persistente fra una chiamata e l'altra:

		init      una volta sola, quando gli script vengono applicati
		onChange  a ogni variazione dei parametri
		process   per ogni campione; ha in scope left, right, t (indice del campione)
		          e DEVE ritornare [left, right]

	process non e' compilata direttamente ma prodotta da una factory: i parametri
	vengono destrutturati una volta sola nella chiusura, cosi' il ciclo per campione
	non paga la destrutturazione. La factory viene rieseguita a ogni onChange e a
	ogni aggiornamento di motion (setMotion), cosi' process vede sempre cx/cy freschi.

	Posizione sul pad, tutti 0..1:
		ux, uy   dove punta l'utente (targetx/targety nel worker). Cambiano -> onChange
		cx, cy   posizione corrente col motion applicato (posx/posy). NON fanno onChange
*/

// utilita' offerte agli scriptlet: conversione Hz <-> numero di nota MIDI
// (69 = A4 = 440 Hz), es. hzToKey(440) === 69
const hzToKey = hz => 69 + 12 * Math.log2(hz / 440);
const keyToHz = key => 440 * Math.pow(2, (key - 69) / 12);

const cfg = {
	sampleRate: 0,
	pan: .5,
	p1: .5, p2: .5, p3: .5, p4: .5,
	p5: .5, p6: .5, p7: .5, p8: .5,
	ux: .5, uy: .5,
	cx: .5, cy: .5,
	hzToKey, keyToHz
};
const mem = {};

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
}

/*
	Compila e collauda i tre scriptlet. Non tocca l'effetto attivo finche' tutto
	non e' andato a buon fine, cosi' un errore non lascia mai l'audio a meta'.
	Ritorna { ok: true } oppure { ok: false, message, script, line, column }.
*/
function setup(scripts) {
	scripts = scripts || {};
	const vars = Object.keys(cfg).join(', ');
	let stage = 'init';

	try {
		const initText = `let { ${vars} } = _;\n` + (scripts.init || '');
		const _initFunction = new Function('_', 'mem', initText);

		stage = 'onChange';
		const changeText = `let { ${vars} } = _;\n` + (scripts.onChange || '');
		const _changeFunction = new Function('_', 'mem', changeText);

		stage = 'process';
		const processText = `let { ${vars} } = _;\n`
			+ 'return function (left, right, t) {\n'
			+ (scripts.process || '') + '\n};';
		const _processFactory = new Function('_', 'mem', processText);

		// collaudo a freddo: una passata di ognuno prima di mandare in onda
		for (let k in mem)
			delete mem[k];

		stage = 'init';
		_initFunction(cfg, mem);

		stage = 'onChange';
		_changeFunction(cfg, mem);

		stage = 'process';
		const _processFunction = _processFactory(cfg, mem);
		const probe = _processFunction(0, 0, 0);
		if (!Array.isArray(probe) || probe.length < 2 || !isFinite(probe[0]) || !isFinite(probe[1]))
			throw new Error('lo scriptlet process deve ritornare [left, right] con due numeri');

		changeFunction = _changeFunction;
		processFactory = _processFactory;
		processFunction = _processFunction;
		ready = true;
		return { ok: true };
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

function process(left, right, t) {
	return processFunction(left, right, t);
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
