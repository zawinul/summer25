/*
	custom-effect-edit.js - collega il code editor generico all'audio effect custom.

	E' il solo file che sa entrambe le cose: come si apre codeEditor e come si parla
	al worklet. Inietta nell'editor i preset, l'help, gli 8 parametri utente
	(p1..p8, cursori nella modale) e le azioni try / commit / revert / save / save as;
	codeEditor resta agnostico.

	Catena: il worklet compila gli scriptlet in custom-effect.js e risponde con
	l'esito, che l'editor mostra nel suo pannello output.

	Il <select id="effect-preset"> nel pannello principale ("Audio process"),
	stesso pattern del <select id="merge-mode"> di custom-merge-edit.js: libreria
	(data/presets/effect-presets.yaml) + preset utente, applicati subito alla selezione, senza
	Try/OK - v. _fillModeSelect / _onModeSelect piu' sotto.
*/

let customEffectEdit = (function () {

	const LIBRARY_URL = 'data/presets/effect-presets.yaml?a=' + Date.now();			// preset proposti, sola lettura
	const HELP_URL = 'data/help/custom-effect-help.html?a=' + Date.now();	// help on line, letto via fetch
	const STORE_KEY = 'summer25-custom-effects';		// libreria dell'utente, localStorage
	const CURRENT_KEY = 'summer25-custom-effect';		// ultimo script in lavorazione
	const REPLY_TIMEOUT = 3000;

	// p1..p8 esposti al paramStore come 'effect.p1'..'effect.p8', stesso
	// schema di custom-merge-edit.js - vedi i commenti li' per il perche'.
	const PARAM_STORE_PREFIX = 'effect.';
	const PARAM_STORE_SOURCE = 'custom-effect';
	const NEUTRAL_PRESET_NAME = 'bypass';	// preset di libreria neutro: solo pan, nessun effetto di p1..p8

	// gli 8 parametri utente dell'effetto: indipendenti dai cursori del pannello
	// combine, vivono nella modale e vengono salvati con l'effetto
	const PARAM_NAMES = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
	const PARAM_DEFAULT = 0.5;
	const PARAM_SPEC = PARAM_NAMES.map(name => ({
		name,
		label: name,
		min: 0,
		max: 1,
		step: 0.01,
		default: PARAM_DEFAULT,
		ticks: [0, 0.25, 0.5, 0.75, 1]
	}));

	// documento di partenza quando non c'e' ancora nulla in localStorage
	const EMPTY = {
		name: '',
		description: '',
		kind: 'user',
		scripts: {
			init: '',
			onChange: '',
			process: 'left = sample * wleft;\nright = sample * wright;'
		},
		params: {},
		paramNames: {},
		useMidi: false
	};

	// checkbox "MIDI" nell'header dell'editor: gli script leggono la variabile
	// midi, quindi finche' l'effetto e' in onda il modulo MIDI deve aprire la
	// porta (in modo auto) e mandargli lo stato - v. midi-model.js setNeed
	const EDITOR_FLAGS = [{ name: 'useMidi', label: 'MIDI', title: 'the scripts read the midi variable (MIDI state is sent only when checked)' }];

	let pending = {};									// id richiesta -> resolve
	let nextId = 1;
	let runningScripts = null;							// scriptlet confermati in onda (null = effetto di default)
	let runningParams = _defaultParams();				// valori dei cursori confermati in onda
	let runningUseMidi = false;							// useMidi degli scriptlet confermati in onda
	let midiParamsPending = false;						// p1..p8 mossi dal MIDI, in attesa di flushMidi
	let effectParams = _defaultParams();					// valori correnti mandati al worklet
	let lastUx = null;									// ultime ux/uy spinte al worklet
	let lastUy = null;
	let modeSelectPresets = { library: [], user: [] };	// libreria dei preset per il <select> "Effect"

	function _defaultParams() {
		const o = {};
		for (let n of PARAM_NAMES)
			o[n] = PARAM_DEFAULT;
		return o;
	}

	// prende i valori numerici validi da p, gli altri restano al default
	function _mergeParams(p) {
		const o = _defaultParams();
		if (p) {
			for (let n of PARAM_NAMES) {
				const v = Number(p[n]);
				if (isFinite(v))
					o[n] = Math.min(1, Math.max(0, v));
			}
		}
		return o;
	}

	function log() {
		let pars = ['fx-edit'];
		for (let i = 0; i < arguments.length; i++) {
			pars.push(arguments[i]);
		}
		console.log(...pars);
	}

	async function init() {
		$('.do-custom-effect-edit').on('click', open);
		// il solo controllo dell'app che gli scriptlet vedono e' il pan: gli 8
		// parametri utente vivono nella modale di edit
		$par('pan').on('input change', sendParams);
		effectParams = _mergeParams(_loadCurrent().params);
		$par('effect-preset').on('change', _onModeSelect);
		modeSelectPresets = await _loadModeSelectPresets();
		_fillModeSelect();
		paramStore.subscribe(_onParamStoreChange);
		_publishParams();
	}

	// mette l'effetto custom sempre in onda: riprende l'ultimo preset scelto
	// se ce n'era gia' uno, altrimenti il preset di libreria neutro (solo pan,
	// come il comportamento di default a scriptlet spento - v. custom-effect.js
	// _defaultProcessBlock) - cosi' "niente scelto" e "neutro" coincidono anche
	// nella UI. Va chiamata dopo che il worklet esiste (model.initAudio()).
	async function applyDefault() {
		const doc = _loadCurrent();
		const toApply = doc.name ? doc : (_findModePreset(NEUTRAL_PRESET_NAME) || doc);
		const res = await _applyModePreset(toApply);
		if (res.ok && toApply.name) {
			$par('effect-preset').val(toApply.name);
			paramStore.set('effect-preset', toApply.name, { source: 'ui' });
		}
		else if (!res.ok)
			log('effetto di default non applicato', res.message);
	}

	function open() {
		const doc = _loadCurrent();
		effectParams = _mergeParams(doc.params);
		return openEditor({
			title: 'Custom audio effect',
			activeScript: 'process',
			document: doc,
			params: PARAM_SPEC,
			flags: EDITOR_FLAGS,
			presets: {
				library: _libraryPresets,
				user: _userPresets
			},
			headerExtra: view.buildTransportMirror,
			help: _loadHelp,
			actions: {
				try: _doTry,
				commit: _doCommit,
				revert: _doRevert,
				paramChange: _doParamChange,
				save: _doSave,
				saveAs: _doSaveAs,
				close: _doClose
			}
		});
	}

	// --------------------------------------------------- dialogo col worklet

	/*
		Il worklet risponde con custom-effect-result (esito di una compilazione) o
		custom-effect-error (esplosione a runtime, quando l'audio gira gia'):
		main.js instrada qui i due messaggi.
	*/
	function onWorkletMessage(d) {
		if (d.type == 'custom-effect-result') {
			const resolve = pending[d.id];
			delete pending[d.id];
			if (resolve)
				resolve(d);
			return;
		}

		if (d.type == 'custom-effect-error') {
			log('errore a runtime nell\'effetto custom, torno all\'effetto di default', d.message);
			runningScripts = null;
			runningUseMidi = false;
			midiModel.setNeed('effect', false);
			if (codeEditor.isOpen())
				codeEditor.showError(d, 'Effect');
		}
	}

	function _apply(scripts) {
		if (!vocoderOscillatorNode)
			return Promise.resolve({ ok: false, message: 'audio non ancora avviato: premi play e riprova' });

		// i parametri prima degli script: onChange, che gira dentro il setup,
		// deve gia' vedere i valori veri dei cursori e la posizione corrente
		sendParams();
		vocoderOscillatorNode.port.postMessage({
			type: 'custom-effect-motion',
			value: { cx: _num(oscOutStatus.posx), cy: _num(oscOutStatus.posy) }
		});

		return new Promise(resolve => {
			const id = nextId++;
			pending[id] = resolve;
			vocoderOscillatorNode.port.postMessage({ type: 'custom-effect', id, scripts });
			setTimeout(() => {
				if (!pending[id])
					return;
				delete pending[id];
				resolve({ ok: false, message: 'nessuna risposta dal worklet' });
			}, REPLY_TIMEOUT);
		});
	}

	// chiamata a ogni movimento dei controlli che gli scriptlet possono leggere:
	// il pan dell'app, gli 8 parametri utente (effectParams) e la posizione
	// utente ux/uy (targetx/targety). Tutto questo fa girare onChange nel worklet.
	// Niente argomenti: e' anche un handler jQuery (v. init)
	function sendParams() {
		_postParams(null);
	}

	// midi: lo stato di midi-model.js, o null se non e' cambiato. Viaggia nello
	// stesso messaggio dei parametri: un CC mappato su effect.pN fa girare
	// onChange una volta sola, non una per il parametro e una per lo stato
	function _postParams(midi) {
		if (!vocoderOscillatorNode)
			return;
		const value = Object.assign(
			{ pan: $parval('pan'), ux: $parval('targetx'), uy: $parval('targety') },
			effectParams
		);
		if (midi)
			value.midi = midi;
		vocoderOscillatorNode.port.postMessage({ type: 'custom-effect-params', value });
	}

	// chiamata dal coalescing di midi-model.js: manda lo stato MIDI (se c'e') e i
	// p1..p8 mossi dal MIDI nel frattempo (se ce ne sono)
	function flushMidi(midi) {
		if (!midi && !midiParamsPending)
			return;
		midiParamsPending = false;
		_postParams(midi);
	}

	// l'effetto in onda e' cambiato: il modulo MIDI apre o rilascia la porta
	function _setRunningUseMidi(value) {
		runningUseMidi = !!value;
		midiModel.setNeed('effect', runningUseMidi);
	}

	// avviso (non errore) se gli script nominano midi ma la checkbox e' spenta:
	// lo stato non arriverebbe. Non si ricava useMidi dal testo: un commento
	// che nomina "midi" aprirebbe la porta (MIDI.md sez. 7.1)
	function _midiWarning(doc) {
		const s = doc.scripts || {};
		if (doc.useMidi || !/\bmidi\b/.test([s.init, s.onChange, s.process].join('\n')))
			return undefined;
		return 'the scripts use midi but MIDI is unchecked: they will see an empty MIDI state';
	}

	// rispecchia effectParams su 'effect.p1'..'effect.p8' nel paramStore, con
	// source PARAM_STORE_SOURCE: _onParamStoreChange lo riconosce e non
	// richiama setParam, altrimenti sarebbe un giro chiuso su se stesso.
	function _publishParams() {
		for (let n of PARAM_NAMES)
			paramStore.set(PARAM_STORE_PREFIX + n, effectParams[n], { source: PARAM_STORE_SOURCE });
	}

	// p1..p8 mossi da fuori (console, MIDI, cross-app) via
	// paramStore.set('effect.pN', v): stesso effetto di un gesto nella modale -
	// aggiorna il valore live e lo manda subito al worklet.
	function setParam(name, value, fromMidi) {
		if (PARAM_NAMES.indexOf(name) < 0)
			return;
		value = Math.min(1, Math.max(0, Number(value)));
		if (!isFinite(value))
			return;
		effectParams = Object.assign({}, effectParams, { [name]: value });
		// dal MIDI l'invio aspetta il coalescing di midi-model.js (v. flushMidi)
		if (fromMidi) {
			midiParamsPending = true;
			midiModel.requestFlush();
		}
		else
			sendParams();
		paramStore.set(PARAM_STORE_PREFIX + name, value, { source: PARAM_STORE_SOURCE });
	}

	function _onParamStoreChange(name, value, meta) {
		if (meta.source === PARAM_STORE_SOURCE)
			return;
		if (!name.startsWith(PARAM_STORE_PREFIX))
			return;
		setParam(name.slice(PARAM_STORE_PREFIX.length), value, meta.source === 'midi');
	}

	// chiamata a ogni frame dal loop del worker (main.js). Spinge verso il worklet
	// la posizione: ux/uy (dove punta l'utente) dentro custom-effect-params quando
	// cambiano -> fanno girare onChange; cx/cy (posizione col motion) sul canale
	// custom-effect-motion -> non lo fanno. Silenziosa se non c'e' un effetto.
	function sendMotion(outStatus) {
		if (!vocoderOscillatorNode || !runningScripts)
			return;

		const ux = $parval('targetx');
		const uy = $parval('targety');
		if (ux !== lastUx || uy !== lastUy) {
			lastUx = ux;
			lastUy = uy;
			sendParams();
		}

		vocoderOscillatorNode.port.postMessage({
			type: 'custom-effect-motion',
			value: { cx: _num(outStatus.posx), cy: _num(outStatus.posy) }
		});
	}

	function _num(v) {
		v = Number(v);
		return isFinite(v) ? v : 0;
	}

	// un cursore mosso nella modale: aggiorna i valori vivi e li manda al worklet
	function _doParamChange(doc) {
		effectParams = _mergeParams(doc.params);
		sendParams();
		_publishParams();
	}

	// ------------------------------------------------- azioni dell'editor

	function _cloneScripts(s) {
		s = s || {};
		return { init: s.init || '', onChange: s.onChange || '', process: s.process || '' };
	}

	// Try: manda in onda gli scriptlet "in prova". Non tocca runningScripts: la
	// prova diventa definitiva solo con _doCommit (OK dell'editor).
	async function _doTry(doc) {
		effectParams = _mergeParams(doc.params);
		_publishParams();
		const res = await _apply(doc.scripts);
		if (res.ok) {
			// init puo' aver rinominato p1..p8: si ricorda il nome risolto insieme
			// al resto del documento, cosi' riapre gia' con le label giuste
			doc.paramNames = res.paramNames || doc.paramNames;
			_saveCurrent(doc);
			// la prova e' in onda: se legge midi, lo stato deve arrivarle gia' ora
			midiModel.setNeed('effect', !!doc.useMidi);
			res.warning = _midiWarning(doc);
		}
		return res;
	}

	// OK dell'editor: la prova e' promossa a codice in onda.
	function _doCommit(doc) {
		runningScripts = _cloneScripts(doc.scripts);
		runningParams = _mergeParams(doc.params);
		effectParams = _mergeParams(doc.params);
		_setRunningUseMidi(doc.useMidi);
		_publishParams();
		_saveCurrent(doc);
		return { ok: true };
	}

	// Not OK dell'editor (o errore durante la prova): rimette in onda il codice
	// precedente. _apply rifa' girare setup(), cioe' init e onChange.
	async function _doRevert() {
		_setRunningUseMidi(runningUseMidi);
		if (!runningScripts) {
			if (vocoderOscillatorNode)
				vocoderOscillatorNode.port.postMessage({ type: 'custom-effect-off' });
			return { ok: true };
		}
		effectParams = Object.assign({}, runningParams);
		_publishParams();
		return _apply(runningScripts);
	}

	async function _doSave(doc) {
		// salvare vuol dire anche mandare in onda: non ha senso salvare cio' che non compila
		const res = await _doTry(doc);
		if (!res.ok)
			return res;
		return _store(doc.name, doc);
	}

	async function _doSaveAs(doc, newName) {
		const res = await _doTry(doc);
		if (!res.ok)
			return res;
		return _store(newName, doc);
	}

	// Close non chiede mai conferma: il documento (provato o no, salvato o no)
	// resta comunque ricordato per la sessione - solo in CURRENT_KEY, non fra i
	// preset di libreria ne' fra quelli utente - cosi' riaprendo si ritrova
	// esattamente il testo lasciato, e si decide poi se e dove salvarlo.
	function _doClose(doc) {
		_saveCurrent(doc);
		return { ok: true };
	}

	// ------------------------------------------------------- persistenza

	function _readStore() {
		try {
			return JSON.parse(localStorage.getItem(STORE_KEY)) || {};
		}
		catch (e) {
			log('libreria degli effetti illeggibile', e);
			return {};
		}
	}

	function _store(name, doc) {
		try {
			const store = _readStore();
			store[name] = {
				name,
				description: doc.description || '',
				kind: 'user',
				scripts: doc.scripts,
				params: _mergeParams(doc.params),
				paramNames: doc.paramNames || {},
				useMidi: !!doc.useMidi
			};
			localStorage.setItem(STORE_KEY, JSON.stringify(store));
			_saveCurrent(store[name]);
			// salvare comporta gia' una prova andata a buon fine: e' codice in onda
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = _mergeParams(doc.params);
			effectParams = _mergeParams(doc.params);
			_setRunningUseMidi(doc.useMidi);
			_refreshModeSelect(name); // no await: non blocca l'esito del salvataggio
			return { ok: true };
		}
		catch (e) {
			return { ok: false, message: `salvataggio fallito: ${e.message}` };
		}
	}

	function _loadCurrent() {
		try {
			const doc = JSON.parse(localStorage.getItem(CURRENT_KEY));
			if (doc && doc.scripts)
				return doc;
		}
		catch (e) {
			log('ultimo script illeggibile', e);
		}
		return EMPTY;
	}

	// l'ultimo documento applicato (nome, scripts, params correnti) - e'
	// esattamente cio' che sta girando ora, va salvato dentro il .s25 come
	// "codice" dell'effetto - v. model.js saveBytes/restoreDataV2
	function getCurrentDoc() {
		return _loadCurrent();
	}

	// applica un documento completo arrivato da un .s25: stessa strada di
	// _onModeSelect, ma il documento porta gia' il suo codice - non deve
	// esistere fra i preset di libreria/utente per essere ricostruito
	async function restoreDoc(doc) {
		const res = await _applyModePreset(doc);
		if (res.ok && doc.name) {
			$par('effect-preset').val(doc.name);
			paramStore.set('effect-preset', doc.name, { source: 'ui' });
		}
		else if (!res.ok)
			log('effetto del preset non applicato', res.message);
		return res;
	}

	// .s25 che non dice nulla sull'effetto (ne' codice ne' nome): si torna al
	// preset di libreria neutro invece di tenersi quello del preset precedente
	function restoreNeutral() {
		const neutral = _findModePreset(NEUTRAL_PRESET_NAME);
		if (!neutral) {
			log(`preset neutro "${NEUTRAL_PRESET_NAME}" non trovato`);
			return Promise.resolve({ ok: false });
		}
		return restoreDoc(neutral);
	}

	function _saveCurrent(doc) {
		try {
			localStorage.setItem(CURRENT_KEY, JSON.stringify({
				name: doc.name || '',
				description: doc.description || '',
				kind: doc.kind || 'user',
				scripts: doc.scripts,
				params: _mergeParams(doc.params),
				paramNames: doc.paramNames || {},
				useMidi: !!doc.useMidi
			}));
		}
		catch (e) {
			log('non riesco a ricordare l\'ultimo script', e);
		}
	}

	// la categoria "user" iniettata nell'editor: viene riletta a ogni salvataggio
	function _userPresets() {
		const store = _readStore();
		return Object.keys(store).map(name => ({
			name: store[name].name,
			description: store[name].description || '',
			kind: 'user',
			scripts: store[name].scripts,
			params: store[name].params || {},
			paramNames: store[name].paramNames || {},
			useMidi: !!store[name].useMidi
		}));
	}

	/*
		Libreria di sola lettura: data/presets/effect-presets.yaml, una lista di
			{ name, description?, useMidi?, init?, onChange?, process? }
		con gli scriptlet come blocchi letterali YAML (|-).
	*/
	async function _libraryPresets() {
		try {
			const res = await fetch(LIBRARY_URL);
			const list = jsyaml.load(await res.text()) || [];
			return list.map(p => ({
				name: String(p.name),
				description: p.description || '',
				kind: 'library',
				scripts: {
					init: String(p.init || '').replace(/\s+$/, ''),
					onChange: String(p.onChange || '').replace(/\s+$/, ''),
					process: String(p.process || '').replace(/\s+$/, '')
				},
				useMidi: !!p.useMidi
			}));
		}
		catch (e) {
			log('libreria dei preset non letta', e);
			return [];
		}
	}

	// --------------------------------------- selettore "Effect"

	/*
		Il <select id="effect-preset"> nel pannello principale: stessa libreria +
		preset utente della modale, ma applicati subito, senza Try/OK.
	*/
	async function _loadModeSelectPresets() {
		const library = await _libraryPresets();
		const user = _userPresets();
		return { library, user };
	}

	function _fillModeSelect() {
		const select = $par('effect-preset');
		const selected = select.val();

		select.empty();
		for (let kind of ['library', 'user']) {
			const list = modeSelectPresets[kind];
			if (!list.length)
				continue;
			const group = $('<optgroup></optgroup>').attr('label', kind).appendTo(select);
			for (let p of list)
				$('<option></option>').attr('value', p.name).text(p.name).appendTo(group);
		}
		if (selected)
			select.val(selected);
		paramStore.set('effect-preset', select.val(), { source: 'ui' });
	}

	function _findModePreset(name) {
		return modeSelectPresets.library.find(p => p.name == name)
			|| modeSelectPresets.user.find(p => p.name == name);
	}

	// esiste un preset (libreria o utente) con questo nome? - v. model.js restoreDataV2
	function hasPreset(name) {
		return !!_findModePreset(name);
	}

	// applica un preset e lo mette subito in onda: a differenza di Try/OK
	// nella modale, qui non c'e' conferma - selezionare e' gia' la conferma
	async function _applyModePreset(preset) {
		const doc = {
			name: preset.name || '',
			description: preset.description || '',
			kind: preset.kind,
			scripts: _cloneScripts(preset.scripts),
			params: preset.params || {},
			paramNames: preset.paramNames || {},
			useMidi: !!preset.useMidi
		};
		effectParams = _mergeParams(doc.params);
		_publishParams();
		const res = await _apply(doc.scripts);
		if (res.ok) {
			doc.paramNames = res.paramNames || doc.paramNames;
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = effectParams;
			_setRunningUseMidi(doc.useMidi);
			_saveCurrent(doc);
		}
		else if (codeEditor.isOpen())
			codeEditor.showError(res, 'Effect');
		return res;
	}

	async function _onModeSelect() {
		const name = $par('effect-preset').val();
		if (!name)
			return;
		const preset = _findModePreset(name);
		if (!preset)
			return;
		const res = await _applyModePreset(preset);
		if (!res.ok)
			log(`preset "${name}" non applicato`, res.message);
	}

	// la libreria dell'utente cambia sotto i piedi a ogni salvataggio dalla
	// modale: la si rilegge e si riseleziona il preset appena salvato
	async function _refreshModeSelect(selectName) {
		modeSelectPresets = await _loadModeSelectPresets();
		_fillModeSelect();
		if (selectName)
			$par('effect-preset').val(selectName);
	}

	// -------------------------------------------------------------- help

	// testo in data/help/custom-effect-help.html; codeEditor accetta 'help' anche come
	// funzione (pure async) che lo produce
	async function _loadHelp() {
		try {
			const res = await fetch(HELP_URL);
			if (!res.ok)
				throw new Error(`${res.status} ${res.statusText}`);
			return await res.text();
		}
		catch (e) {
			log('help on line non letto da', HELP_URL, e);
			return '';
		}
	}

	return {
		init,
		applyDefault,
		open,
		sendParams,
		sendMotion,
		flushMidi,
		setParam,
		getCurrentDoc,
		restoreDoc,
		restoreNeutral,
		hasPreset,
		onWorkletMessage
	};
})();
