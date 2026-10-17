//"use strict";
//
// midi-view — la faccia del modulo MIDI (v. midi-model.js e MIDI.md sez. 3):
// il bottone "MIDI" nella videata principale (colore = stato della porta, LED
// di attivita'), l'avviso "questo preset usa il MIDI" col modo off, e la
// modale con modo, porta, canale, mappatura, learn e monitor.
//
// Con ?nomidi (e quindi su mobile) non si inizializza nemmeno: il body ha la
// classe no-midi e il CSS nasconde bottone e avviso.

midiView = (function () {

	function log() {
		let pars = ['midi-view'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	const LED_MS = 80;
	const MONITOR_LINES = 10;

	let ledTimer = 0;
	let monitorLines = [];
	let $modal = null;				// contenuto della modale, finche' e' aperta
	let targets = [];				// parametri mappabili, riletti a ogni apertura

	function init() {
		if (midiModel.isDisabled())
			return;
		$('#midi-button').on('click', open);
		$('.midi-enable').on('click', () => midiModel.setMode('auto'));
		midiModel.subscribe(_onModel);
		// Esc annulla un learn in corso, prima che chiuda qualunque altra cosa
		document.addEventListener('keydown', evt => {
			if (evt.key == 'Escape' && midiModel.getLearnIndex() >= 0) {
				midiModel.cancelLearn();
				evt.stopPropagation();
			}
		}, true);
		_refreshPanel();
	}

	function _onModel(what, data) {
		if (what == 'message') {
			_blink();
			_addMonitorLine(data);
		}
		else if (what == 'status') {
			_refreshPanel();
			_refreshSettings();
		}
		else if (what == 'ports')
			_refreshPorts();
		else if (what == 'mapping' || what == 'learn')
			_renderMapping();
	}

	// ------------------------------------------------------------ pannello

	function _statusText(st) {
		switch (st.state) {
			case 'open': return `MIDI: ${st.port}`;
			case 'idle': return 'MIDI auto: port released, the current preset does not use MIDI';
			case 'missing': return `MIDI: ${st.reason}`;
			default: return 'MIDI off';
		}
	}

	function _refreshPanel() {
		const st = midiModel.getStatus();
		$('#midi-button')
			.removeClass('midi-off midi-idle midi-open midi-missing')
			.addClass('midi-' + st.state)
			.attr('title', _statusText(st));
		$('.midi-warning').toggleClass('hidden', !st.warn);
	}

	// LED di attivita': lampeggia a ogni messaggio, anche se filtrato o non
	// mappato - dice subito se il problema e' "non arriva niente"
	function _blink() {
		const led = $('#midi-button .midi-led').addClass('blink');
		clearTimeout(ledTimer);
		ledTimer = setTimeout(() => led.removeClass('blink'), LED_MS);
	}

	function _describe(ev) {
		const ch = 'ch' + ev.channel;
		switch (ev.type) {
			case 'noteon': return `NoteOn ${ev.number} v${ev.value} ${ch}`;
			case 'noteoff': return `NoteOff ${ev.number} ${ch}`;
			case 'cc': return `CC ${ev.number} ${ch} = ${ev.value}`;
			case 'program': return `Program ${ev.value} ${ch}`;
			case 'pressure': return `Pressure ${ev.value} ${ch}`;
			case 'pitchbend': return `PitchBend ${ev.value - 8192} ${ch}`;
		}
		return ev.type;
	}

	function _addMonitorLine(data) {
		monitorLines.push(_describe(data.ev) + (data.passes ? '' : '  (other channel)'));
		if (monitorLines.length > MONITOR_LINES)
			monitorLines.shift();
		if (_isOpen())
			$('.mm-monitor', $modal).text(monitorLines.join('\n'));
	}

	// ------------------------------------------------------------ modale

	function _isOpen() {
		return !!$modal && document.body.contains($modal[0]);
	}

	async function open() {
		targets = midiModel.getTargets();
		$modal = _build();
		view.openModal($modal, 'MIDI', null, 'Close').then(() => {
			midiModel.cancelLearn();
			$modal = null;
		});
		_refreshSettings();
		_refreshPorts();
		_renderMapping();
		$('.mm-monitor', $modal).text(monitorLines.join('\n'));
		// l'utente ha aperto la modale MIDI: chiedere il permesso (per elencare
		// le porte) adesso e' atteso, anche se nessun preset usa il MIDI
		if (await midiModel.requestAccess())
			_refreshPorts();
	}

	function _build() {
		const m = $(`<div class="midi-modal">
			<div class="mm-grid">
				<label>mode</label>
				<div>
					<select class="mm-mode">
						<option value="off">off - never open the port</option>
						<option value="auto">auto - open it while the preset uses MIDI</option>
						<option value="on">on - always open</option>
					</select>
					<span class="mm-status"></span>
				</div>
				<label>input port</label>
				<div><select class="mm-port"></select></div>
				<label>channel</label>
				<div><select class="mm-channel"></select></div>
				<label>preset</label>
				<div><label class="mm-inline"><input type="checkbox" class="mm-preset-use"> this preset uses MIDI (saved with the preset)</label></div>
			</div>
			<div class="mm-section">mapping <span class="mm-standard"></span></div>
			<div class="mm-map-wrap">
				<table class="mm-map">
					<thead><tr>
						<th>source</th><th>#</th><th title="empty = the channel above">ch</th><th>parameter</th>
						<th>min</th><th>max</th><th title="invert">inv</th>
						<th title="soft takeover: ignore the knob until it reaches the current value">pickup</th>
						<th></th><th></th>
					</tr></thead>
					<tbody></tbody>
				</table>
			</div>
			<div class="mm-buttons">
				<button class="mm-add">add</button>
				<button class="mm-reset">restore standard</button>
			</div>
			<div class="mm-section">monitor</div>
			<pre class="mm-monitor"></pre>
		</div>`);

		const channel = $('.mm-channel', m);
		$('<option value="0">Omni</option>').appendTo(channel);
		for (let i = 1; i <= 16; i++)
			$('<option></option>').attr('value', i).text(i).appendTo(channel);

		$('.mm-mode', m).on('change', function () {
			midiModel.setMode($(this).val());
		});
		$('.mm-port', m).on('change', function () {
			midiModel.setPort($(this).val());
		});
		channel.on('change', function () {
			midiModel.setChannel($(this).val());
		});
		$('.mm-preset-use', m).on('change', function () {
			midiModel.setNeed('preset', this.checked);
		});
		$('.mm-add', m).on('click', () => midiModel.addRow());
		$('.mm-reset', m).on('click', () => midiModel.resetMapping());

		const tbody = $('.mm-map tbody', m);
		tbody.on('change', 'select, input', _onRowChange);
		tbody.on('click', '.mm-learn', function () {
			const i = _rowIndex(this);
			if (midiModel.getLearnIndex() == i)
				midiModel.cancelLearn();
			else
				midiModel.startLearn(i);
		});
		tbody.on('click', '.mm-remove', function () {
			midiModel.removeRow(_rowIndex(this));
		});
		return m;
	}

	function _refreshSettings() {
		if (!_isOpen())
			return;
		const s = midiModel.getSettings();
		const st = midiModel.getStatus();
		$('.mm-mode', $modal).val(s.mode);
		$('.mm-channel', $modal).val(String(s.channel));
		$('.mm-status', $modal).text(_statusText(st)).attr('class', 'mm-status mm-' + st.state);
		$('.mm-preset-use', $modal).prop('checked', midiModel.getPresetUseMidi());
	}

	function _refreshPorts() {
		if (!_isOpen())
			return;
		const select = $('.mm-port', $modal).empty();
		const ports = midiModel.getPorts();
		if (!ports.length)
			$('<option value="">(no MIDI input)</option>').appendTo(select);
		for (let p of ports)
			$('<option></option>').attr('value', p.name)
				.text(p.name + (p.connected ? '' : ' (not connected)'))
				.appendTo(select);
		select.val(midiModel.getSettings().port);
		_refreshSettings();
	}

	// ------------------------------------------------------------ tabella di mappatura

	function _rowIndex(el) {
		return $(el).closest('tr').attr('data-index') - 0;
	}

	function _select(cls, options, value) {
		const sel = $('<select></select>').addClass(cls);
		for (let [v, text] of options)
			$('<option></option>').attr('value', v).text(text).appendTo(sel);
		return sel.val(String(value));
	}

	function _renderMapping() {
		if (!_isOpen())
			return;
		const rows = midiModel.getMapping();
		const learnIndex = midiModel.getLearnIndex();
		const tbody = $('.mm-map tbody', $modal).empty();

		const channels = [['', '']];
		for (let i = 1; i <= 16; i++)
			channels.push([i, i]);

		rows.forEach((r, i) => {
			const tr = $('<tr></tr>').attr('data-index', i).toggleClass('mm-learning', i == learnIndex).appendTo(tbody);
			const cell = () => $('<td></td>').appendTo(tr);
			const isCC = r.source.type == 'cc';

			_select('mm-type', [['cc', 'CC'], ['pitchbend', 'pitch bend']], r.source.type).appendTo(cell());
			$('<input type="number" class="mm-number" min="0" max="127" step="1">')
				.val(isCC ? r.source.number : '').prop('disabled', !isCC).appendTo(cell());
			_select('mm-row-channel', channels, r.source.channel || '').appendTo(cell());

			const opts = targets.map(t => [t.name, t.label]);
			if (!targets.find(t => t.name == r.target))
				opts.push([r.target, r.target + ' (?)']);
			_select('mm-target', opts, r.target).appendTo(cell());

			// min/max vuoti = range del controllo, mostrato come placeholder
			const range = midiModel.targetRange(r.target) || { min: '', max: '' };
			$('<input type="number" class="mm-min" step="any">').val(r.min === null ? '' : r.min).attr('placeholder', range.min).appendTo(cell());
			$('<input type="number" class="mm-max" step="any">').val(r.max === null ? '' : r.max).attr('placeholder', range.max).appendTo(cell());
			$('<input type="checkbox" class="mm-invert">').prop('checked', r.invert).appendTo(cell());
			$('<input type="checkbox" class="mm-pickup">').prop('checked', r.pickup).appendTo(cell());
			$('<button class="mm-learn"></button>')
				.text(i == learnIndex ? 'move a control… (Esc)' : 'learn')
				.appendTo(cell());
			$('<button class="mm-remove" title="remove">✕</button>').appendTo(cell());
		});

		$('.mm-standard', $modal).text(midiModel.isStandardMapping() ? '(standard)' : '(modified)');
	}

	function _onRowChange() {
		const el = $(this);
		const i = _rowIndex(this);
		const numOrNull = v => v === '' ? null : Number(v);
		if (el.hasClass('mm-type'))
			midiModel.updateRow(i, { source: { type: el.val() } });
		else if (el.hasClass('mm-number'))
			midiModel.updateRow(i, { source: { number: el.val() } });
		else if (el.hasClass('mm-row-channel'))
			midiModel.updateRow(i, { source: { channel: numOrNull(el.val()) } });
		// un parametro nuovo ha un altro range: min/max tornano quelli del controllo
		else if (el.hasClass('mm-target'))
			midiModel.updateRow(i, { target: el.val(), min: null, max: null });
		else if (el.hasClass('mm-min'))
			midiModel.updateRow(i, { min: numOrNull(el.val()) });
		else if (el.hasClass('mm-max'))
			midiModel.updateRow(i, { max: numOrNull(el.val()) });
		else if (el.hasClass('mm-invert'))
			midiModel.updateRow(i, { invert: this.checked });
		else if (el.hasClass('mm-pickup'))
			midiModel.updateRow(i, { pickup: this.checked });
	}

	return {
		init,
		open
	};

})();
