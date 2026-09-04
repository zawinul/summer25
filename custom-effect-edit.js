/*
	custom-effect-edit.js - collega il code editor generico all'audio effect custom.

	E' il solo file che sa entrambe le cose: come si apre codeEditor e come si parla
	al worklet. Inietta nell'editor i preset, l'help, gli 8 parametri utente
	(p1..p8, cursori nella modale) e le azioni try / commit / revert / save / save as;
	codeEditor resta agnostico.

	Catena: il worklet compila gli scriptlet in custom-effect.js e risponde con
	l'esito, che l'editor mostra nel suo pannello output.
*/

let customEffectEdit = (function () {

	const LIBRARY_URL = 'effect-presets.json';			// preset proposti, sola lettura
	const STORE_KEY = 'summer25-custom-effects';		// libreria dell'utente, localStorage
	const CURRENT_KEY = 'summer25-custom-effect';		// ultimo script in lavorazione
	const REPLY_TIMEOUT = 3000;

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
			process: 'return [left, right];'
		},
		params: {}
	};

	let pending = {};									// id richiesta -> resolve
	let nextId = 1;
	let activeName = '';
	let runningScripts = null;							// scriptlet confermati in onda (null = effetto di default)
	let runningName = '';
	let runningParams = _defaultParams();				// valori dei cursori confermati in onda
	let effectParams = _defaultParams();					// valori correnti mandati al worklet
	let lastUx = null;									// ultime ux/uy spinte al worklet
	let lastUy = null;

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

	function init() {
		$('.do-custom-effect-edit').on('click', open);
		// il solo controllo dell'app che gli scriptlet vedono e' il pan: gli 8
		// parametri utente vivono nella modale di edit
		$par('pan').on('input change', sendParams);
		effectParams = _mergeParams(_loadCurrent().params);
		_showActive();
	}

	function open() {
		const doc = _loadCurrent();
		effectParams = _mergeParams(doc.params);
		return openEditor({
			title: 'Custom audio effect',
			activeScript: 'process',
			document: doc,
			params: PARAM_SPEC,
			presets: {
				libraryUrl: LIBRARY_URL,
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
			if (!d.ok)
				activeName = '';
			_showActive();
			if (resolve)
				resolve(d);
			return;
		}

		if (d.type == 'custom-effect-error') {
			log('errore a runtime nell\'effetto custom, torno all\'effetto di default', d.message);
			activeName = '';
			_showActive();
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
	function sendParams() {
		if (!vocoderOscillatorNode)
			return;
		vocoderOscillatorNode.port.postMessage({
			type: 'custom-effect-params',
			value: Object.assign(
				{ pan: $parval('pan'), ux: $parval('targetx'), uy: $parval('targety') },
				effectParams
			)
		});
	}

	// chiamata a ogni frame dal loop del worker (main.js). Spinge verso il worklet
	// la posizione: ux/uy (dove punta l'utente) dentro custom-effect-params quando
	// cambiano -> fanno girare onChange; cx/cy (posizione col motion) sul canale
	// custom-effect-motion -> non lo fanno. Silenziosa se non c'e' un effetto.
	function sendMotion(outStatus) {
		if (!vocoderOscillatorNode || (!activeName && !runningScripts))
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
	}

	function _showActive() {
		$('#custom-effect-value').text(activeName || '-');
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
		const res = await _apply(doc.scripts);
		if (res.ok) {
			activeName = doc.name || 'custom';
			_showActive();
			_saveCurrent(doc);
		}
		return res;
	}

	// OK dell'editor: la prova e' promossa a codice in onda.
	function _doCommit(doc) {
		runningScripts = _cloneScripts(doc.scripts);
		runningParams = _mergeParams(doc.params);
		runningName = doc.name || 'custom';
		effectParams = _mergeParams(doc.params);
		activeName = runningName;
		_showActive();
		_saveCurrent(doc);
		return { ok: true };
	}

	// Not OK dell'editor (o errore durante la prova): rimette in onda il codice
	// precedente. _apply rifa' girare setup(), cioe' init e onChange.
	async function _doRevert() {
		if (!runningScripts) {
			if (vocoderOscillatorNode)
				vocoderOscillatorNode.port.postMessage({ type: 'custom-effect-off' });
			activeName = '';
			_showActive();
			return { ok: true };
		}
		effectParams = Object.assign({}, runningParams);
		const res = await _apply(runningScripts);
		activeName = res.ok ? runningName : '';
		_showActive();
		return res;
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
				params: _mergeParams(doc.params)
			};
			localStorage.setItem(STORE_KEY, JSON.stringify(store));
			_saveCurrent(store[name]);
			// salvare comporta gia' una prova andata a buon fine: e' codice in onda
			runningScripts = _cloneScripts(doc.scripts);
			runningParams = _mergeParams(doc.params);
			effectParams = _mergeParams(doc.params);
			runningName = name;
			activeName = name;
			_showActive();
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

	function _saveCurrent(doc) {
		try {
			localStorage.setItem(CURRENT_KEY, JSON.stringify({
				name: doc.name || '',
				description: doc.description || '',
				kind: doc.kind || 'user',
				scripts: doc.scripts,
				params: _mergeParams(doc.params)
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
			params: store[name].params || {}
		}));
	}

	// -------------------------------------------------------------- help

	const HELP = `
		<h1>Custom audio effect</h1>
		<p>I tre scriptlet lavorano sull'uscita stereo del vocoder, dopo il pan e prima
		del delay. Formano un blocco unico: si provano e si salvano insieme.</p>

		<h2>Quando gira ciascuno</h2>
		<table>
			<thead><tr><th>scriptlet</th><th>quando</th><th>a cosa serve</th></tr></thead>
			<tbody>
				<tr><td><b>init</b></td><td>una volta, all'applicazione</td><td>azzerare lo stato in <code>mem</code></td></tr>
				<tr><td><b>onChange</b></td><td>a ogni movimento dei parametri</td><td>ricalcolare i coefficienti</td></tr>
				<tr><td><b>process</b></td><td>per ogni campione</td><td>produrre il suono</td></tr>
			</tbody>
		</table>

		<h2>Cosa hai in mano</h2>
		<table>
			<tbody>
				<tr><td><code>left</code>, <code>right</code></td><td>il campione in ingresso, solo in <b>process</b></td></tr>
				<tr><td><code>t</code></td><td>indice del campione dall'avvio, solo in <b>process</b></td></tr>
				<tr><td><code>mem</code></td><td>oggetto libero che sopravvive fra una chiamata e l'altra</td></tr>
				<tr><td><code>sampleRate</code></td><td>campioni al secondo</td></tr>
				<tr><td><code>pan</code></td><td>il cursore Pan, da 0 a 1</td></tr>
				<tr><td><code>p1</code> … <code>p8</code></td><td>gli otto cursori sotto agli editor, da 0 a 1, salvati con l'effetto</td></tr>
				<tr><td><code>ux</code>, <code>uy</code></td><td>dove punta l'utente nella drag area, da 0 a 1 — un loro cambiamento rilancia <b>onChange</b></td></tr>
				<tr><td><code>cx</code>, <code>cy</code></td><td>la posizione corrente col <i>motion</i> applicato, da 0 a 1 — cambia di continuo ma <b>non</b> rilancia onChange, leggila in <b>process</b></td></tr>
				<tr><td><code>hzToKey(hz)</code>, <code>keyToHz(key)</code></td><td>conversione Hz &lt;-&gt; numero di nota MIDI (69 = A4 = 440 Hz), es. <code>hzToKey(440) === 69</code></td></tr>
			</tbody>
		</table>

		<p>I cursori <code>p1</code>…<code>p8</code> sono indipendenti dai <i>custom value</i>
		del pannello combine: si regolano qui nella modale e ogni movimento rilancia
		<b>onChange</b>. Fanno parte del preset, quindi ognuno riapre con le sue posizioni.</p>

		<p><b>process</b> deve ritornare <code>[left, right]</code>, due numeri finiti.
		E' l'unico obbligo: senza quello lo script viene rifiutato.</p>

		<h2>Attenzione</h2>
		<p><b>process</b> viene chiamato decine di migliaia di volte al secondo sul thread
		audio: tienilo corto, e sposta in <b>onChange</b> ogni calcolo che dipende solo dai
		parametri. Se lo script solleva un errore mentre suona, l'effetto custom si spegne
		da solo e il suono torna a passare pulito.</p>

		<h2>Comandi</h2>
		<p><kbd>Ctrl</kbd>+<kbd>Enter</kbd> prova · <kbd>Ctrl</kbd>+<kbd>S</kbd> salva ·
		<kbd>F1</kbd> questo help · <kbd>Esc</kbd> chiude.</p>
		<p>Dopo <i>Try</i> il codice gira in prova: la barra mostra <b>OK</b> e <b>Not OK</b>
		al posto di Save / Save as / Close. <b>OK</b> conferma; <b>Not OK</b> (o <kbd>Esc</kbd>)
		rimette in onda il codice di prima rifacendo girare init e onChange, lasciando
		intatto il testo nell'editor. Un errore durante la prova vale come <b>Not OK</b>.</p>
		<p>Salvare comporta una prova: quello che non compila non viene salvato. Un
		attimo prima del salvataggio puoi rivedere il commento associato.</p>

		<h2>I due gruppi di preset</h2>
		<p>La lista distingue <b>library</b>, i preset proposti, che arrivano dal file
		<code>effect-presets.json</code> e sono di sola lettura, da <b>user</b>, i tuoi,
		che vivono nel browser (localStorage). Partendo da un preset di libreria il
		pulsante <i>Save</i> resta spento: usa <i>Save as</i> per farne una copia tua,
		che da quel momento potrai risalvare quante volte vuoi.</p>
	`;

	return {
		init,
		open,
		sendParams,
		sendMotion,
		onWorkletMessage
	};
})();
