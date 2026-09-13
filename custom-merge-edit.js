/*
	custom-merge-edit.js - collega il code editor generico al merge custom.

	E' il solo file che sa entrambe le cose: come si apre codeEditor e come si parla
	al worker vocoder. Inietta nell'editor i preset (libreria da data/presets/sample-custom.txt +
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

	const LIBRARY_URL = 'data/presets/sample-custom.txt?a=' + Date.now();	// preset proposti, sola lettura
	const HELP_URL = 'data/help/custom-merge-help.html?a=' + Date.now();	// help on line, letto via fetch
	const STORE_KEY = 'summer25-custom-merges';			// libreria dell'utente, localStorage
	const CURRENT_KEY = 'summer25-custom-merge';			// ultimo script in lavorazione
	const REPLY_TIMEOUT = 3000;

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

	// documento di partenza quando non c'e' ancora nulla in localStorage: il
	// crossfade X/Y, gia' conforme al contratto (process ritorna [{f,a}, ...])
	const EMPTY = {
		name: '',
		description: '',
		kind: 'user',
		scripts: {
			init: '',
			onChange: '',
			process:
				'// process gira una volta per frame e DEVE ritornare un array di { f, a }.\n' +
				'// sx[i] / sy[i] = { f, a } della banda i di X / Y (i = 0 .. nbands-1).\n' +
				'const out = [];\n' +
				'for (let i = 0; i < nbands; i++) {\n' +
				'\tout.push({ f: sx[i].f, a: sx[i].a * (1 - mix) });\n' +
				'\tout.push({ f: sy[i].f, a: sy[i].a * mix });\n' +
				'}\n' +
				'return out;'
		},
		params: {},
		paramNames: {}
	};

	let pending = {};									// id richiesta -> resolve
	let nextId = 1;
	let runningScripts = null;							// scriptlet confermati in onda (null = merge di default)
	let runningParams = _defaultParams();				// valori di p1..p8 confermati in onda
	let mergeParams = _defaultParams();				// valori correnti mandati al worker
	let modeSelectPresets = { library: [], user: [] };	// libreria dei preset per il <select> "Combine mode"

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
			presets: {
				library: _libraryPresets,
				user: _userPresets
			},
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
			if (codeEditor.isOpen())
				codeEditor.showError(d, 'Combine');
		}
	}

	// manda p1..p8 al worker: li aggiorna in cfg e rilancia subito onChange.
	// Silenziosa se il worker non c'e' ancora.
	function _sendParams() {
		if (typeof vocoderWorker == 'undefined' || !vocoderWorker)
			return;
		vocoderWorker.postMessage({ type: 'custom-merge-params', value: mergeParams });
	}

	// manda gli scriptlet al worker e aspetta l'esito della compilazione
	function _apply(scripts) {
		if (typeof vocoderWorker == 'undefined' || !vocoderWorker)
			return Promise.resolve({ ok: false, message: 'worker vocoder non pronto' });

		// p1..p8: onChange dentro il setup deve gia' vederli aggiornati
		_sendParams();

		return new Promise(resolve => {
			const id = nextId++;
			pending[id] = resolve;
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
		const res = await _apply(doc.scripts);
		if (res.ok) {
			// init puo' aver rinominato p1..p8: si ricorda il nome risolto insieme
			// al resto del documento, cosi' riapre gia' con le label giuste
			doc.paramNames = res.paramNames || doc.paramNames;
			_saveCurrent(doc);
		}
		return res;
	}

	// OK dell'editor: la prova e' promossa a codice in onda.
	function _doCommit(doc) {
		runningScripts = _cloneScripts(doc.scripts);
		runningParams = _mergeParams(doc.params);
		mergeParams = runningParams;
		_saveCurrent(doc);
		return { ok: true };
	}

	// Not OK dell'editor (o errore durante la prova): rimette in onda il codice
	// precedente. _apply rifa' girare setup(), cioe' init e onChange.
	async function _doRevert() {
		if (!runningScripts) {
			if (typeof vocoderWorker != 'undefined' && vocoderWorker)
				vocoderWorker.postMessage({ type: 'custom-merge-off' });
			return { ok: true };
		}
		mergeParams = Object.assign({}, runningParams);
		return _apply(runningScripts);
	}

	// un cursore p1..p8 mosso nella modale: aggiorna i valori vivi e li manda al worker
	function _doParamChange(doc) {
		mergeParams = _mergeParams(doc.params);
		_sendParams();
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
				paramNames: doc.paramNames || {}
			};
			localStorage.setItem(STORE_KEY, JSON.stringify(store));
			_saveCurrent(store[name]);
			// salvare comporta gia' una prova andata a buon fine: e' codice in onda
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = _mergeParams(doc.params);
			mergeParams = runningParams;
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
			if (doc && doc.scripts) {
				doc.scripts = _cloneScripts(doc.scripts);
				return doc;
			}
		}
		catch (e) {
			log('ultimo script illeggibile', e);
		}
		return JSON.parse(JSON.stringify(EMPTY));
	}

	function _saveCurrent(doc) {
		try {
			localStorage.setItem(CURRENT_KEY, JSON.stringify({
				name: doc.name || '',
				description: doc.description || '',
				kind: doc.kind || 'user',
				scripts: _cloneScripts(doc.scripts),
				params: _mergeParams(doc.params),
				paramNames: doc.paramNames || {}
			}));
		}
		catch (e) {
			log('non riesco a ricordare l\'ultimo script', e);
		}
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
			paramNames: store[name].paramNames || {}
		}));
	}

	/*
		Libreria di sola lettura: data/presets/sample-custom.txt, un file di testo con sezioni
			#<nome>:init      #<nome>:onChange      #<nome>:process
		Ogni sezione e' opzionale, ma ne serve almeno una per preset. Le righe
		vuote a inizio e fine di ogni scriptlet vengono tolte.
	*/
	async function _libraryPresets() {
		let text;
		try {
			const res = await fetch(LIBRARY_URL);
			text = await res.text();
		}
		catch (e) {
			log('libreria dei preset non letta', e);
			return [];
		}

		const examples = {};
		let curName = null, curType = null, curScript = '';

		const flush = () => {
			if (curName && curType)
				(examples[curName] = examples[curName] || {})[curType] = curScript.replace(/^\s*\n/, '').replace(/\s+$/, '');
		};

		for (const line of text.split('\n')) {
			const m = line.trim().match(/^#([^:]+):(.+)$/);
			if (m) {
				flush();
				curName = m[1].trim();
				curType = m[2].trim();
				curScript = '';
			}
			else if (curName) {
				curScript += (curScript ? '\n' : '') + line;
			}
		}
		flush();

		return Object.keys(examples)
			.map(name => ({
				name,
				description: '',
				kind: 'library',
				scripts: {
					init: examples[name].init || '',
					onChange: examples[name].onChange || '',
					process: examples[name].process || ''
				}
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

	// applica un preset e lo mette subito in onda: a differenza di Try/OK
	// nella modale, qui non c'e' conferma - selezionare e' gia' la conferma
	async function _applyModePreset(preset) {
		const doc = {
			name: preset.name || '',
			description: preset.description || '',
			kind: preset.kind,
			scripts: _cloneScripts(preset.scripts),
			params: preset.params || {},
			paramNames: preset.paramNames || {}
		};
		mergeParams = _mergeParams(doc.params);
		const res = await _apply(doc.scripts);
		if (res.ok) {
			doc.paramNames = res.paramNames || doc.paramNames;
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = mergeParams;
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
		open,
		onKey,
		onWorkletMessage
	};
})();
