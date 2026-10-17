//"use strict";
//
// midi-model — controllo MIDI in ingresso (v. MIDI.md). Solo main thread: Web
// MIDI non esiste ne' nei worker ne' nei worklet, quindi tutto passa di qui e
// arriva a worker/worklet via postMessage.
//
// Fa quattro cose:
//   1. apre e rilascia la porta secondo il modo (off / auto / on) e il bisogno
//      di MIDI del preset in onda (serveMidi = preset || effetto || merge),
//      senza mai chiamare requestMIDIAccess finche' il MIDI non serve;
//   2. tiene lo stato MIDI per gli script custom (note, cc, pitch bend, ...) e
//      lo spedisce, coalescato, all'effetto (worklet) e al merge (worker);
//   3. applica la mappatura controllo -> parametro (paramStore, o il target del
//      pad per targetx/targety);
//   4. learn: il prossimo CC / pitch bend ricevuto diventa la sorgente di una riga.
//
// Mappatura, modo, porta e canale sono dati della macchina, non del suono:
// stanno nel localStorage (SETTINGS_KEY), mai nei preset. Il preset salva solo
// se usa il MIDI (useMidi, v. model.js saveBytes/restoreDataV2).

midiModel = (function () {

	function log() {
		let pars = ['midi'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	const SETTINGS_KEY = 'summer25-midi';
	const MODES = ['off', 'auto', 'on'];
	// attesa prima di rilasciare la porta quando non serve piu': passando da un
	// preset MIDI a un altro non la si chiude e riapre in mezzo
	const RELEASE_DELAY = 3000;
	// coalescing dello stato verso worker e worklet: un knob girato veloce manda
	// 50-100 CC/s e ogni spedizione fa girare onChange. Timer e non rAF: col tab
	// in background (guidato da Reaper) rAF si ferma
	const FLUSH_INTERVAL = 8;
	// tetto degli eventi accumulati fra due spedizioni, contro i flood
	const MAX_EVENTS = 64;
	const LEARN_TIMEOUT = 5000;
	// messaggi dalla stessa sorgente prima che il learn la accetti: un knob che
	// trema o un DAW che manda automazione di continuo non vincono al primo colpo
	const LEARN_MIN_MESSAGES = 2;
	// soft takeover: il knob aggancia il parametro quando ci passa sopra, o ci
	// arriva entro questa frazione del range
	const PICKUP_TOLERANCE = .02;

	const noMidi = !!window.APP_NO_MIDI;

	// ------------------------------------------------------------ mappatura

	function _row(type, number, target) {
		return {
			source: { type, number, channel: null, mode: type == 'pitchbend' ? 'abs14' : 'abs7' },
			target,
			min: null,			// null = il min/max del controllo [par]
			max: null,
			invert: false,
			pickup: false
		};
	}

	// mappatura standard (MIDI.md sez. 5.3): convenzioni GM per il DAW, joystick
	// dell'MPK mini sul target del pad, e gli 8 knob (CC 70..77 col program di
	// fabbrica) sui p1..p4 del merge e dell'effetto - e' lo script del preset a
	// decidere cosa significano
	const STANDARD_MAPPING = [
		_row('cc', 7, 'amp'),
		_row('cc', 10, 'pan'),
		_row('cc', 91, 'revsend'),
		_row('cc', 1, 'targety'),
		_row('pitchbend', 0, 'targetx'),
		_row('cc', 70, 'merge.p1'),
		_row('cc', 71, 'merge.p2'),
		_row('cc', 72, 'merge.p3'),
		_row('cc', 73, 'merge.p4'),
		_row('cc', 74, 'effect.p1'),
		_row('cc', 75, 'effect.p2'),
		_row('cc', 76, 'effect.p3'),
		_row('cc', 77, 'effect.p4'),
	];

	function _num(v, fallback) {
		if (v === null || v === undefined || v === '')
			return fallback;
		v = Number(v);
		return isFinite(v) ? v : fallback;
	}

	function _normalizeRow(r) {
		r = r || {};
		const s = r.source || {};
		const type = s.type == 'pitchbend' ? 'pitchbend' : 'cc';
		const channel = _num(s.channel, null);
		return {
			source: {
				type,
				number: type == 'cc' ? Math.min(127, Math.max(0, _num(s.number, 0) | 0)) : 0,
				channel: channel >= 1 && channel <= 16 ? channel : null,
				mode: type == 'pitchbend' ? 'abs14' : 'abs7'
			},
			target: String(r.target || ''),
			min: _num(r.min, null),
			max: _num(r.max, null),
			invert: !!r.invert,
			pickup: !!r.pickup
		};
	}

	function _cloneMapping(list) {
		return list.map(_normalizeRow);
	}

	// ------------------------------------------------------------ dati locali

	function _defaultSettings() {
		return { mode: 'auto', port: '', channel: 0, mapping: null };
	}

	function _loadSettings() {
		const s = _defaultSettings();
		try {
			const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY));
			if (saved) {
				if (MODES.indexOf(saved.mode) >= 0)
					s.mode = saved.mode;
				s.port = String(saved.port || '');
				const ch = _num(saved.channel, 0) | 0;
				s.channel = ch >= 1 && ch <= 16 ? ch : 0;
				if (Array.isArray(saved.mapping))
					s.mapping = _cloneMapping(saved.mapping);
			}
		}
		catch (e) {
			log('impostazioni MIDI illeggibili, uso i default', e);
		}
		return s;
	}

	function _saveSettings() {
		try {
			localStorage.setItem(SETTINGS_KEY, JSON.stringify({
				mode: settings.mode,
				port: settings.port,
				channel: settings.channel,
				// la standard non si salva: cosi' un suo ritocco nel codice arriva a
				// chi non l'ha mai modificata
				mapping: isStandardMapping() ? null : mapping
			}));
		}
		catch (e) {
			log('impostazioni MIDI non salvate', e);
		}
	}

	let settings = _loadSettings();
	let mapping = _cloneMapping(settings.mapping || STANDARD_MAPPING);

	// ------------------------------------------------------------ stato

	// stato per gli script (MIDI.md sez. 6.1): velocity e CC grezzi 0..127,
	// pitchBend -1..1, pressure 0..1. Arriva agli scriptlet come variabile midi
	const state = {
		enabled: false,
		notes: new Uint8Array(128),
		cc: new Uint8Array(128),
		program: 0,
		pitchBend: 0,
		pressure: 0,
		activeCount: 0,
		lastNote: -1
	};
	// messaggi arrivati dopo l'ultima spedizione (sez. 6.3): senza, un colpo di
	// pad (on + off in 20ms) che cade fra due spedizioni non si vedrebbe mai
	let events = [];

	let access = null;				// MIDIAccess, null finche' il MIDI non serve
	let accessPromise = null;
	let accessError = '';
	let input = null;				// porta aperta, null se nessuna
	let openError = '';
	let releaseTimer = 0;
	let syncing = false;
	let resyncPending = false;

	// chi ha bisogno del MIDI: il preset (useMidi del .s25), l'effetto e il merge
	// in onda (useMidi del loro documento)
	const needs = { preset: false, effect: false, merge: false };

	let stateDirty = false;
	let flushTimer = 0;

	let listeners = [];

	// pickup (per indice di riga): agganciata, ultimo valore arrivato dal knob,
	// ultimo valore mandato al parametro
	let caught = [];
	let lastIncoming = [];
	let lastSent = [];

	let learn = null;				// { index, counts, timer }

	function subscribe(fn) {
		listeners.push(fn);
	}

	function _notify(what, data) {
		for (let fn of listeners) {
			try {
				fn(what, data);
			}
			catch (e) {
				console.error(e);
			}
		}
	}

	// ------------------------------------------------------------ porta

	function serveMidi() {
		return needs.preset || needs.effect || needs.merge;
	}

	function _wantOpen() {
		if (noMidi)
			return false;
		return settings.mode == 'on' || (settings.mode == 'auto' && serveMidi());
	}

	async function _ensureAccess() {
		if (access)
			return true;
		if (!navigator.requestMIDIAccess) {
			accessError = window.isSecureContext
				? 'Web MIDI not supported by this browser'
				: 'Web MIDI needs https or localhost';
			return false;
		}
		if (!accessPromise)
			accessPromise = navigator.requestMIDIAccess({ sysex: false });
		try {
			access = await accessPromise;
		}
		catch (e) {
			accessPromise = null;
			accessError = 'MIDI permission denied (' + (e.message || e.name) + ')';
			return false;
		}
		accessError = '';
		access.onstatechange = _onStateChange;
		_notify('ports');
		return true;
	}

	function _findPort() {
		const ports = Array.from(access.inputs.values());
		// primo avvio: nessuna porta scelta, si prende la prima che c'e'
		if (!settings.port && ports.length) {
			settings.port = ports[0].name;
			_saveSettings();
			_notify('ports');
		}
		return ports.find(p => p.name == settings.port && p.state == 'connected') || null;
	}

	// porta aperta o chiusa secondo _wantOpen(). Serializzata: statechange (anche
	// quello provocato dalla nostra stessa open()) puo' richiamarla mentre gira
	async function _syncPort() {
		if (syncing) {
			resyncPending = true;
			return;
		}
		syncing = true;
		try {
			do {
				resyncPending = false;
				await _syncPortOnce();
			} while (resyncPending);
		}
		finally {
			syncing = false;
		}
		_notify('status');
	}

	async function _syncPortOnce() {
		if (!_wantOpen()) {
			_scheduleRelease();
			return;
		}
		clearTimeout(releaseTimer);
		releaseTimer = 0;
		if (!(await _ensureAccess()))
			return;

		const port = _findPort();
		if (input && input === port && input.connection == 'open')
			return;
		if (input)
			_closeInput();
		if (!port)
			return;			// controller staccato: si riapre da solo su statechange

		try {
			await port.open();
		}
		catch (e) {
			openError = 'cannot open the port (' + (e.message || e.name) + ')';
			return;
		}
		// con i driver WinMM classici la porta puo' essere di un altro programma:
		// 'connected' ma l'apertura non va a buon fine (MIDI.md sez. 2.3)
		if (port.connection != 'open') {
			openError = 'port busy: is another program using it?';
			return;
		}
		openError = '';
		input = port;
		input.onmidimessage = _onMessage;
		state.enabled = true;
		_markStateDirty();
		log(`porta aperta: ${input.name}`);
	}

	function _scheduleRelease() {
		if (!input || releaseTimer)
			return;
		releaseTimer = setTimeout(() => {
			releaseTimer = 0;
			if (_wantOpen() || !input)
				return;
			_closeInput();
			_notify('status');
		}, RELEASE_DELAY);
	}

	function _closeInput() {
		log(`porta rilasciata: ${input.name}`);
		input.onmidimessage = null;
		input.close();
		input = null;
		_resetState();
	}

	function _onStateChange(evt) {
		_notify('ports');
		if (input && evt.port === input && evt.port.state == 'disconnected') {
			log(`porta scollegata: ${input.name}`);
			input.onmidimessage = null;
			input = null;
			_resetState();
		}
		_syncPort();
	}

	// ------------------------------------------------------------ ricezione

	function _onMessage(evt) {
		const d = evt.data;
		const status = d[0];
		// clock, active sensing, start/stop, sysex: il clock di Reaper arriva a 24
		// ppqn, non deve ne' riempire il monitor ne' far partire onChange
		if (status >= 0xF0)
			return;
		const kind = status & 0xF0;
		const channel = (status & 0x0F) + 1;
		let ev;
		if (kind == 0x90 && d[2] > 0)
			ev = { type: 'noteon', number: d[1], value: d[2], channel };
		else if (kind == 0x90 || kind == 0x80)
			ev = { type: 'noteoff', number: d[1], value: 0, channel };	// Note On a velocity 0 = Note Off
		else if (kind == 0xB0)
			ev = { type: 'cc', number: d[1], value: d[2], channel };
		else if (kind == 0xC0)
			ev = { type: 'program', number: d[1], value: d[1], channel };
		else if (kind == 0xD0)
			ev = { type: 'pressure', number: 0, value: d[1], channel };
		else if (kind == 0xE0)
			ev = { type: 'pitchbend', number: 0, value: d[1] | (d[2] << 7), channel };
		else
			return;			// aftertouch polifonico: non gestito

		const passes = !settings.channel || channel == settings.channel;
		_notify('message', { ev, passes });

		if (learn)
			_learnCandidate(ev);
		_applyMapping(ev, passes);
		if (passes)
			_updateState(ev);
	}

	function _updateState(ev) {
		const n = ev.number;
		switch (ev.type) {
			case 'noteon':
				state.notes[n] = ev.value;
				state.lastNote = n;
				_countNotes();
				break;
			case 'noteoff':
				state.notes[n] = 0;
				_countNotes();
				break;
			case 'cc':
				state.cc[n] = ev.value;
				// 120 All Sound Off, 123 All Notes Off e i mode message 124..127:
				// Reaper li manda allo stop, senza resterebbero note appese
				if (n == 120 || n >= 123) {
					state.notes.fill(0);
					state.activeCount = 0;
				}
				// 121 Reset All Controllers (RP-015): volume, pan e mandate restano
				else if (n == 121) {
					state.pitchBend = 0;
					state.pressure = 0;
					state.cc[1] = 0;
					state.cc[11] = 127;
					state.cc.fill(0, 64, 70);
				}
				break;
			case 'program':
				state.program = ev.value;
				break;
			case 'pressure':
				state.pressure = ev.value / 127;
				break;
			case 'pitchbend':
				state.pitchBend = ev.value >= 8192 ? (ev.value - 8192) / 8191 : (ev.value - 8192) / 8192;
				break;
		}
		events.push(ev);
		if (events.length > MAX_EVENTS)
			events.shift();
		_markStateDirty();
	}

	function _countNotes() {
		let c = 0;
		for (let i = 0; i < 128; i++)
			if (state.notes[i])
				c++;
		state.activeCount = c;
	}

	function _resetState() {
		state.enabled = !!input;
		state.notes.fill(0);
		state.cc.fill(0);
		state.program = 0;
		state.pitchBend = 0;
		state.pressure = 0;
		state.activeCount = 0;
		state.lastNote = -1;
		events = [];
		_markStateDirty();
	}

	// ------------------------------------------------------------ spedizione

	function _markStateDirty() {
		stateDirty = true;
		requestFlush();
	}

	// chiamata anche dagli editor custom quando un CC mappato su effect.pN /
	// merge.pN ha cambiato un parametro: il parametro viaggia nello stesso
	// messaggio dello stato MIDI, cosi' onChange gira una volta sola (sez. 6.2)
	function requestFlush() {
		if (!flushTimer)
			flushTimer = setTimeout(_flush, FLUSH_INTERVAL);
	}

	function _flush() {
		flushTimer = 0;
		let snap = null;
		if (stateDirty) {
			stateDirty = false;
			snap = Object.assign({}, state, { events });
			events = [];
		}
		// lo stato va solo a chi lo legge (useMidi del documento): uno script che
		// non usa il MIDI non paga un onChange per ogni CC
		customEffectEdit.flushMidi(needs.effect ? snap : null);
		customEdit.flushMidi(needs.merge ? snap : null);
	}

	// ------------------------------------------------------------ mappatura -> parametri

	const PAD_TARGETS = ['targetx', 'targety'];

	function _isCustomParam(name) {
		return /^(effect|merge)\.p[1-8]$/.test(name);
	}

	// range del parametro: quello del controllo [par], 0..1 per pad e p1..p8
	function targetRange(name) {
		if (PAD_TARGETS.indexOf(name) >= 0)
			return { min: 0, max: 1, step: 0 };
		if (_isCustomParam(name))
			return { min: 0, max: 1, step: .01 };
		const ctrl = $(`input[type=range][par="${name}"]`);
		if (!ctrl.length)
			return null;
		const min = _num(ctrl.attr('min'), 0);
		const max = _num(ctrl.attr('max'), 100);
		return { min, max, step: _num(ctrl.attr('step'), 0) };
	}

	function _applyMapping(ev, passes) {
		if (ev.type != 'cc' && ev.type != 'pitchbend')
			return;
		if (ev.type == 'cc' && ev.number >= 120)
			return;			// channel mode message, non controlli
		const norm = ev.type == 'cc' ? ev.value / 127 : ev.value / 16383;
		for (let i = 0; i < mapping.length; i++) {
			const r = mapping[i];
			const s = r.source;
			if (s.type != ev.type || (s.type == 'cc' && s.number != ev.number))
				continue;
			// una riga col suo canale ignora il filtro globale
			if (s.channel ? s.channel != ev.channel : !passes)
				continue;
			_applyRow(i, r, norm);
		}
	}

	function _applyRow(i, r, norm) {
		const range = targetRange(r.target);
		if (!range)
			return;
		const lo = r.min === null ? range.min : r.min;
		const hi = r.max === null ? range.max : r.max;
		let v = lo + (r.invert ? 1 - norm : norm) * (hi - lo);
		if (range.step > 0)
			v = range.min + Math.round((v - range.min) / range.step) * range.step;
		v = Math.min(range.max, Math.max(range.min, parseFloat(v.toFixed(6))));

		if (r.pickup && !_pickup(i, r, v, range))
			return;
		lastSent[i] = v;
		_setTarget(r.target, v);
	}

	function _pickup(i, r, v, range) {
		const prev = lastIncoming[i];
		lastIncoming[i] = v;
		if (caught[i])
			return true;
		const cur = Number(paramStore.get(r.target));
		if (!isFinite(cur))
			return caught[i] = true;
		const tol = PICKUP_TOLERANCE * (range.max - range.min);
		if (Math.abs(v - cur) <= tol || (prev !== undefined && (prev - cur) * (v - cur) <= 0))
			return caught[i] = true;
		return false;
	}

	// il parametro e' stato mosso da altro (mouse, preset, altro knob): chi
	// fa pickup su di lui va riagganciato. Il confronto col valore e' perche'
	// anche un nostro set torna qui, con la source degli editor custom
	function _onParamStoreChange(name, value, meta) {
		if (meta.source == 'midi')
			return;
		for (let i = 0; i < mapping.length; i++) {
			if (mapping[i].target == name && Math.abs(value - lastSent[i]) > 1e-6)
				caught[i] = false;
		}
	}

	// il pad si muove come col mouse: MIDI sposta il target, poi traction e
	// motion fanno il resto (v. pad-model.js midiTarget)
	function _setTarget(name, v) {
		if (name == 'targetx')
			mousepad.midiTarget(v, null);
		else if (name == 'targety')
			mousepad.midiTarget(null, v);
		else
			paramStore.set(name, v, { source: 'midi' });
	}

	// parametri mappabili: generati, cosi' un nuovo slider e' mappabile senza
	// toccare questo file. Per p1..p8 il nome risolto da init (paramNames)
	function getTargets() {
		const list = [
			{ name: 'targetx', label: 'pad X' },
			{ name: 'targety', label: 'pad Y' }
		];
		const seen = {};
		$('input[type=range][par]').each(function () {
			const name = $(this).attr('par');
			if (seen[name] || PAD_TARGETS.indexOf(name) >= 0)
				return;
			seen[name] = true;
			list.push({ name, label: name });
		});
		for (let [prefix, editor] of [['merge', customEdit], ['effect', customEffectEdit]]) {
			const names = (editor.getCurrentDoc() || {}).paramNames || {};
			for (let i = 1; i <= 8; i++) {
				const k = 'p' + i;
				const label = names[k] && names[k] != k ? `${prefix} ${k} (${names[k]})` : `${prefix} ${k}`;
				list.push({ name: `${prefix}.${k}`, label });
			}
		}
		return list;
	}

	// ------------------------------------------------------------ learn

	function startLearn(index) {
		cancelLearn();
		if (!mapping[index])
			return;
		learn = {
			index,
			counts: {},
			timer: setTimeout(cancelLearn, LEARN_TIMEOUT)
		};
		_notify('learn');
	}

	function cancelLearn() {
		if (!learn)
			return;
		clearTimeout(learn.timer);
		learn = null;
		_notify('learn');
	}

	function getLearnIndex() {
		return learn ? learn.index : -1;
	}

	// il primo CC o pitch bend ricevuto (almeno LEARN_MIN_MESSAGES volte) diventa
	// la sorgente; note, program change e channel mode message non contano
	function _learnCandidate(ev) {
		if (ev.type != 'cc' && ev.type != 'pitchbend')
			return;
		if (ev.type == 'cc' && ev.number >= 120)
			return;
		const key = ev.type + ':' + ev.number;
		const n = learn.counts[key] = (learn.counts[key] || 0) + 1;
		if (n < LEARN_MIN_MESSAGES)
			return;
		const row = mapping[learn.index];
		row.source = _normalizeRow({ source: { type: ev.type, number: ev.number, channel: row.source.channel } }).source;
		cancelLearn();
		_mappingChanged();
	}

	// ------------------------------------------------------------ modifica della mappatura

	function _mappingChanged() {
		caught = [];
		lastIncoming = [];
		lastSent = [];
		_saveSettings();
		_notify('mapping');
	}

	function getMapping() {
		return _cloneMapping(mapping);
	}

	function updateRow(index, patch) {
		if (!mapping[index])
			return;
		const r = mapping[index];
		mapping[index] = _normalizeRow(Object.assign({}, r, patch, {
			source: Object.assign({}, r.source, patch.source || {})
		}));
		_mappingChanged();
	}

	function addRow() {
		mapping.push(_row('cc', 0, 'amp'));
		_mappingChanged();
		return mapping.length - 1;
	}

	function removeRow(index) {
		cancelLearn();
		mapping.splice(index, 1);
		_mappingChanged();
	}

	function resetMapping() {
		cancelLearn();
		mapping = _cloneMapping(STANDARD_MAPPING);
		_mappingChanged();
	}

	function isStandardMapping() {
		return JSON.stringify(mapping) == JSON.stringify(_cloneMapping(STANDARD_MAPPING));
	}

	// ------------------------------------------------------------ impostazioni

	function getSettings() {
		return { mode: settings.mode, port: settings.port, channel: settings.channel };
	}

	function setMode(mode) {
		if (MODES.indexOf(mode) < 0 || mode == settings.mode)
			return;
		settings.mode = mode;
		_saveSettings();
		_syncPort();
		_notify('status');
	}

	function setPort(name) {
		if (name == settings.port)
			return;
		settings.port = name;
		_saveSettings();
		if (input && input.name != name)
			_closeInput();
		_syncPort();
	}

	function setChannel(ch) {
		ch = _num(ch, 0) | 0;
		settings.channel = ch >= 1 && ch <= 16 ? ch : 0;
		_saveSettings();
		// lo stato di prima comprendeva canali che ora sono esclusi
		if (input)
			_resetState();
		_notify('status');
	}

	// porte per il <select> della modale: quella salvata resta in lista anche se
	// il controller e' staccato. Senza MIDIAccess c'e' solo quella salvata
	function getPorts() {
		const list = access
			? Array.from(access.inputs.values()).map(p => ({ name: p.name, connected: p.state == 'connected' }))
			: [];
		if (settings.port && !list.find(p => p.name == settings.port))
			list.push({ name: settings.port, connected: false });
		return list;
	}

	// la modale e' aperta: l'utente vuole vedere le porte, e' il momento giusto
	// per chiedere il permesso anche se nessun preset usa il MIDI
	async function requestAccess() {
		if (noMidi)
			return false;
		const ok = await _ensureAccess();
		_notify('status');
		return ok;
	}

	function getStatus() {
		const need = serveMidi();
		let st, reason = '';
		if (noMidi)
			st = 'off';
		else if (input)
			st = 'open';
		else if (!_wantOpen())
			st = settings.mode == 'off' ? 'off' : 'idle';
		else {
			st = 'missing';
			reason = accessError || openError
				|| (settings.port ? `"${settings.port}" not connected` : 'no MIDI input found');
		}
		return {
			state: st,
			mode: settings.mode,
			need,
			// modo off ma il preset usa il MIDI: avviso non bloccante (sez. 7.3)
			warn: !noMidi && settings.mode == 'off' && need,
			port: input ? input.name : settings.port,
			reason
		};
	}

	// ------------------------------------------------------------ bisogno di MIDI

	// who: 'preset' | 'effect' | 'merge'
	function setNeed(who, value) {
		value = !!value;
		if (needs[who] === value)
			return;
		needs[who] = value;
		// uno script che comincia a leggere midi deve ricevere subito lo stato intero
		if (value && who != 'preset')
			_markStateDirty();
		_syncPort();
		_notify('status');
	}

	function getPresetUseMidi() {
		return needs.preset;
	}

	// ------------------------------------------------------------ init

	function init() {
		paramStore.subscribe(_onParamStoreChange);
		if (noMidi)
			log('MIDI escluso (?nomidi o situazione mobile)');
		_syncPort();
	}

	return {
		init,
		subscribe,
		getStatus,
		getSettings,
		setMode,
		setPort,
		setChannel,
		getPorts,
		requestAccess,
		setNeed,
		getPresetUseMidi,
		requestFlush,
		getTargets,
		targetRange,
		getMapping,
		updateRow,
		addRow,
		removeRow,
		resetMapping,
		isStandardMapping,
		startLearn,
		cancelLearn,
		getLearnIndex,
		serveMidi,
		isDisabled: () => noMidi,
	};

})();
