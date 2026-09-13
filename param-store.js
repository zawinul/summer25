//"use strict";
//
// param-store — Fase 1 di param-architecture-plan.md: uno specchio
// additivo, indipendente dal DOM, dei valori dei controlli [par]. Non
// sostituisce $par/$parval né i fan-out esistenti (updateMotionParams,
// updateEffectsParams, restoreDataV2/saveBytes, ...): niente di quel
// codice cambia. Aggiunge solo un punto unico da cui leggere/scrivere i
// parametri per nome (MIDI, cross-app, debug), sincronizzato nei due sensi
// con i controlli [par] tramite eventi input/change.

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

	// [par] -> store: un solo handler delegato per tutti i controlli,
	// presenti o aggiunti dopo (modali di custom-merge/custom-effect a parte,
	// vedi la sezione "Cosa NON è coperto" del piano).
	function wireDom() {
		$(document).on('input change', '[par]', function () {
			let name = $(this).attr('par');
			set(name, $parval(name), { source: 'ui' });
		});
		subscribe(mirrorToDom);
	}

	initFromDom();
	wireDom();

	return { get, set, subscribe, getAll };

})();
