//"use strict";
//
// param-store — Fase 1+2 di param-architecture-plan.md. Fase 1: uno
// specchio additivo, indipendente dal DOM, dei valori dei controlli [par].
// Fase 2: updateMotionParams/updateEffectsParams/onMergeMixChange/
// restoreDataV2/saveBytes (model.js, pad-model.js) ora leggono/scrivono da
// qui invece che da $parval/DOM — $par/$parval restano solo per il wiring
// verso i controlli stessi.
//
// [par] -> store gira in fase di *capture* (non la solita bubble di
// jQuery): alcuni consumatori (updateEffectsParams) sono anche loro
// handler diretti dello stesso evento 'input'/'change' sullo stesso
// controllo, e leggono paramStore.get(...) durante quell'handler. Con un
// listener a bubble lo store si aggiornerebbe *dopo* quei consumer (fase
// target prima, bubble poi) e leggerebbero il valore vecchio di un passo.
// Un listener nativo in capture su document gira prima della fase target,
// quindi prima di qualunque handler sull'elemento stesso.

paramStore = (function () {

	function log() {
		let pars = ['param-store'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	let values = {};
	let subscribers = [];

	function get(name) {
		return values[name];
	}

	function getAll() {
		return Object.assign({}, values);
	}

	function set(name, value, meta) {
		values[name] = value;
		meta = meta || {};
		for (let fn of subscribers)
			fn(name, value, meta);
	}

	function subscribe(fn) {
		subscribers.push(fn);
	}

	// store -> [par]: ignora i cambi che vengono già dal controllo stesso
	// (source 'ui'), altrimenti il round-trip si richiuderebbe in loop.
	function mirrorToDom(name, value, meta) {
		if (meta.source === 'ui')
			return;
		let ctrl = $par(name);
		if (ctrl.length === 0)
			return;
		ctrl.val(value).trigger('input').trigger('change');
	}

	function initFromDom() {
		$('[par]').each(function () {
			let name = $(this).attr('par');
			values[name] = $parval(name);
		});
		log(`inizializzato con ${Object.keys(values).length} parametri`);
	}

	// [par] -> store: un solo listener nativo per tutti i controlli,
	// presenti o aggiunti dopo (modali di custom-merge/custom-effect a parte,
	// vedi la sezione "Cosa NON è coperto" del piano). Capture, non bubble:
	// vedi il commento in testa al file.
	function onDomEvent(evt) {
		let el = evt.target.closest && evt.target.closest('[par]');
		if (!el)
			return;
		let name = el.getAttribute('par');
		set(name, $parval(name), { source: 'ui' });
	}

	function wireDom() {
		document.addEventListener('input', onDomEvent, true);
		document.addEventListener('change', onDomEvent, true);
		subscribe(mirrorToDom);
	}

	initFromDom();
	wireDom();

	return { get, set, subscribe, getAll };

})();
