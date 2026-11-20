/*
	code-editor.js - modale di editing per un gruppo di scriptlet javascript.

	Componente agnostico: non sa nulla del vocoder, dei preset dell'app o del worker.
	Stato iniziale, libreria dei preset e azioni dei pulsanti sono tutti iniettati dal
	chiamante, e ogni pulsante compare solo se la relativa azione e' stata iniettata
	(Close c'e' sempre).

	I tre scriptlet init / onChange / process formano un unico oggetto transazionale
	(il "document"): vengono aperti, provati, salvati e caricati sempre insieme, e ogni
	handler riceve una copia del documento completo.

	Esempio di iniezione:

		openEditor({
			title: 'Custom audio effect',
			activeScript: 'process',            // pannello aperto all'avvio
			document: {
				name: 'my effect',
				description: 'tremolo',        // il "commento" del preset
				kind: 'user',                  // 'user' (sovrascrivibile) | 'library' (solo Save as)
				scripts: { init: 'mem.phase = 0;', onChange: '', process: 'left = sample; right = sample;' }
			},
			help: '<h2>Come si usa</h2><p>…</p>',
			                                    // html, oppure funzione (anche async) che lo ritorna:
			                                    // il pulsante Help compare solo se il testo c'e' davvero.
			                                    // Lo stile e' quello di data/help/help.css: se l'html
			                                    // non contiene gia' un .paper viene incapsulato in uno.
			params: [                           // opzionale: due file di cursori sotto agli editor
				{ name: 'p1', label: 'p1', min: 0, max: 1, step: .01, default: .5, ticks: [0, .25, .5, .75, 1] },
				// … il documento porta i valori in doc.params { p1: .5, … }; l'azione
				// paramChange(doc) scatta a ogni movimento, senza uscire dal Try in prova
			],
			flags: [                            // opzionale: checkbox nell'header, una per campo
				{ name: 'useMidi', label: 'MIDI', title: '…' },   // booleano del documento: doc.useMidi
			],
			headerExtra: () => $('<div>…</div>'),
			                                    // opzionale: elemento (o funzione che lo ritorna,
			                                    // chiamata a ogni apertura) messo in coda all'header;
			                                    // il chiamante ne gestisce eventi e sincronizzazione
			presets: {                          // due categorie, distinte nella lista
				libraryUrl: 'data/presets/presets.json',   // letta via fetch come json, sola lettura
				library: [ … ],                      // in alternativa/aggiunta, gia' pronti
				user: () => leggiDaLocalStorage()    // la roba dell'utente, sovrascrivibile
			},                                  // oppure un semplice array: vale come libreria
			actions: {                          // tutte opzionali: il pulsante segue l'azione
				try: async doc => {
					const err = await applyEffect(doc.scripts);
					return err
						? { ok: false, message: err.text, script: 'process', line: err.line }
						: { ok: true };
				},
				commit: async doc => { … },          // l'utente ha detto OK: il codice provato e' quello buono
				revert: async () => { await applyEffect(previousScripts); },  // Not OK / errore: torna al codice di prima
				paramChange: doc => sendToWorklet(doc.params),   // un cursore mosso: chiamata dal vivo
				save:   async doc => { localStorage.setItem('fx:' + doc.name, JSON.stringify(doc)); },
				saveAs: async (doc, newName) => { localStorage.setItem('fx:' + newName, JSON.stringify(doc)); },
				close:  async (doc, info) => info.dirty ? { ok: false, message: 'salva prima di uscire' } : { ok: true }
			}
		}).then(doc => console.log('editor chiuso', doc));

	Un'azione puo' ritornare { ok: true, warning: '…' }: il testo resta nella barra
	di stato al posto del lampo "OK", senza aprire il pannello degli errori.

	openEditor() ritorna una promise che si risolve alla chiusura, con il documento
	finale se e' stato salvato almeno una volta, altrimenti con null.

	Try transazionale: se e' iniettata anche l'azione revert, un Try riuscito non e'
	definitivo - la barra nasconde Save / Save as / Close e mostra OK / Not OK, e il
	codice gira "in prova". OK conferma (chiama commit, se c'e'); Not OK - come pure un
	errore del Try o un guasto a runtime segnalato via codeEditor.showError() - chiama
	revert, che deve rimettere in onda il codice precedente rifacendo girare init e
	onChange. Il testo nell'editor non viene mai toccato da OK / Not OK. Senza azione
	revert il Try resta immediato, come prima.

	Preset di libreria e preset dell'utente compaiono in due gruppi distinti nella
	lista. Il documento porta con se' la provenienza (kind): se viene da un preset di
	libreria, Save resta disabilitato e si puo' solo fare Save as, che lo trasforma in
	roba dell'utente. Sia Save sia Save as chiedono conferma del commento associato
	prima di chiamare l'azione iniettata.

	Esito delle azioni, tollerante a piu' forme:
		successo   undefined | true | { ok: true }
		errore     { ok: false, message, script, line, column } | stringa | Error | eccezione lanciata
	Il messaggio puo' essere un testo strutturato su piu' righe: viene mostrato nel
	pannello output in fondo alla modale (mai una seconda modale sopra la prima). Se
	script/line sono noti - o deducibili dal testo - la riga viene marcata nell'editor.
*/

let codeEditor = (function () {

	const SCRIPTS = ['init', 'onChange', 'process'];
	const KINDS = ['library', 'user'];
	const PANE_TITLES = { init: 'INIT', onChange: 'ON CHANGE', process: 'PROCESS' };
	const MONACO_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.29.1/min/';
	const MARKER_OWNER = 'code-editor';

	let $overlay = null;		// null = editor chiuso
	let opts = null;
	let editors = {};			// nome scriptlet -> adapter (monaco o textarea)
	let activeScript = 'process';
	let presets = { library: [], user: [] };
	let docKind = 'user';		// provenienza del documento in lavorazione
	let helpHtml = '';
	let cleanSnapshot = '';
	let savedAny = false;
	let busy = false;
	let confirming = false;		// true fra un Try riuscito e la scelta OK / Not OK
	let closeResolve = null;
	let monacoPromise = null;
	let statusTimer = 0;
	let geom = null;			// { x, y, w, h } della modale, null = centrata dal CSS
	let downOnOverlay = false;	// il pointerdown e' caduto sullo sfondo, fuori dalla modale

	function log() {
		let pars = ['code-edit'];
		for (let i = 0; i < arguments.length; i++) {
			pars.push(arguments[i]);
		}
		console.log(...pars);
	}

	// ---------------------------------------------------------------- API

	async function open(options) {
		if ($overlay) {
			log('editor gia\' aperto');
			return null;
		}

		opts = _normalizeOptions(options);
		activeScript = opts.activeScript;
		savedAny = false;
		busy = false;
		confirming = false;
		helpHtml = '';
		presets = { library: [], user: [] };
		docKind = opts.document.kind;

		_build();
		const closed = new Promise(resolve => closeResolve = resolve);

		try {
			await _ensureMonaco();
		}
		catch (e) {
			log('monaco non disponibile, fallback su textarea', e);
		}

		if (!$overlay)			// chiuso mentre monaco caricava
			return closed;

		_createEditors();
		_setDocument(opts.document);
		_markClean();

		const [loadedPresets, loadedHelp] = await Promise.all([_loadPresets(), _loadHelp()]);
		if (!$overlay)			// chiuso mentre preset e help arrivavano
			return closed;

		presets = loadedPresets;
		helpHtml = loadedHelp;
		_fillPresets();
		_fillHelp();

		_setActive(activeScript);
		return closed;
	}

	function close() {
		if ($overlay)
			_requestClose();
	}

	function isOpen() {
		return !!$overlay;
	}

	function getDocument() {
		return $overlay ? _currentDoc() : null;
	}

	/*
		Mostra un errore arrivato per conto suo, fuori da un'azione: un guasto a
		runtime che si manifesta dopo che il Try aveva gia' risposto ok.
	*/
	function showError(result, what) {
		if (!$overlay)
			return;
		const res = _normalizeResult(result);
		if (res.ok)
			return;
		_showError(res, what || 'Run');
		// un guasto a runtime durante la prova vale come Not OK
		if (confirming)
			_revertRunning();
	}

	// ------------------------------------------------------------ opzioni

	function _normalizeOptions(o) {
		o = o || {};
		const doc = o.document || {};
		const scripts = doc.scripts || {};
		const params = _normalizeParams(o.params);
		const flags = _normalizeFlags(o.flags);
		return {
			title: o.title || 'Code editor',
			document: {
				name: doc.name || '',
				description: doc.description || '',
				kind: _normalizeKind(doc.kind, 'user'),
				scripts: {
					init: scripts.init || '',
					onChange: scripts.onChange || '',
					process: scripts.process || ''
				},
				params: _docParams(doc.params, params),
				paramNames: _docParamNames(doc.paramNames, params),
				..._docFlags(doc, flags)
			},
			params: params,
			flags: flags,
			presets: o.presets || null,
			help: o.help || null,
			headerExtra: o.headerExtra || null,
			actions: o.actions || {},
			activeScript: SCRIPTS.indexOf(o.activeScript) >= 0 ? o.activeScript : 'process',
			labels: Object.assign({
				presets: 'presets:',
				library: 'library',
				user: 'user',
				help: 'Help',
				try: 'Try',
				ok: 'OK',
				notOk: 'Not OK',
				save: 'Save',
				saveAs: 'Save as…',
				close: 'Close'
			}, o.labels || {})
		};
	}

	// ----------------------------------------------------------------- UI

	function _build() {
		const actions = opts.actions;

		$overlay = $('<div class="code-editor-overlay"></div>');
		const modal = $('<div class="ce-modal"></div>').appendTo($overlay);

		const header = $('<div class="ce-header"></div>').appendTo(modal);
		$('<div class="ce-title"></div>').text(opts.title).appendTo(header);
		$('<input class="ce-name" spellcheck="false" placeholder="name">').appendTo(header);
		$('<span class="ce-dirty ce-hidden">*</span>').appendTo(header);
		$('<span class="ce-kind"></span>').appendTo(header);
		$('<input class="ce-desc" spellcheck="false" placeholder="comment">').appendTo(header);
		for (let f of opts.flags) {
			const label = $('<label class="ce-flag"></label>').attr('title', f.title).appendTo(header);
			$('<input type="checkbox">').attr('data-flag', f.name).appendTo(label);
			$('<span></span>').text(f.label).appendTo(label);
		}
		if (opts.headerExtra) {
			const extra = typeof opts.headerExtra == 'function' ? opts.headerExtra() : opts.headerExtra;
			if (extra)
				$(extra).addClass('ce-header-extra').appendTo(header);
		}

		const panes = $('<div class="ce-panes"></div>').appendTo(modal);
		for (let script of SCRIPTS) {
			const pane = $('<div class="ce-pane"></div>').attr('data-script', script).appendTo(panes);
			const paneHeader = $('<div class="ce-pane-header"></div>').appendTo(pane);
			$('<span class="ce-pane-title"></span>').text(PANE_TITLES[script]).appendTo(paneHeader);
			$('<span class="ce-pane-hint"></span>').appendTo(paneHeader);
			$('<div class="ce-pane-body"></div>').appendTo(pane);
			paneHeader.on('click', () => _setActive(script));
		}

		if (opts.params.length)
			_buildParams(modal);

		const output = $('<div class="ce-output ce-hidden"></div>').appendTo(modal);
		const outputHeader = $('<div class="ce-output-header"></div>').appendTo(output);
		$('<span class="ce-output-title"></span>').appendTo(outputHeader);
		$('<button class="ce-output-close" title="hide">✕</button>').appendTo(outputHeader);
		$('<pre class="ce-output-body"></pre>').appendTo(output);
		$('.ce-output-close', output).on('click', _hideOutput);

		// help on line: copre tutta la modale, si chiude col suo pulsante o con Esc
		const help = $('<div class="ce-help ce-hidden"></div>').appendTo(modal);
		const helpHeader = $('<div class="ce-help-header"></div>').appendTo(help);
		$('<span class="ce-help-title"></span>').text(opts.labels.help).appendTo(helpHeader);
		$('<button class="ce-help-close" title="Esc">✕</button>').appendTo(helpHeader);
		$('<div class="ce-help-body"><div class="content"></div></div>').appendTo(help);
		$('.ce-help-close', help).on('click', _hideHelp);

		const prompt = $('<div class="ce-prompt ce-hidden"></div>').appendTo(modal);
		$('<span class="ce-prompt-label"></span>').appendTo(prompt);
		$('<span class="ce-prompt-fields"></span>').appendTo(prompt);
		$('<button class="ce-prompt-ok"></button>').appendTo(prompt);
		$('<button class="ce-prompt-cancel">Cancel</button>').appendTo(prompt);

		const bar = $('<div class="ce-bar"></div>').appendTo(modal);
		const left = $('<div class="ce-left ce-hidden"></div>').appendTo(bar);
		$('<span class="ce-label"></span>').text(opts.labels.presets).appendTo(left);
		$('<select class="ce-preset-select"></select>').appendTo(left);
		$('<span class="ce-preset-desc"></span>').appendTo(left);

		const right = $('<div class="ce-right"></div>').appendTo(bar);
		$('<span class="ce-status"></span>').appendTo(right);
		// il pulsante resta nascosto finche' non si sa che il testo dell'help c'e' davvero
		if (opts.help)
			$('<button class="ce-help-button ce-hidden"></button>').text(opts.labels.help).attr('title', 'F1').appendTo(right);
		if (actions['try'])
			$('<button class="ce-try"></button>').text(opts.labels.try).attr('title', 'Ctrl+Enter').appendTo(right);
		// conferma del Try: compaiono al posto di Save / Save as / Close quando c'e' un'azione revert
		if (actions['try'] && actions.revert) {
			$('<button class="ce-ok ce-hidden"></button>').text(opts.labels.ok).appendTo(right);
			$('<button class="ce-notok ce-hidden"></button>').text(opts.labels.notOk).attr('title', 'Esc').appendTo(right);
		}
		if (actions.save)
			$('<button class="ce-save"></button>').text(opts.labels.save).attr('title', 'Ctrl+S').appendTo(right);
		if (actions.saveAs)
			$('<button class="ce-saveas"></button>').text(opts.labels.saveAs).appendTo(right);
		$('<button class="ce-close"></button>').text(opts.labels.close).attr('title', 'Esc').appendTo(right);

		$('.ce-help-button', $overlay).on('click', _toggleHelp);
		$('.ce-try', $overlay).on('click', _doTry);
		$('.ce-ok', $overlay).on('click', _doOk);
		$('.ce-notok', $overlay).on('click', _doNotOk);
		$('.ce-save', $overlay).on('click', _doSave);
		$('.ce-saveas', $overlay).on('click', _doSaveAs);
		$('.ce-close', $overlay).on('click', _requestClose);
		$('.ce-name, .ce-desc', $overlay).on('input', _updateDirty);
		$('.ce-flag input', $overlay).on('change', _updateDirty);
		$('.ce-preset-select', $overlay).on('change', _onPresetSelect);

		// la modale trattiene i tasti: le scorciatoie dell'app non devono scattare
		$overlay.on('keydown', _onKeyDown);

		// un click sullo sfondo vale come Close. Solo se anche il pointerdown era
		// sullo sfondo: una selezione o un trascinamento iniziati dentro la
		// modale e finiti fuori non devono chiuderla
		// con le graffe: un handler jQuery che restituisce false fa preventDefault +
		// stopPropagation, e un pointerdown annullato blocca slider e selezioni
		$overlay.on('pointerdown', e => {
			downOnOverlay = e.target === $overlay[0];
		});
		$overlay.on('click', e => {
			if (downOnOverlay && e.target === $overlay[0])
				_requestClose();
			downOnOverlay = false;
		});

		_initGeometry(modal);

		$('body').append($overlay);
	}

	// ------------------------------------------- posizione e dimensioni
	/*
		La modale nasce centrata dal CSS. Trascinando l'header la si sposta, con la
		maniglia in basso a destra la si ridimensiona: da quel momento ha left / top /
		width / height espliciti, sempre interamente dentro la finestra e mai sotto
		GEOM_MIN (sotto quella misura header e barra dei pulsanti si sformano). La
		geometria scelta resta per le aperture successive: preferenza del singolo
		browser, in localStorage.
	*/
	const GEOM_KEY = 'summer25-code-editor-geom';
	const GEOM_MIN = { w: 960, h: 420 };

	function _initGeometry(modal) {
		$('<div class="ce-resize" title="ridimensiona"></div>').appendTo(modal);
		geom = null;
		let saved = null;
		try {
			saved = JSON.parse(localStorage.getItem(GEOM_KEY));
		} catch (e) { }
		if (saved && [saved.x, saved.y, saved.w, saved.h].every(v => isFinite(v)))
			_applyGeometry(modal[0], saved);

		$('.ce-header', modal).on('pointerdown', e => {
			// i campi e i pulsanti dell'header restano usabili
			if ($(e.target).closest('input, button, select, label, textarea, .ce-header-extra').length)
				return;
			_trackPointer(e, modal[0], (g, dx, dy) => ({ x: g.x + dx, y: g.y + dy, w: g.w, h: g.h }));
		});
		$('.ce-resize', modal).on('pointerdown', e => {
			// l'angolo in alto a sinistra resta fermo: si allarga solo fin dove
			// c'e' finestra, senza spingere la modale
			_trackPointer(e, modal[0], (g, dx, dy) => ({
				x: g.x, y: g.y,
				w: Math.min(g.w + dx, window.innerWidth - g.x),
				h: Math.min(g.h + dy, window.innerHeight - g.y)
			}));
		});
		$(window).on('resize.code-editor', () => {
			if (geom)
				_applyGeometry(modal[0], geom);
		});
	}

	function _applyGeometry(el, g) {
		const vw = window.innerWidth, vh = window.innerHeight;
		const w = _clamp(g.w, Math.min(GEOM_MIN.w, vw), vw);
		const h = _clamp(g.h, Math.min(GEOM_MIN.h, vh), vh);
		geom = {
			x: _clamp(g.x, 0, vw - w),
			y: _clamp(g.y, 0, vh - h),
			w: w,
			h: h
		};
		$(el).addClass('ce-placed').css({ left: geom.x, top: geom.y, width: geom.w, height: geom.h });
	}

	function _clamp(v, min, max) {
		return Math.max(min, Math.min(max, v));
	}

	// segue il puntatore dal pointerdown al rilascio; next(start, dx, dy) da' la
	// geometria voluta a partire da quella di inizio gesto
	function _trackPointer(e, el, next) {
		if (e.button != 0)
			return;
		e.preventDefault();
		const r = el.getBoundingClientRect();
		const start = { x: r.left, y: r.top, w: r.width, h: r.height };
		const x0 = e.clientX, y0 = e.clientY;
		const target = e.currentTarget;
		target.setPointerCapture(e.pointerId);
		const move = ev => _applyGeometry(el, next(start, ev.clientX - x0, ev.clientY - y0));
		const up = () => {
			target.removeEventListener('pointermove', move);
			target.removeEventListener('pointerup', up);
			target.removeEventListener('pointercancel', up);
			try {
				localStorage.setItem(GEOM_KEY, JSON.stringify(geom));
			} catch (err) { }
		};
		target.addEventListener('pointermove', move);
		target.addEventListener('pointerup', up);
		target.addEventListener('pointercancel', up);
	}

	function _destroy() {
		for (let script of SCRIPTS) {
			if (editors[script] && editors[script].dispose)
				editors[script].dispose();
		}
		editors = {};
		if (statusTimer)
			clearTimeout(statusTimer);
		statusTimer = 0;
		$(window).off('resize.code-editor');
		$overlay.remove();
		$overlay = null;

		const result = savedAny ? _cloneDoc(JSON.parse(cleanSnapshot)) : null;
		const resolve = closeResolve;
		closeResolve = null;
		opts = null;
		if (resolve)
			resolve(result);
	}

	function _setActive(script) {
		activeScript = script;
		$('.ce-pane', $overlay).each(function () {
			const s = $(this).attr('data-script');
			$(this).toggleClass('active', s == script);
		});
		for (let s of SCRIPTS) {
			if (editors[s])
				editors[s].layout();
		}
		if (editors[script])
			editors[script].focus();
	}

	function _onKeyDown(evt) {
		const key = (evt.key || '').toLowerCase();
		if (key == 'escape') {
			evt.preventDefault();
			evt.stopPropagation();
			if (_isHelpOpen())			// esc chiude prima l'help, poi la modale
				_hideHelp();
			else if (confirming)		// in attesa di conferma esc vale come Not OK
				_doNotOk();
			else
				_requestClose();
			return;
		}
		if (key == 'f1' && helpHtml) {
			evt.preventDefault();
			evt.stopPropagation();
			_toggleHelp();
			return;
		}
		if (key == 'enter' && (evt.ctrlKey || evt.metaKey)) {
			evt.preventDefault();
			evt.stopPropagation();
			_doTry();
			return;
		}
		if (key == 's' && (evt.ctrlKey || evt.metaKey)) {
			evt.preventDefault();
			evt.stopPropagation();
			if (confirming)			// prima decidi OK / Not OK
				return;
			if (_canSave())
				_doSave();
			else
				_doSaveAs();		// preset di libreria: si puo' solo duplicare
			return;
		}
		// tutto il resto resta dentro la modale
		evt.stopPropagation();
	}

	// ------------------------------------------------------------- monaco

	function _ensureMonaco() {
		if (window.monaco && window.monaco.editor)
			return Promise.resolve();
		if (monacoPromise)
			return monacoPromise;

		monacoPromise = new Promise((resolve, reject) => {
			if (typeof require != 'function') {
				reject(new Error('AMD loader non caricato'));
				return;
			}
			// idempotente: custom-merge-edit.js puo' aver gia' configurato il loader
			require.config({ paths: { vs: MONACO_BASE + 'vs/' } });
			if (!window.MonacoEnvironment) {
				window.MonacoEnvironment = {
					getWorkerUrl: function () {
						const code = `
							self.MonacoEnvironment = { baseUrl: "${MONACO_BASE}" };
							importScripts("${MONACO_BASE}vs/base/worker/workerMain.min.js");
						`;
						return `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`;
					}
				};
			}
			require(['vs/editor/editor.main'], () => resolve(), reject);
		});
		monacoPromise.catch(() => monacoPromise = null);
		return monacoPromise;
	}

	function _createEditors() {
		for (let script of SCRIPTS) {
			const element = $(`.ce-pane[data-script="${script}"] .ce-pane-body`, $overlay)[0];
			editors[script] = _createEditor(element);
			editors[script].onChange(_updateDirty);
			// cliccare (o entrare col tab) dentro un editor lo rende attivo,
			// non solo il click sull'intestazione del pannello
			editors[script].onFocus(() => {
				if (activeScript != script)
					_setActive(script);
			});
		}
	}

	function _createEditor(element) {
		if (window.monaco && window.monaco.editor) {
			const ed = monaco.editor.create(element, {
				value: '',
				language: 'javascript',
				minimap: { enabled: false },
				scrollBeyondLastLine: false,
				automaticLayout: true,
				fontSize: 14,
				tabSize: 4,
				insertSpaces: false
			});
			return {
				getValue: () => ed.getValue(),
				setValue: v => ed.setValue(v),
				layout: () => ed.layout(),
				focus: () => ed.focus(),
				dispose: () => ed.dispose(),
				onChange: cb => ed.onDidChangeModelContent(cb),
				onFocus: cb => ed.onDidFocusEditorText(cb),
				clearMarkers: () => monaco.editor.setModelMarkers(ed.getModel(), MARKER_OWNER, []),
				markError: (line, column, message) => {
					monaco.editor.setModelMarkers(ed.getModel(), MARKER_OWNER, [{
						severity: monaco.MarkerSeverity.Error,
						message: message,
						startLineNumber: line,
						startColumn: column || 1,
						endLineNumber: line,
						endColumn: column ? column + 1 : 1000
					}]);
					ed.revealLineInCenter(line);
					ed.setPosition({ lineNumber: line, column: column || 1 });
				}
			};
		}

		// fallback: monaco non raggiungibile (CDN bloccata, offline)
		const ta = document.createElement('textarea');
		ta.className = 'ce-fallback-text';
		ta.spellcheck = false;
		element.appendChild(ta);
		return {
			getValue: () => ta.value,
			setValue: v => ta.value = v,
			layout: () => { },
			focus: () => ta.focus(),
			dispose: () => { },
			onChange: cb => ta.addEventListener('input', cb),
			onFocus: cb => ta.addEventListener('focus', cb),
			clearMarkers: () => { },
			markError: () => { }
		};
	}

	// ---------------------------------------------------------- documento

	function _cloneDoc(doc) {
		return {
			name: doc.name,
			description: doc.description,
			scripts: {
				init: doc.scripts.init,
				onChange: doc.scripts.onChange,
				process: doc.scripts.process
			},
			params: Object.assign({}, doc.params),
			paramNames: Object.assign({}, doc.paramNames),
			..._docFlags(doc, opts.flags)
		};
	}

	function _currentDoc() {
		const scripts = {};
		for (let script of SCRIPTS)
			scripts[script] = editors[script] ? editors[script].getValue() : opts.document.scripts[script];
		return {
			name: $('.ce-name', $overlay).val(),
			description: $('.ce-desc', $overlay).val(),
			kind: docKind,
			scripts: scripts,
			params: _currentParams(),
			paramNames: _currentParamLabels(),
			..._currentFlags()
		};
	}

	function _setDocument(doc) {
		$('.ce-name', $overlay).val(doc.name);
		$('.ce-desc', $overlay).val(doc.description);
		_setDocKind(doc.kind);
		for (let script of SCRIPTS) {
			if (editors[script])
				editors[script].setValue(doc.scripts[script] || '');
		}
		_setParamValues(doc.params);
		_setParamLabels(doc.paramNames);
		_setFlags(doc);
		_clearMarkers();
		_updateHints();
	}

	function _normalizeKind(kind, fallback) {
		return KINDS.indexOf(kind) >= 0 ? kind : fallback;
	}

	// --- checkbox dell'header (opts.flags) -----------------------------------

	/*
		opts.flags: array di { name, label, title }. Ogni flag e' un campo
		booleano del documento (doc[name]): lo si legge e scrive come name,
		description & co., e rientra nel confronto per l'asterisco "modificato".
	*/
	function _normalizeFlags(list) {
		if (!Array.isArray(list))
			return [];
		return list
			.filter(f => f && f.name)
			.map(f => ({ name: String(f.name), label: String(f.label || f.name), title: String(f.title || '') }));
	}

	function _docFlags(doc, flags) {
		const o = {};
		for (let f of flags || [])
			o[f.name] = !!(doc && doc[f.name]);
		return o;
	}

	function _currentFlags() {
		const o = {};
		for (let f of opts.flags)
			o[f.name] = $(`.ce-flag input[data-flag="${f.name}"]`, $overlay).prop('checked');
		return o;
	}

	function _setFlags(doc) {
		for (let f of opts.flags)
			$(`.ce-flag input[data-flag="${f.name}"]`, $overlay).prop('checked', !!(doc && doc[f.name]));
	}

	// --- banca di cursori numerici opzionale --------------------------------

	/*
		opts.params: array di { name, label, min, max, step, default, ticks[] }.
		Se assente o vuoto la modale non mostra la sezione dei cursori.
	*/
	function _normalizeParams(list) {
		if (!Array.isArray(list))
			return [];
		return list
			.filter(p => p && p.name)
			.map(p => ({
				name: String(p.name),
				label: p.label || String(p.name),
				min: isFinite(p.min) ? p.min - 0 : 0,
				max: isFinite(p.max) ? p.max - 0 : 1,
				step: isFinite(p.step) ? p.step - 0 : 0.01,
				def: isFinite(p.default) ? p.default - 0 : 0.5,
				ticks: Array.isArray(p.ticks) ? p.ticks : []
			}));
	}

	// i valori dei cursori tenuti nel documento, completati coi default per
	// quelli che il documento (un preset vecchio, per esempio) non porta
	function _docParams(values, specs) {
		const out = {};
		for (let s of specs) {
			const v = values ? Number(values[s.name]) : NaN;
			out[s.name] = isFinite(v) ? Math.min(s.max, Math.max(s.min, v)) : s.def;
		}
		return out;
	}

	function _fmtParam(v) {
		return Number(v).toFixed(2);
	}

	function _currentParams() {
		const out = {};
		for (let spec of opts.params) {
			const el = $(`.ce-param[data-param="${spec.name}"] .ce-param-slider`, $overlay)[0];
			out[spec.name] = el ? Number(el.value) : spec.def;
		}
		return out;
	}

	function _setParamValues(values) {
		for (let spec of opts.params) {
			const v = values && isFinite(Number(values[spec.name])) ? Number(values[spec.name]) : spec.def;
			const row = $(`.ce-param[data-param="${spec.name}"]`, $overlay);
			$('.ce-param-slider', row).val(v);
			$('.ce-param-value', row).text(_fmtParam(v));
		}
	}

	// i nomi dei cursori possono essere rinominati dallo scriptlet init (v.
	// _doTry piu' sotto): il documento porta con se' l'ultimo nome noto per
	// ognuno, completato coi default (spec.label) per quelli mai rinominati
	function _docParamNames(names, specs) {
		const out = {};
		for (let s of specs) {
			const v = names ? names[s.name] : null;
			out[s.name] = (typeof v == 'string' && v) ? v : s.label;
		}
		return out;
	}

	function _currentParamLabels() {
		const out = {};
		for (let spec of opts.params) {
			const text = $(`.ce-param[data-param="${spec.name}"] .ce-param-label`, $overlay).text();
			out[spec.name] = text || spec.label;
		}
		return out;
	}

	function _setParamLabels(map) {
		for (let spec of opts.params) {
			const v = map && map[spec.name];
			const name = (typeof v == 'string' && v) ? v : spec.label;
			$(`.ce-param[data-param="${spec.name}"] .ce-param-label`, $overlay).text(name).attr('title', name);
		}
	}

	// movimento di un cursore: aggiorna il numero, il pallino dirty e avvisa il
	// chiamante. Non tocca la modalita' conferma: i cursori si girano dal vivo.
	function _onParamInput(name) {
		const row = $(`.ce-param[data-param="${name}"]`, $overlay);
		$('.ce-param-value', row).text(_fmtParam($('.ce-param-slider', row).val()));
		$('.ce-dirty', $overlay).toggleClass('ce-hidden', !_isDirty());
		if (opts.actions.paramChange)
			opts.actions.paramChange(_currentDoc());
	}

	// Dopo un'interazione col puntatore su un cursore il focus resta su di lui:
	// da li' le scorciatoie (Esc, F1, Ctrl+Enter, Ctrl+S) e la digitazione
	// nell'editor non rispondono piu'. Glielo si restituisce, ma solo DOPO che il
	// browser ha finito la sequenza del click - mouseup e click, che arrivano
	// dopo pointerup, possono riportare il focus sul cursore - da qui il rinvio.
	// Con tab/frecce il pointerup non scatta, quindi il cursore tiene il focus.
	function _restoreFocus() {
		setTimeout(() => {
			if (!$overlay || !editors[activeScript])
				return;
			const el = document.activeElement;
			const stuckOnSlider = !!el && el.classList && el.classList.contains('ce-param-slider');
			const lostOutside = !el || el === document.body || !$overlay[0].contains(el);
			if (stuckOnSlider || lostOutside)
				editors[activeScript].focus();
		}, 0);
	}

	// due file di cursori sotto agli editor: label, cursore, valore corrente.
	// Le tacche sono disegnate a mano dietro al cursore (background di
	// .ce-param-ticks) cosi' si vedono uguali su ogni browser.
	function _buildParams(modal) {
		const box = $('<div class="ce-params"></div>').appendTo(modal);

		for (let spec of opts.params) {
			const row = $('<div class="ce-param"></div>').attr('data-param', spec.name).appendTo(box);
			$('<label class="ce-param-label"></label>').text(spec.label).appendTo(row);

			const track = $('<div class="ce-param-track"></div>').appendTo(row);
			const bg = _tickBackground(spec);
			if (bg)
				$('<div class="ce-param-ticks"></div>').css('background', bg).appendTo(track);

			$('<input type="range" class="ce-param-slider" spellcheck="false">')
				.attr({ min: spec.min, max: spec.max, step: spec.step })
				.appendTo(track)
				.on('input', () => _onParamInput(spec.name))
				// interazione col puntatore finita: si ridà il focus all'editor (v. _restoreFocus)
				.on('pointerup mouseup', _restoreFocus);

			$('<span class="ce-param-value"></span>').appendTo(row);
		}
	}

	// una riga verticale di 1px per ogni tick, posizionata sulla frazione
	// min..max a cui corrisponde
	function _tickBackground(spec) {
		if (!spec.ticks.length)
			return '';
		const span = (spec.max - spec.min) || 1;
		return spec.ticks
			.map(t => {
				const pct = Math.min(100, Math.max(0, ((t - spec.min) / span) * 100));
				return `linear-gradient(#90a4ae, #90a4ae) ${pct}% 0 / 1px 100% no-repeat`;
			})
			.join(', ');
	}

	/*
		La provenienza decide chi puo' sovrascrivere: un preset di libreria si puo'
		usare e modificare, ma non risalvare al suo posto - solo Save as.
	*/
	function _setDocKind(kind) {
		docKind = _normalizeKind(kind, 'user');
		$('.ce-kind', $overlay).text(opts.labels[docKind]).attr('class', `ce-kind ce-kind-${docKind}`);
		_updateSaveEnabled();
	}

	function _canSave() {
		return !!opts.actions.save && docKind != 'library';
	}

	function _updateSaveEnabled() {
		$('.ce-save', $overlay)
			.prop('disabled', busy || !_canSave())
			.attr('title', docKind == 'library'
				? `${opts.labels.library}: usa ${opts.labels.saveAs}`
				: 'Ctrl+S');
	}

	function _markClean() {
		cleanSnapshot = JSON.stringify(_currentDoc());
		_updateDirty();
	}

	function _isDirty() {
		return JSON.stringify(_currentDoc()) != cleanSnapshot;
	}

	function _updateDirty() {
		$('.ce-dirty', $overlay).toggleClass('ce-hidden', !_isDirty());
		_updateHints();
		// se il testo cambia mentre si aspetta OK / Not OK, il codice in prova non
		// corrisponde piu': si torna alla barra normale e si ritenta
		if (confirming)
			_exitConfirmMode();
	}

	// il numero di righe accanto al titolo dice cosa c'e' nei pannelli richiusi
	function _updateHints() {
		for (let script of SCRIPTS) {
			const text = editors[script] ? editors[script].getValue() : '';
			const lines = text.trim() ? text.split('\n').length : 0;
			$(`.ce-pane[data-script="${script}"] .ce-pane-hint`, $overlay)
				.text(lines ? `${lines} lines` : 'empty');
		}
	}

	// ------------------------------------------------------------- preset

	// i contenuti iniettati (preset, help) possono essere un valore, una promise
	// o una funzione che li produce, anche async
	async function _resolveInjected(value, what) {
		try {
			if (typeof value == 'function')
				value = value();
			return await value;
		}
		catch (e) {
			log(`errore nel caricamento di ${what}`, e);
			return null;
		}
	}

	async function _fetchPresets(url) {
		try {
			const res = await fetch(url);
			if (!res.ok)
				throw new Error(`${res.status} ${res.statusText}`);
			return await res.json();
		}
		catch (e) {
			log(`libreria dei preset non letta da ${url}`, e);
			return null;
		}
	}

	function _asPresetList(list, kind) {
		if (!Array.isArray(list))
			return [];
		return list
			.filter(p => p && p.scripts)
			.map(p => ({
				name: p.name || '',
				description: p.description || '',
				kind: _normalizeKind(p.kind, kind),
				scripts: p.scripts,
				params: p.params || null,
				..._docFlags(p, opts.flags)
			}));
	}

	/*
		presets accetta due forme:
		  - un array (o funzione/promise che lo produce): i singoli preset possono
		    dichiarare kind, altrimenti valgono come libreria
		  - { libraryUrl, library, user }: libraryUrl viene letto via fetch come json,
		    library e user sono array/funzioni/promise. Solo la categoria user si
		    puo' sovrascrivere con Save.
	*/
	async function _loadPresets() {
		const p = opts.presets;
		if (!p)
			return { library: [], user: [] };

		if (Array.isArray(p) || typeof p == 'function' || typeof p.then == 'function') {
			const list = _asPresetList(await _resolveInjected(p, 'preset'), 'library');
			return {
				library: list.filter(x => x.kind == 'library'),
				user: list.filter(x => x.kind == 'user')
			};
		}

		const [fetched, injected, user] = await Promise.all([
			p.libraryUrl ? _fetchPresets(p.libraryUrl) : null,
			_resolveInjected(p.library, 'preset di libreria'),
			_loadUserPresets()
		]);

		return {
			library: _asPresetList(fetched, 'library').concat(_asPresetList(injected, 'library')),
			user: user
		};
	}

	async function _loadUserPresets() {
		const p = opts.presets;
		if (!p || Array.isArray(p) || typeof p == 'function' || typeof p.then == 'function')
			return presets.user;
		return _asPresetList(await _resolveInjected(p.user, 'preset utente'), 'user');
	}

	// la libreria dell'utente cambia sotto i piedi a ogni salvataggio
	async function _refreshUserPresets() {
		presets.user = await _loadUserPresets();
		if ($overlay)
			_fillPresets();
	}

	function _fillPresets() {
		const select = $('.ce-preset-select', $overlay);
		const selected = select.val();

		select.empty().append('<option value="">—</option>');
		for (let kind of KINDS) {
			if (!presets[kind].length)
				continue;
			const group = $('<optgroup></optgroup>').attr('label', opts.labels[kind]).appendTo(select);
			presets[kind].forEach((p, i) => {
				$('<option></option>')
					.attr('value', `${kind}:${i}`)
					.text(p.name || `${kind} ${i + 1}`)
					.appendTo(group);
			});
		}

		if (selected)
			select.val(selected);
		$('.ce-left', $overlay).toggleClass('ce-hidden', !presets.library.length && !presets.user.length);
	}

	async function _onPresetSelect() {
		const select = $('.ce-preset-select', $overlay);
		const value = String(select.val() || '');
		if (!value) {
			$('.ce-preset-desc', $overlay).text('');
			return;
		}

		const [kind, index] = value.split(':');
		const preset = (presets[kind] || [])[index - 0];
		if (!preset)
			return;

		if (_isDirty()) {
			const ok = await _askInline({
				label: `Discard unsaved changes and load "${preset.name}"?`,
				okText: 'Discard'
			});
			if (!ok) {
				select.val('');
				return;
			}
		}

		const scripts = preset.scripts || {};
		_setDocument({
			name: preset.name || '',
			description: preset.description || '',
			kind: preset.kind,
			scripts: {
				init: scripts.init || '',
				onChange: scripts.onChange || '',
				process: scripts.process || ''
			},
			params: preset.params || {},
			paramNames: preset.paramNames || {},
			..._docFlags(preset, opts.flags)
		});
		$('.ce-preset-desc', $overlay).text(preset.description || '');
		_hideOutput();
		_updateDirty();
	}

	// --------------------------------------------------------- help on line

	async function _loadHelp() {
		if (!opts.help)
			return '';
		const html = await _resolveInjected(opts.help, 'help');
		return html ? String(html) : '';
	}

	/*
		L'html iniettato adotta lo stile di data/help/help.css, che e' tutto agganciato
		a .paper: se il contenuto non ne porta gia' uno, lo si incapsula.
	*/
	function _fillHelp() {
		if (!helpHtml)
			return;
		const content = $('.ce-help-body .content', $overlay).html(helpHtml);
		if (!$('.paper', content).length)
			content.wrapInner('<div class="paper"></div>');
		$('.ce-help-button', $overlay).removeClass('ce-hidden');
	}

	function _isHelpOpen() {
		return !!$overlay && !$('.ce-help', $overlay).hasClass('ce-hidden');
	}

	function _showHelp() {
		if (!helpHtml)
			return;
		$('.ce-help', $overlay).removeClass('ce-hidden');
		$('.ce-help-body', $overlay).scrollTop(0);
		$('.ce-help-close', $overlay).trigger('focus');
	}

	function _hideHelp() {
		$('.ce-help', $overlay).addClass('ce-hidden');
		if (editors[activeScript])
			editors[activeScript].focus();
	}

	function _toggleHelp() {
		if (_isHelpOpen())
			_hideHelp();
		else
			_showHelp();
	}

	// ------------------------------------------------------------- azioni

	/*
		Il Try, quando il chiamante fornisce anche un'azione revert, e' transazionale:
		se va a buon fine la barra passa a OK / Not OK e il codice gira "in prova"
		finche' l'utente non lo conferma. OK chiama commit (se c'e'); Not OK - e ogni
		errore, sia del Try stesso sia a runtime - chiama revert, che deve rimettere in
		onda il codice precedente rifacendo girare init e onChange.
	*/
	function _confirmable() {
		return !!(opts.actions['try'] && opts.actions.revert);
	}

	function _enterConfirmMode() {
		confirming = true;
		$('.ce-save, .ce-saveas, .ce-close', $overlay).addClass('ce-hidden');
		$('.ce-ok, .ce-notok', $overlay).removeClass('ce-hidden');
		$('.ce-preset-select', $overlay).prop('disabled', true);
		$('.ce-notok', $overlay).trigger('focus');
	}

	function _exitConfirmMode() {
		confirming = false;
		$('.ce-ok, .ce-notok', $overlay).addClass('ce-hidden');
		$('.ce-save, .ce-saveas, .ce-close', $overlay).removeClass('ce-hidden');
		$('.ce-preset-select', $overlay).prop('disabled', false);
		_updateSaveEnabled();
		if (editors[activeScript])
			editors[activeScript].focus();
	}

	async function _doTry() {
		const action = opts.actions['try'];
		if (!action || busy)
			return;
		_clearMarkers();
		_hideOutput();
		const res = await _runAction(action, [_currentDoc()], opts.labels.try);
		if (!$overlay)
			return;
		// init puo' aver rinominato p1..p8: se l'azione lo riporta, la modale
		// aggiorna subito le label dei cursori
		if (res.ok && res.paramNames)
			_setParamLabels(res.paramNames);
		if (!_confirmable())
			return;
		if (res.ok)
			_enterConfirmMode();
		else
			// un errore nel Try vale come Not OK: ripristina il codice precedente
			await _revertRunning();
	}

	async function _doOk() {
		if (busy || !confirming)
			return;
		if (opts.actions.commit)
			await _runAction(opts.actions.commit, [_currentDoc()], opts.labels.ok, true);
		if (!$overlay)
			return;
		_exitConfirmMode();
		_flashStatus(`${opts.labels.try} ${opts.labels.ok}`);
	}

	async function _doNotOk() {
		if (busy || !confirming)
			return;
		_clearMarkers();
		_hideOutput();
		await _revertRunning();
	}

	// chiama l'azione revert e, comunque sia andata, esce dalla modalita' conferma
	async function _revertRunning() {
		if (opts.actions.revert)
			await _runAction(opts.actions.revert, [], opts.labels.notOk, true);
		if ($overlay && confirming)
			_exitConfirmMode();
	}

	// il commento e' sempre rivedibile un attimo prima di salvare
	function _commentField() {
		return {
			name: 'description',
			placeholder: 'comment',
			value: $('.ce-desc', $overlay).val() || '',
			wide: true
		};
	}

	async function _doSave() {
		const action = opts.actions.save;
		if (!action || busy || confirming || !_canSave())
			return;
		if (!String($('.ce-name', $overlay).val()).trim()) {
			await _doSaveAs();
			return;
		}

		const answer = await _askInline({
			label: `${opts.labels.save}:`,
			okText: opts.labels.save,
			fields: [_commentField()]
		});
		if (!answer)
			return;

		$('.ce-desc', $overlay).val(answer.description);
		const res = await _runAction(action, [_currentDoc()], opts.labels.save);
		if (res.ok) {
			_setDocKind('user');
			_markClean();
			await _refreshUserPresets();
		}
	}

	async function _doSaveAs() {
		const action = opts.actions.saveAs || opts.actions.save;
		if (!action || busy || confirming)
			return;

		const answer = await _askInline({
			label: `${opts.labels.saveAs}`,
			okText: opts.labels.save,
			fields: [
				{ name: 'name', placeholder: 'name', value: $('.ce-name', $overlay).val() || '' },
				_commentField()
			]
		});
		if (!answer)
			return;
		const newName = String(answer.name).trim();
		if (!newName)
			return;

		$('.ce-name', $overlay).val(newName);
		$('.ce-desc', $overlay).val(answer.description);
		// quello che l'utente salva col proprio nome diventa roba sua
		const previousKind = docKind;
		_setDocKind('user');

		const doc = _currentDoc();
		const args = opts.actions.saveAs ? [doc, newName] : [doc];
		const res = await _runAction(action, args, opts.labels.saveAs);
		if (res.ok) {
			_markClean();
			await _refreshUserPresets();
		}
		else
			_setDocKind(previousKind);
	}

	async function _requestClose() {
		if (busy || confirming)		// prima decidi OK / Not OK
			return;

		const action = opts.actions.close;
		if (action) {
			const res = await _runAction(action, [_currentDoc(), { dirty: _isDirty() }], opts.labels.close, true);
			if (!res.ok)
				return;
		}
		else if (_isDirty()) {
			const ok = await _askInline({ label: 'Discard unsaved changes?', okText: 'Discard' });
			if (!ok)
				return;
		}
		_destroy();
	}

	async function _runAction(fn, args, what, quiet) {
		_setBusy(true, `${what}…`);
		let res;
		try {
			res = _normalizeResult(await fn.apply(null, args));
		}
		catch (e) {
			res = _normalizeResult(e);
		}
		_setBusy(false, '');

		if (!$overlay)			// la modale e' sparita mentre l'azione girava
			return res;

		if (res.ok) {
			if (res.warning)
				_setStatus(`${what} OK - ${res.warning}`, 'warn');
			else if (!quiet)
				_flashStatus(`${what} OK`);
		}
		else
			_showError(res, what);

		return res;
	}

	function _normalizeResult(res) {
		if (res === undefined || res === null || res === true)
			return { ok: true };
		if (res === false)
			return { ok: false, message: 'operation failed' };
		if (typeof res == 'string')
			return { ok: false, message: res };
		if (res instanceof Error)
			return { ok: false, message: res.stack || res.message || String(res) };
		if (typeof res == 'object') {
			const message = res.message || res.error || '';
			if (res.ok === true)
				return { ok: true, paramNames: res.paramNames, warning: res.warning ? String(res.warning) : undefined };
			if (res.ok === false || message) {
				return {
					ok: false,
					message: String(message || 'operation failed'),
					script: res.script,
					line: res.line,
					column: res.column
				};
			}
		}
		return { ok: true };
	}

	function _setBusy(value, statusText) {
		busy = value;
		if (!$overlay)
			return;
		$('.ce-modal', $overlay).toggleClass('ce-busy', value);
		$('.ce-right button', $overlay).prop('disabled', value);
		_updateSaveEnabled();			// Save ha una regola sua
		if (statusText !== undefined)
			_setStatus(statusText, '');
	}

	function _setStatus(text, kind) {
		if (statusTimer) {
			clearTimeout(statusTimer);
			statusTimer = 0;
		}
		$('.ce-status', $overlay).text(text).attr('class', 'ce-status ' + (kind || ''));
	}

	function _flashStatus(text) {
		_setStatus(text, 'ok');
		statusTimer = setTimeout(() => {
			statusTimer = 0;
			if ($overlay)
				_setStatus('', '');
		}, 2500);
	}

	// ----------------------------------------------- output e marcatura errori

	function _showError(res, what) {
		let { script, line, column, message } = res;

		_hideHelp();			// l'errore va visto

		if (!line) {
			const found = _findPosition(message);
			if (found) {
				line = found.line;
				column = found.column;
				script = script || found.script;
			}
		}
		script = _canonicalScript(script);

		if (script && line && editors[script]) {
			_setActive(script);
			editors[script].markError(line, column, message.split('\n')[0]);
		}

		$('.ce-output-title', $overlay).text(`${what} failed` + (script ? ` — ${PANE_TITLES[script]}` : ''));
		$('.ce-output-body', $overlay).text(message);
		$('.ce-output', $overlay).removeClass('ce-hidden');
		_setStatus('error', 'error');
	}

	function _hideOutput() {
		if ($overlay)
			$('.ce-output', $overlay).addClass('ce-hidden');
	}

	function _clearMarkers() {
		for (let script of SCRIPTS) {
			if (editors[script])
				editors[script].clearMarkers();
		}
	}

	function _canonicalScript(name) {
		if (!name)
			return null;
		const lower = String(name).toLowerCase();
		return SCRIPTS.find(s => s.toLowerCase() == lower) || null;
	}

	// prova a dedurre scriptlet/riga/colonna dal testo dell'errore, quando l'azione
	// non li ha forniti in forma strutturata
	function _findPosition(text) {
		if (!text)
			return null;

		let m = /\b(init|onchange|process)\b[^\n]{0,40}?\b(?:line|riga)\s*[:#]?\s*(\d+)(?:\s*[:,]\s*(?:col(?:umn)?|colonna)?\s*(\d+))?/i.exec(text);
		if (m)
			return { script: _canonicalScript(m[1]), line: m[2] - 0, column: m[3] ? m[3] - 0 : 0 };

		m = /\b(?:line|riga)\s*[:#]?\s*(\d+)(?:\s*[:,]\s*(?:col(?:umn)?|colonna)?\s*(\d+))?/i.exec(text);
		if (m)
			return { script: null, line: m[1] - 0, column: m[2] ? m[2] - 0 : 0 };

		m = /<anonymous>:(\d+):(\d+)/.exec(text);
		if (m)
			return { script: null, line: m[1] - 0, column: m[2] - 0 };

		return null;
	}

	// ------------------------------------- richieste inline (niente modale su modale)

	/*
		Mostra la barra gialla in fondo alla modale e ritorna una promise.
		  senza fields  -> sola conferma, risolve true / false
		  con fields    -> un input per campo, risolve { <name>: <valore> } o null
	*/
	function _askInline(config) {
		return new Promise(resolve => {
			const prompt = $('.ce-prompt', $overlay);
			const fieldBox = $('.ce-prompt-fields', prompt);
			const fields = config.fields || [];

			// una richiesta alla volta: l'ultima soppianta le precedenti
			$('.ce-prompt-ok, .ce-prompt-cancel', prompt).off('click');
			fieldBox.empty();

			$('.ce-prompt-label', prompt).text(config.label || '');
			$('.ce-prompt-ok', prompt).text(config.okText || 'OK');

			for (let field of fields) {
				$('<input class="ce-prompt-input" spellcheck="false">')
					.toggleClass('wide', !!field.wide)
					.attr('data-field', field.name)
					.attr('placeholder', field.placeholder || field.name)
					.val(field.value || '')
					.appendTo(fieldBox);
			}
			prompt.removeClass('ce-hidden');

			function values() {
				const out = {};
				$('input', fieldBox).each(function () {
					out[$(this).attr('data-field')] = $(this).val();
				});
				return out;
			}

			function done(value) {
				prompt.addClass('ce-hidden');
				$('.ce-prompt-ok, .ce-prompt-cancel', prompt).off('click');
				fieldBox.empty();
				resolve(value);
			}

			$('.ce-prompt-ok', prompt).on('click', () => done(fields.length ? values() : true));
			$('.ce-prompt-cancel', prompt).on('click', () => done(fields.length ? null : false));
			$('input', fieldBox).on('keydown', evt => {
				const key = (evt.key || '').toLowerCase();
				if (key == 'enter') {
					evt.preventDefault();
					evt.stopPropagation();
					done(values());
				}
				else if (key == 'escape') {
					evt.preventDefault();
					evt.stopPropagation();		// esc chiude la richiesta, non la modale
					done(null);
				}
			});

			if (fields.length)
				$('input', fieldBox).first().trigger('focus').trigger('select');
			else
				$('.ce-prompt-ok', prompt).trigger('focus');
		});
	}

	return {
		open,
		close,
		isOpen,
		getDocument,
		showError
	};
})();

function openEditor(options) {
	return codeEditor.open(options);
}
