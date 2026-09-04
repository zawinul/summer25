/*
	custom-merge-edit.js - collega il code editor generico al merge custom.

	E' il solo file che sa entrambe le cose: come si apre codeEditor e come si parla
	al worker vocoder. Inietta nell'editor i preset (libreria da sample-custom.txt +
	roba dell'utente in localStorage), l'help e le azioni try / commit / revert /
	save / save as; codeEditor resta agnostico.

	Catena: il worker compila gli scriptlet in custom-merge.js e risponde con
	custom-merge-result (esito compilazione) o custom-merge-error (esplosione a
	runtime mentre l'audio gira). main.js instrada i due messaggi qui.

	I tre scriptlet:
		init      una volta, all'applicazione    - azzera mem
		onChange  a ogni movimento di mix/p1..p8 - ricalcola i coefficienti
		process   per ogni frame di analisi      - ritorna [{f,a}, ...]
*/

let customEdit = (function () {

	const LIBRARY_URL = 'sample-custom.txt?a=' + Date.now();	// preset proposti, sola lettura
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
		params: {}
	};

	let pending = {};									// id richiesta -> resolve
	let nextId = 1;
	let runningScripts = null;							// scriptlet confermati in onda (null = merge di default)
	let runningParams = _defaultParams();				// valori di p1..p8 confermati in onda
	let mergeParams = _defaultParams();				// valori correnti mandati al worker
	let modeBeforeEditor = null;						// combine mode prima che l'editor forzasse 'custom'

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

	function init() {
		$('.do-custom-edit').on('click', open);
		mergeParams = _mergeParams(_loadCurrent().params);
	}

	function open() {
		if (codeEditor.isOpen())
			return;
		// se un merge custom e' gia' in onda il mode e' 'custom' e va lasciato:
		// _restoreMode ripristina solo un mode diverso da 'custom'
		modeBeforeEditor = $par('merge-mode').val();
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
			help: HELP,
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

		// il merge custom gira solo con combine mode = custom: mettilo prima di
		// mandare gli script, cosi' onChange nel setup vede i valori veri
		if ($par('merge-mode').val() != 'custom')
			$par('merge-mode').val('custom').trigger('change');

		// idem per p1..p8: onChange dentro il setup deve gia' vederli aggiornati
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

	// rimette il combine mode com'era prima che l'editor forzasse 'custom'
	function _restoreMode() {
		if (modeBeforeEditor !== null && modeBeforeEditor != 'custom')
			$par('merge-mode').val(modeBeforeEditor).trigger('change');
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
		if (res.ok)
			_saveCurrent(doc);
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
			_restoreMode();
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
				params: _mergeParams(doc.params)
			};
			localStorage.setItem(STORE_KEY, JSON.stringify(store));
			_saveCurrent(store[name]);
			// salvare comporta gia' una prova andata a buon fine: e' codice in onda
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = _mergeParams(doc.params);
			mergeParams = runningParams;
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
				params: _mergeParams(doc.params)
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
			params: store[name].params || {}
		}));
	}

	/*
		Libreria di sola lettura: sample-custom.txt, un file di testo con sezioni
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

	// -------------------------------------------------------------- help

	const HELP = `
		<h1>Custom combine</h1>
		<p>I tre scriptlet fondono lo spettro di X e quello di Y in un unico spettro,
		frame per frame. Formano un blocco unico: si provano e si salvano insieme.</p>

		<h2>Quando gira ciascuno</h2>
		<table>
			<thead><tr><th>scriptlet</th><th>quando</th><th>a cosa serve</th></tr></thead>
			<tbody>
				<tr><td><b>init</b></td><td>una volta, all'applicazione</td><td>azzerare lo stato in <code>mem</code></td></tr>
				<tr><td><b>onChange</b></td><td>a ogni movimento di mix / p1..p8</td><td>ricalcolare i coefficienti</td></tr>
				<tr><td><b>process</b></td><td>per ogni frame di analisi</td><td>produrre lo spettro fuso</td></tr>
			</tbody>
		</table>

		<h2>Cosa hai in mano</h2>
		<table>
			<tbody>
				<tr><td><code>sx</code>, <code>sy</code></td><td>array di <code>nbands</code> oggetti <code>{ f, a }</code>, uno per banda: <code>f</code> = frequenza reale della banda, <code>a</code> = ampiezza. Riusati fra i frame.</td></tr>
				<tr><td><code>nbands</code></td><td>numero di bande (met&agrave; della FFT)</td></tr>
				<tr><td><code>sampleRate</code></td><td>campioni al secondo</td></tr>
				<tr><td><code>mix</code></td><td>il cursore mix X/Y, da 0 a 1 (alias <code>merge</code>)</td></tr>
				<tr><td><code>p1</code> … <code>p8</code></td><td>gli otto cursori nella modale, da 0 a 1, salvati col preset</td></tr>
				<tr><td><code>mousex</code>, <code>mousey</code></td><td>la posizione corrente sul pad, da 0 a 1</td></tr>
				<tr><td><code>t</code>, <code>count</code></td><td>millisecondi e frame dall'avvio</td></tr>
				<tr><td><code>mem</code></td><td>oggetto libero che sopravvive fra una chiamata e l'altra</td></tr>
				<tr><td><code>randomizer(seed)</code></td><td>ritorna una funzione <code>x =&gt; [0,1)</code> deterministica</td></tr>
				<tr><td><code>contour(spectrum, resolution)</code></td><td>inviluppo delle ampiezze di uno spettro (<code>sx</code> o <code>sy</code>): ritorna una <b>funzione</b> <code>freq =&gt; ampiezza</code> che interpola il profilo, campionato a punti equispaziati in semitoni (non in Hz). <code>resolution</code> da 0 (pochi punti, mosse ampie) a 1 (un punto per banda circa). Vedi il preset <i>X * contour(Y)</i>.</td></tr>
				<tr><td><code>hzToKey(hz)</code>, <code>keyToHz(key)</code></td><td>conversione Hz &lt;-&gt; numero di nota MIDI (69 = A4 = 440 Hz), es. <code>hzToKey(440) === 69</code></td></tr>
				<tr><td><code>clamp(v,lo,hi)</code>, <code>lerp(a,b,t)</code></td><td>utilit&agrave;</td></tr>
			</tbody>
		</table>

		<p><b>process</b> deve ritornare <b>un array di <code>{ f, a }</code></b>, di lunghezza
		libera. In ricostruzione ogni <code>{ f, a }</code> viene ributtato nella banda pi&ugrave;
		vicina: le ampiezze della stessa banda si sommano, la frequenza della banda &egrave;
		la media delle frequenze pesata per l'ampiezza gi&agrave; accumulata. Le voci con
		<code>a &le; 0</code> vengono ignorate.</p>

		<p>I cursori <code>p1</code>…<code>p8</code> si regolano qui nella modale: ogni
		movimento rilancia <b>onChange</b>. Fanno parte del preset, quindi ognuno riapre
		con le sue posizioni.</p>

		<h2>Attenzione</h2>
		<p><b>process</b> gira una volta per frame di analisi: tienilo snello, e sposta in
		<b>onChange</b> ogni calcolo che dipende solo dai parametri. Se lo script solleva un
		errore mentre suona, il merge custom si spegne da solo e si torna al crossfade
		di default.</p>

		<h2>Comandi</h2>
		<p><kbd>Ctrl</kbd>+<kbd>Enter</kbd> prova &middot; <kbd>Ctrl</kbd>+<kbd>S</kbd> salva &middot;
		<kbd>F1</kbd> questo help &middot; <kbd>Esc</kbd> chiude.</p>
		<p>Dopo <i>Try</i> il codice gira in prova: la barra mostra <b>OK</b> e <b>Not OK</b>
		al posto di Save / Save as / Close. <b>OK</b> conferma; <b>Not OK</b> (o <kbd>Esc</kbd>)
		rimette in onda il codice di prima rifacendo girare init e onChange, lasciando
		intatto il testo nell'editor. Un errore durante la prova vale come <b>Not OK</b>.</p>

		<h2>I due gruppi di preset</h2>
		<p>La lista distingue <b>library</b>, i preset proposti che arrivano da
		<code>sample-custom.txt</code> e sono di sola lettura, da <b>user</b>, i tuoi, che
		vivono nel browser (localStorage). Partendo da un preset di libreria il pulsante
		<i>Save</i> resta spento: usa <i>Save as</i> per farne una copia tua.</p>
	`;

	return {
		init,
		open,
		onKey,
		onWorkletMessage
	};
})();
