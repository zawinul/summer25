// app-shell.js
//
// index.html e' vuoto: questo script capisce la "situazione" (desktop,
// mobile, ...) e carica di conseguenza contenuti HTML, stile e script dalla
// cartella situations/<nome>. Ogni situazione riusa lo stesso model/audio
// engine (main.js, mousepad.js, ...); cambia solo la view.
//
// La situazione puo' essere forzata con ?view=<nome> nella query string;
// altrimenti viene indovinata da larghezza schermo + tipo di puntatore.

(function () {

	// Il model/audio engine (main.js, mousepad.js, ...) e il DOM di base sono
	// ancora condivisi fra le situazioni: non esiste ancora un vero split
	// model/view. Ogni situazione aggiunge solo il proprio stile (e,
	// eventualmente, un piccolo script "view") sopra questa base comune.
	const BASE_SCRIPTS = [
		'https://code.jquery.com/jquery-3.6.0.min.js',
		'https://cdnjs.cloudflare.com/ajax/libs/js-yaml/4.1.0/js-yaml.min.js',
		'fft.js',
		'common.js',
		'model.js',
		'view.js',
		'param-store.js',
		'midi-model.js',
		'midi-view.js',
		'audio-devices.js',
		'audio-in.js',
		'source-view.js',
		'custom-merge-edit.js',
		'spectral-view.js',
		'code-editor.js',
		'custom-effect-edit.js',
		'pad-model.js',
		'pad-view.js',
		'record.js',
		'reverb.js',
		'https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.29.1/min/vs/loader.min.js'
	];

	const SITUATIONS = {
		desktop: {
			html: 'situations/desktop/view.html',
			css: [
				'tokens.css',
				'situations/desktop/style.css',
				'data/help/help.css'
			],
			scripts: BASE_SCRIPTS
		},
		mobile: {
			// stesso DOM del desktop: lo style della situazione lo riduce a
			// drag pad + pausa + volume; mobile.js aggiunge la lista preset.
			html: 'situations/desktop/view.html',
			css: [
				'tokens.css',
				'situations/desktop/style.css',
				'situations/mobile/style.css',
				'data/help/help.css'
			],
			scripts: [...BASE_SCRIPTS, 'situations/mobile/mobile.js']
		}
	};

	const MOBILE_MAX_WIDTH = 700;

	// url di un file dell'app con la versione (APP_VERSION, v. index.html): gli
	// script caricati dinamicamente il browser li prende dalla cache anche con
	// Ctrl+F5. Quelli dei CDN hanno gia' la versione nel percorso
	window.assetUrl = function (path) {
		return /^https?:/.test(path) ? path : path + '?v=' + window.APP_VERSION;
	};

	function log() {
		let pars = ['shell'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	function detectSituation() {
		let forced = new URLSearchParams(window.location.search).get('view');
		if (forced) {
			if (SITUATIONS[forced])
				return forced;
			log(`situazione "${forced}" sconosciuta, ignoro il parametro`);
		}
		let coarsePointer = window.matchMedia('(pointer: coarse)').matches;
		let narrowScreen = window.innerWidth <= MOBILE_MAX_WIDTH;
		let guessed = (coarsePointer && narrowScreen) ? 'mobile' : 'desktop';
		return SITUATIONS[guessed] ? guessed : 'desktop';
	}

	function loadCss(hrefs) {
		for (let href of hrefs) {
			let link = document.createElement('link');
			link.rel = 'stylesheet';
			link.href = window.assetUrl(href);
			document.head.appendChild(link);
		}
	}

	// carica gli script in ordine: async=false su script creati
	// dinamicamente forza l'esecuzione nell'ordine di inserimento pur
	// permettendo il fetch in parallelo.
	function loadScripts(srcs) {
		return new Promise(resolve => {
			let remaining = srcs.length;
			if (remaining === 0) {
				resolve();
				return;
			}
			for (let src of srcs) {
				let script = document.createElement('script');
				script.src = window.assetUrl(src);
				script.async = false;
				script.onload = script.onerror = function (evt) {
					if (evt.type == 'error')
						console.error('shell: errore caricando', src);
					remaining--;
					if (remaining === 0)
						resolve();
				};
				document.body.appendChild(script);
			}
		});
	}

	async function boot() {
		let name = detectSituation();
		let situation = SITUATIONS[name];
		log(`situazione: ${name}`);
		window.APP_SITUATION = name;
		document.body.classList.add(name);

		// diagnostica: ?noeffect / ?nomerge escludono di netto il rispettivo
		// sistema custom (compilazione new Function inclusa), sostituendolo col
		// pan/mix cablato nel codice - per isolare se lo scripting e' la causa
		// di un problema di prestazioni invece di limitarsi a disattivarne uno
		// script alla volta dall'interfaccia
		const params = new URLSearchParams(window.location.search);
		window.APP_NO_EFFECT = params.has('noeffect');
		window.APP_NO_MERGE = params.has('nomerge');
		if (window.APP_NO_EFFECT)
			log('diagnostica: custom effect escluso (?noeffect)');
		if (window.APP_NO_MERGE)
			log('diagnostica: custom merge escluso (?nomerge)');
		// diagnostica ?latency=<secondi>|playback|interactive: latencyHint
		// dell'AudioContext. Di default il browser sceglie il percorso a bassa
		// latenza: sui telefoni sono buffer da pochi millisecondi (v. a.base_ms nel
		// pannello), che il sistema deve riempire senza mai mancare un colpo - e un
		// solo colpo mancato e' un click. Su mobile il default dell'app e' 100ms
		// (v. initAudio in model.js), qui si ritara: 'interactive' torna al
		// comportamento del dispositivo, 'playback' chiede il buffer piu' grande
		// possibile (senza click, ma il pad diventa inservibile)
		const lat = params.get('latency');
		window.APP_LATENCY_HINT = lat && (isFinite(parseFloat(lat)) ? parseFloat(lat) : lat) || 0;
		if (window.APP_LATENCY_HINT)
			log('diagnostica: latencyHint = ' + window.APP_LATENCY_HINT + ' (?latency)');
		// diagnostica ?queue=<n>: frame di scorta nella coda del worklet. Ogni
		// frame e' un hop di latenza in piu' fra pad e suono (~21ms a 48kHz) e un
		// frame in meno di tolleranza sui ritardi del worker: serve a cercare a
		// orecchio il minimo che non fa glitch
		const q = parseInt(params.get('queue'), 10);
		window.APP_FRAME_QUEUE = isFinite(q) && q >= 0 ? q : 0;
		if (window.APP_FRAME_QUEUE)
			log('diagnostica: coda frame forzata a ' + window.APP_FRAME_QUEUE + ' (?queue)');
		// esperimenti ?fftsize=<n>: dimensione della FFT, potenza di 2 fra 256 e
		// 32768. Si legge solo qui, prima di caricare model.js, che ne fa la
		// costante fftSize per tutta la sessione (worker e worklet la ricevono
		// con l'init): non si puo' cambiare senza ricaricare la pagina
		const fs = parseInt(params.get('fftsize'), 10);
		window.APP_FFT_SIZE = fs >= 256 && fs <= 32768 && (fs & (fs - 1)) == 0 ? fs : 0;
		if (window.APP_FFT_SIZE)
			log('esperimento: fftSize = ' + window.APP_FFT_SIZE + ' (?fftsize)');
		else if (params.has('fftsize'))
			log('?fftsize ignorato: serve una potenza di 2 fra 256 e 32768');

		// ?norecord disattiva il modulo di registrazione (worklet incluso) e
		// la sua finestrella: la situazione "mobile" lo implica sempre
		window.APP_NO_RECORD = params.has('norecord') || name == 'mobile';
		if (window.APP_NO_RECORD)
			document.body.classList.add('no-record');
		if (params.has('norecord'))
			log('diagnostica: recorder escluso (?norecord)');

		// ?nomidi esclude il MIDI per la sessione (v. MIDI.md, sez. 7.3): niente
		// requestMIDIAccess, quindi niente prompt di permesso ne' porta occupata,
		// e il MIDI non si puo' accendere. Implicito su mobile
		window.APP_NO_MIDI = params.has('nomidi') || name == 'mobile';
		if (window.APP_NO_MIDI)
			document.body.classList.add('no-midi');
		if (params.has('nomidi'))
			log('diagnostica: MIDI escluso (?nomidi)');

		let html = await fetch(window.assetUrl(situation.html)).then(r => r.text());
		document.body.insertAdjacentHTML('beforeend', html);

		loadCss(situation.css);
		await loadScripts(situation.scripts);

		if (window.mainInit)
			window.mainInit();
		else
			console.error('shell: mainInit non trovato dopo il caricamento degli script');
	}

	boot();

})();
