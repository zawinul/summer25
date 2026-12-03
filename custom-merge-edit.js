/*
	custom-merge-edit.js - collega il code editor generico al merge custom.

	E' il solo file che sa entrambe le cose: come si apre codeEditor e come si parla
	al worker vocoder. Inietta nell'editor i preset (libreria da data/presets/merge-presets.yaml +
	roba dell'utente in localStorage), l'help e le azioni try / commit / revert /
	save / save as; codeEditor resta agnostico.

	Il merge custom e' l'unica modalita' di merge: il <select id="merge-mode">
	nel pannello principale ("Combine mode") non sceglie piu' fra algoritmi
	diversi, sceglie fra i preset della custom merge (stessa libreria +
	preset utente iniettati nella modale) e li applica subito, senza aprire
	l'editor - v. _fillModeSelect / _onModeSelect piu' sotto.

	Catena: il worker compila gli scriptlet in custom-merge.js e risponde con
	custom-merge-result (esito compilazione) o custom-merge-error (esplosione a
	runtime mentre l'audio gira). main.js instrada i due messaggi qui.

	I tre scriptlet:
		init      una volta, all'applicazione    - azzera mem
		onChange  a ogni movimento di mix/p1..p8 - ricalcola i coefficienti
		process   per ogni frame di analisi      - ritorna [{f,a}, ...]
*/

let customEdit = (function () {

	const LIBRARY_URL = 'data/presets/merge-presets.yaml?a=' + Date.now();	// preset proposti, sola lettura
	const HELP_URL = 'data/help/custom-merge-help.html?a=' + Date.now();	// help on line, letto via fetch
	const STORE_KEY = 'summer25-custom-merges';			// libreria dell'utente, localStorage
	const REPLY_TIMEOUT = 3000;

	// p1..p8 esposti al paramStore come 'merge.p1'..'merge.p8' (vedi
	// param-architecture-plan.md, sezione "Cosa NON e' coperto"): un prefisso
	// per non confondersi con gli altri nomi, che vivono nei controlli [par] e
	// questi invece no. PARAM_STORE_SOURCE distingue i nostri stessi set (fatti
	// per rispecchiare mergeParams) da quelli di un chiamante esterno, cosi'
	// _onParamStoreChange non richiama setParam su un giro che ha gia' originato.
	const PARAM_STORE_PREFIX = 'merge.';
	const PARAM_STORE_SOURCE = 'custom-merge';
	const NEUTRAL_PRESET_NAME = 'mix';		// preset di libreria neutro: crossfade X/Y, nessun effetto di p1..p8

	// gli 8 parametri utente del merge: indipendenti dal cursore mix del
	// pannello combine, vivono nella modale e vengono salvati col preset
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

	// documento di partenza quando in questa sessione non c'e' ancora nulla: il
	// crossfade X/Y, gia' conforme al contratto (process chiama emit(f, a))
	const EMPTY = {
		name: '',
		description: '',
		kind: 'user',
		scripts: {
			init: '',
			onChange: '',
			process:
				'// process gira una volta per frame e DEVE chiamare emit(f, a) per ogni\n' +
				'// punto dello spettro d\'uscita (non un return).\n' +
				'// sx[i] / sy[i] = { f, a } della banda i di X / Y (i = 0 .. nbands-1).\n' +
				'for (let i = 0; i < nbands; i++) {\n' +
				'\temit(sx[i].f, sx[i].a * (1 - mix));\n' +
				'\temit(sy[i].f, sy[i].a * mix);\n' +
				'}'
		},
		params: {},
		paramNames: {},
		useMidi: false
	};

	// checkbox "MIDI" nell'header dell'editor: gli script leggono la variabile
	// midi, quindi finche' il merge e' in onda il modulo MIDI (se acceso)
	// deve mandargli lo stato - v. midi-model.js setNeed
	const EDITOR_FLAGS = [{ name: 'useMidi', label: 'MIDI', title: 'the scripts read the midi variable (MIDI state is sent only when checked)' }];

	let pending = {};									// id richiesta -> resolve
	let nextId = 1;
	// ultimo documento in lavorazione: solo in memoria, a ogni apertura dell'app
	// si riparte dal preset neutro (v. applyDefault)
	let currentDoc = null;
	let runningScripts = null;							// scriptlet confermati in onda (null = merge di default)
	let runningParams = _defaultParams();				// valori di p1..p8 confermati in onda
	let runningUseMidi = false;							// useMidi degli scriptlet confermati in onda
	let midiParamsPending = false;						// p1..p8 mossi dal MIDI, in attesa di flushMidi
	let mergeParams = _defaultParams();				// valori correnti mandati al worker
	let modeSelectPresets = { library: [], user: [] };	// libreria dei preset per il <select> "Combine mode"
	// label di p1..p8 del merge in onda (res.paramNames del worker), per i
	// cursori del tab spectral. Non in paramStore: finirebbero nel preset
	let paramNames = _defaultParamNames();
	let paramNamesListeners = [];

	function _defaultParamNames() {
		const o = {};
		for (let n of PARAM_NAMES)
			o[n] = n;
		return o;
	}

	function _setParamNames(names) {
		paramNames = Object.assign(_defaultParamNames(), names || {});
		for (let fn of paramNamesListeners)
			fn(getParamNames());
	}

	function getParamNames() {
		return Object.assign({}, paramNames);
	}

	function onParamNamesChange(fn) {
		paramNamesListeners.push(fn);
	}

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
		let pars = ['cm-edit'];
		for (let i = 0; i < arguments.length; i++)
			pars.push(arguments[i]);
		console.log(...pars);
	}

	async function init() {
		$('.do-custom-edit').on('click', open);
		mergeParams = _mergeParams(_loadCurrent().params);
		$par('merge-mode').on('change', _onModeSelect);
		modeSelectPresets = await _loadModeSelectPresets();
		_fillModeSelect();
		paramStore.subscribe(_onParamStoreChange);
		_publishParams();
	}

	// mette il merge custom sempre in onda: a ogni apertura dell'app il preset
	// di libreria neutro, salvo che un .s25 (?preset=) ne abbia gia' applicato
	// uno mentre l'audio si avviava. Neutro = crossfade X/Y, come il
	// comportamento di default a scriptlet spento (v. custom-merge.js
	// _defaultProc): cosi' "niente scelto" e "neutro" coincidono anche nella UI.
	// Va chiamata dopo che il worker esiste (model.initAudio()).
	async function applyDefault() {
		const doc = _loadCurrent();
		const toApply = doc.name ? doc : (_findModePreset(NEUTRAL_PRESET_NAME) || doc);
		const res = await _applyModePreset(toApply);
		if (res.ok && toApply.name) {
			$par('merge-mode').val(toApply.name);
			paramStore.set('merge-mode', toApply.name, { source: 'ui' });
		}
		else if (!res.ok)
			log('merge di default non applicato', res.message);
	}

	function open() {
		if (codeEditor.isOpen())
			return;
		const doc = _loadCurrent();
		mergeParams = _mergeParams(doc.params);
		return openEditor({
			title: 'Custom combine',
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

	// il code editor tratteneva gia' i suoi tasti; qui basta impedire che le
	// scorciatoie globali dell'app scattino mentre la modale e' aperta
	function onKey() {
		return codeEditor.isOpen();
	}

	// --------------------------------------------------- dialogo col worker

	/*
		main.js instrada qui custom-merge-result (esito di una compilazione) e
		custom-merge-error (esplosione a runtime mentre l'audio gira).
	*/
	function onWorkletMessage(d) {
		if (d.type == 'custom-merge-result') {
			const resolve = pending[d.id];
			delete pending[d.id];
			if (resolve)
				resolve(d);
			return;
		}

		if (d.type == 'custom-merge-error') {
			log('errore a runtime nel merge custom, torno al merge di default', d.message);
			runningScripts = null;
			runningUseMidi = false;
			midiModel.setNeed('merge', false);
			_setParamNames(null);
			if (codeEditor.isOpen())
				codeEditor.showError(d, 'Combine');
		}
	}

	// manda p1..p8 al worker: li aggiorna in cfg e rilancia subito onChange.
	// Silenziosa se il worker non c'e' ancora.
	function _sendParams() {
		_postParams(null);
	}

	// midi: lo stato di midi-model.js, o null se non e' cambiato. Viaggia nello
	// stesso messaggio di p1..p8: un CC mappato su merge.pN fa girare onChange
	// una volta sola, non una per il parametro e una per lo stato
	function _postParams(midi) {
		if (typeof vocoderWorker == 'undefined' || !vocoderWorker)
			return;
		const value = midi ? Object.assign({ midi }, mergeParams) : mergeParams;
		vocoderWorker.postMessage({ type: 'custom-merge-params', value });
	}

	// chiamata dal coalescing di midi-model.js: manda lo stato MIDI (se c'e') e i
	// p1..p8 mossi dal MIDI nel frattempo (se ce ne sono)
	function flushMidi(midi) {
		if (!midi && !midiParamsPending)
			return;
		midiParamsPending = false;
		_postParams(midi);
	}

	// il merge in onda e' cambiato: il modulo MIDI apre o rilascia la porta
	function _setRunningUseMidi(value) {
		runningUseMidi = !!value;
		midiModel.setNeed('merge', runningUseMidi);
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

	// rispecchia mergeParams su 'merge.p1'..'merge.p8' nel paramStore, con
	// source PARAM_STORE_SOURCE: _onParamStoreChange lo riconosce e non
	// richiama setParam, altrimenti sarebbe un giro chiuso su se stesso.
	function _publishParams() {
		for (let n of PARAM_NAMES)
			paramStore.set(PARAM_STORE_PREFIX + n, mergeParams[n], { source: PARAM_STORE_SOURCE });
	}

	// p1..p8 mossi da fuori (console, MIDI, cross-app) via
	// paramStore.set('merge.pN', v): stesso effetto di un gesto nella modale -
	// aggiorna il valore live e lo manda subito al worker.
	function setParam(name, value, fromMidi) {
		if (PARAM_NAMES.indexOf(name) < 0)
			return;
		value = Math.min(1, Math.max(0, Number(value)));
		if (!isFinite(value))
			return;
		mergeParams = Object.assign({}, mergeParams, { [name]: value });
		// dal MIDI l'invio aspetta il coalescing di midi-model.js (v. flushMidi)
		if (fromMidi) {
			midiParamsPending = true;
			midiModel.requestFlush();
		}
		else
			_sendParams();
		paramStore.set(PARAM_STORE_PREFIX + name, value, { source: PARAM_STORE_SOURCE });
	}

	function _onParamStoreChange(name, value, meta) {
		if (meta.source === PARAM_STORE_SOURCE)
			return;
		if (!name.startsWith(PARAM_STORE_PREFIX))
			return;
		setParam(name.slice(PARAM_STORE_PREFIX.length), value, meta.source === 'midi');
	}

	// manda gli scriptlet al worker e aspetta l'esito della compilazione
	function _apply(scripts) {
		if (typeof vocoderWorker == 'undefined' || !vocoderWorker)
			return Promise.resolve({ ok: false, message: 'worker vocoder non pronto' });

		// p1..p8: onChange dentro il setup deve gia' vederli aggiornati
		_sendParams();

		return new Promise(resolve => {
			const id = nextId++;
			// ogni messa in onda riuscita porta le label risolte di p1..p8
			pending[id] = res => {
				if (res.ok)
					_setParamNames(res.paramNames);
				resolve(res);
			};
			vocoderWorker.postMessage({ type: 'custom-merge', id, scripts });
			setTimeout(() => {
				if (!pending[id])
					return;
				delete pending[id];
				resolve({ ok: false, message: 'nessuna risposta dal worker' });
			}, REPLY_TIMEOUT);
		});
	}

	// ------------------------------------------------- azioni dell'editor

	function _cloneScripts(s) {
		s = s || {};
		return { init: s.init || '', onChange: s.onChange || '', process: s.process || '' };
	}

	// Try: manda in onda gli scriptlet "in prova". Non tocca runningScripts: la
	// prova diventa definitiva solo con _doCommit (OK dell'editor).
	async function _doTry(doc) {
		mergeParams = _mergeParams(doc.params);
		_publishParams();
		const res = await _apply(doc.scripts);
		if (res.ok) {
			// init puo' aver rinominato p1..p8: si ricorda il nome risolto insieme
			// al resto del documento, cosi' riapre gia' con le label giuste
			doc.paramNames = res.paramNames || doc.paramNames;
			_saveCurrent(doc);
			// la prova e' in onda: se legge midi, lo stato deve arrivarle gia' ora
			midiModel.setNeed('merge', !!doc.useMidi);
			res.warning = _midiWarning(doc);
		}
		return res;
	}

	// OK dell'editor: la prova e' promossa a codice in onda.
	function _doCommit(doc) {
		runningScripts = _cloneScripts(doc.scripts);
		runningParams = _mergeParams(doc.params);
		mergeParams = runningParams;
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
			if (typeof vocoderWorker != 'undefined' && vocoderWorker)
				vocoderWorker.postMessage({ type: 'custom-merge-off' });
			_setParamNames(null);
			return { ok: true };
		}
		mergeParams = Object.assign({}, runningParams);
		_publishParams();
		return _apply(runningScripts);
	}

	// un cursore p1..p8 mosso nella modale: aggiorna i valori vivi e li manda al worker
	function _doParamChange(doc) {
		mergeParams = _mergeParams(doc.params);
		_sendParams();
		_publishParams();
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
	// resta comunque ricordato per la sessione - solo in currentDoc, non fra i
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
			log('libreria dei merge illeggibile', e);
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
				scripts: _cloneScripts(doc.scripts),
				params: _mergeParams(doc.params),
				paramNames: doc.paramNames || {},
				useMidi: !!doc.useMidi
			};
			localStorage.setItem(STORE_KEY, JSON.stringify(store));
			_saveCurrent(store[name]);
			// salvare comporta gia' una prova andata a buon fine: e' codice in onda
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = _mergeParams(doc.params);
			mergeParams = runningParams;
			_setRunningUseMidi(doc.useMidi);
			_refreshModeSelect(name); // no await: non blocca l'esito del salvataggio
			return { ok: true };
		}
		catch (e) {
			return { ok: false, message: `salvataggio fallito: ${e.message}` };
		}
	}

	// sempre una copia: chi la riceve la modifica liberamente
	function _loadCurrent() {
		return JSON.parse(JSON.stringify(currentDoc || EMPTY));
	}

	// l'ultimo documento applicato (nome, scripts, params correnti) - e'
	// esattamente cio' che sta girando ora, va salvato dentro il .s25 come
	// "codice" del merge - v. model.js saveBytes/restoreDataV2
	function getCurrentDoc() {
		return _loadCurrent();
	}

	// applica un documento completo arrivato da un .s25: stessa strada di
	// _onModeSelect, ma il documento porta gia' il suo codice - non deve
	// esistere fra i preset di libreria/utente per essere ricostruito
	async function restoreDoc(doc) {
		const res = await _applyModePreset(doc);
		if (res.ok && doc.name) {
			$par('merge-mode').val(doc.name);
			paramStore.set('merge-mode', doc.name, { source: 'ui' });
		}
		else if (!res.ok)
			log('merge del preset non applicato', res.message);
		return res;
	}

	// .s25 che non dice nulla sul merge (ne' codice ne' nome): si torna al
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
		currentDoc = {
			name: doc.name || '',
			description: doc.description || '',
			kind: doc.kind || 'user',
			scripts: _cloneScripts(doc.scripts),
			params: _mergeParams(doc.params),
			paramNames: Object.assign({}, doc.paramNames),
			useMidi: !!doc.useMidi
		};
	}

	// la categoria "user" iniettata nell'editor: riletta a ogni salvataggio
	function _userPresets() {
		const store = _readStore();
		return Object.keys(store).map(name => ({
			name: store[name].name,
			description: store[name].description || '',
			kind: 'user',
			scripts: _cloneScripts(store[name].scripts),
			params: store[name].params || {},
			paramNames: store[name].paramNames || {},
			useMidi: !!store[name].useMidi
		}));
	}

	/*
		Libreria di sola lettura: data/presets/merge-presets.yaml, una lista di
			{ name, description?, useMidi?, init?, onChange?, process? }
		con gli scriptlet come blocchi letterali YAML (|-). Ogni scriptlet e'
		opzionale, ma ne serve almeno uno per preset. useMidi: true dichiara
		che gli script leggono midi (v. MIDI.md sez. 7.1).
	*/
	async function _libraryPresets() {
		let list;
		try {
			const res = await fetch(LIBRARY_URL);
			list = jsyaml.load(await res.text()) || [];
		}
		catch (e) {
			log('libreria dei preset non letta', e);
			return [];
		}

		return list
			.map(p => ({
				name: String(p.name),
				description: p.description || '',
				kind: 'library',
				scripts: {
					init: String(p.init || '').replace(/\s+$/, ''),
					onChange: String(p.onChange || '').replace(/\s+$/, ''),
					process: String(p.process || '').replace(/\s+$/, '')
				},
				useMidi: !!p.useMidi
			}))
			.filter(p => p.scripts.init || p.scripts.onChange || p.scripts.process);
	}

	// --------------------------------------- selettore "Combine mode"

	/*
		Il <select id="merge-mode"> nel pannello principale: stessa libreria +
		preset utente della modale, ma applicati subito, senza Try/OK - e' il
		rimpiazzo diretto del vecchio selettore di modalita' algoritmiche.
	*/
	async function _loadModeSelectPresets() {
		const library = await _libraryPresets();
		const user = _userPresets();
		return { library, user };
	}

	function _fillModeSelect() {
		const select = $par('merge-mode');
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
		paramStore.set('merge-mode', select.val(), { source: 'ui' });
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
		mergeParams = _mergeParams(doc.params);
		_publishParams();
		const res = await _apply(doc.scripts);
		if (res.ok) {
			doc.paramNames = res.paramNames || doc.paramNames;
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = mergeParams;
			_setRunningUseMidi(doc.useMidi);
			_saveCurrent(doc);
		}
		else if (codeEditor.isOpen())
			codeEditor.showError(res, 'Combine mode');
		return res;
	}

	async function _onModeSelect() {
		const name = $par('merge-mode').val();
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
			$par('merge-mode').val(selectName);
	}

	// -------------------------------------------------------------- help

	// testo in data/help/custom-merge-help.html; codeEditor accetta 'help' anche come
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
		onKey,
		flushMidi,
		setParam,
		getParamNames,
		onParamNamesChange,
		getCurrentDoc,
		restoreDoc,
		restoreNeutral,
		hasPreset,
		onWorkletMessage
	};
})();
