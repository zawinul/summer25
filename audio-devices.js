//"use strict";
//
// audio-devices — quale ingresso e quale uscita audio usa questa pagina: il
// bottone "Audio" accanto a quello MIDI e la sua modale (solo desktop: su
// mobile si resta sui default del sistema).
//
// Ogni scheda ha la sua scelta, in sessionStorage: due schede possono suonare
// su uscite diverse. La stessa scelta va anche in localStorage, da cui parte
// una scheda nuova. Come per il MIDI non finisce nei preset: gli id dei
// dispositivi valgono solo per questa macchina, questo browser e questa origin.
//
// L'ingresso si applica in audio-in.js all'apertura delle porte, l'uscita con
// AudioContext.setSinkId(), che Firefox non ha: li' la riga dell'uscita non c'e'.

audioDevices = (function () {

	function log() {
		let pars = ['audio-devices'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	const STORE_KEY = 'summer25-audio-devices';
	const KINDS = { input: 'audioinput', output: 'audiooutput' };
	const CAN_SET_OUTPUT = 'setSinkId' in AudioContext.prototype;
	const DEFAULT_LABEL = 'system default';

	let settings = null;			// { input: {id, label}, output: {id, label} }
	let $modal = null;				// contenuto della modale, finche' e' aperta

	function _settings() {
		if (!settings)
			settings = JSON.parse(sessionStorage.getItem(STORE_KEY) || localStorage.getItem(STORE_KEY)) || {};
		return settings;
	}

	function _save() {
		const json = JSON.stringify(settings);
		sessionStorage.setItem(STORE_KEY, json);
		localStorage.setItem(STORE_KEY, json);
	}

	function _isDisabled() {
		return window.APP_SITUATION == 'mobile';
	}

	function _chosen(kind) {
		return !_isDisabled() && _settings()[kind] || { id: '', label: '' };
	}

	function inputId() {
		return _chosen('input').id;
	}

	// da initAudio: se l'uscita scelta non c'e' piu' si resta sul default
	async function applyOutput() {
		const id = _chosen('output').id;
		if (!id || !CAN_SET_OUTPUT)
			return;
		try {
			await audioContext.setSinkId(id);
			log('uscita:', _chosen('output').label);
		} catch (e) {
			log('uscita scelta non disponibile, resta il default', e);
		}
	}

	function init() {
		if (_isDisabled())
			return;
		$('#audio-button').on('click', open);
		_refreshButton();
	}

	function _refreshButton() {
		const name = kind => _chosen(kind).label || DEFAULT_LABEL;
		$('#audio-button').attr('title', `in: ${name('input')}\nout: ${name('output')}`);
	}

	// ------------------------------------------------------------ modale

	function _isOpen() {
		return !!$modal && document.body.contains($modal[0]);
	}

	async function open() {
		$modal = _build();
		view.openModal($modal, 'Audio devices', null, 'Close').then(() => {
			navigator.mediaDevices.ondevicechange = null;
			$modal = null;
		});
		navigator.mediaDevices.ondevicechange = _refreshDevices;
		await _refreshDevices();
		// senza il permesso del microfono il browser non dice i nomi e nasconde
		// le uscite: chiederlo adesso e' atteso, l'utente ha aperto la modale
		if (await _unlockDevices())
			await _refreshDevices();
	}

	function _build() {
		const m = $(`<div class="audio-devices-modal">
			<div class="ad-grid">
				<label>input</label>
				<select class="ad-input"></select>
				<label class="ad-output-row">output</label>
				<select class="ad-output ad-output-row"></select>
			</div>
			<div class="ad-message"></div>
			<div class="ad-note">This tab keeps its own choice; a new tab starts from the last one made.</div>
		</div>`);
		$('.ad-output-row', m).toggleClass('hidden', !CAN_SET_OUTPUT);
		$('.ad-input', m).on('change', function () { _choose('input', $(this)); });
		$('.ad-output', m).on('change', function () { _choose('output', $(this)); });
		return m;
	}

	async function _unlockDevices() {
		const devices = await navigator.mediaDevices.enumerateDevices();
		if (devices.some(d => d.label))
			return false;
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			stream.getTracks().forEach(t => t.stop());
			return true;
		} catch (e) {
			log('permesso del microfono negato', e);
			_showMessage('Without the microphone permission only the system default is available.');
			return false;
		}
	}

	async function _refreshDevices() {
		const devices = await navigator.mediaDevices.enumerateDevices();
		if (!_isOpen())
			return;
		for (const kind in KINDS)
			_fillSelect(kind, devices.filter(d => d.kind == KINDS[kind]));
	}

	function _fillSelect(kind, devices) {
		const select = $('.ad-' + kind, $modal).empty();
		$('<option value="">').text(DEFAULT_LABEL).appendTo(select);
		// 'default' e 'communications' sono alias di Chrome, non dispositivi
		for (const d of devices)
			if (d.deviceId && d.deviceId != 'default' && d.deviceId != 'communications')
				$('<option>').val(d.deviceId).text(d.label || 'unnamed device').appendTo(select);
		const { id, label } = _chosen(kind);
		if (id && !devices.some(d => d.deviceId == id))
			$('<option>').val(id).text(`${label} (not connected)`).appendTo(select);
		select.val(id);
	}

	async function _choose(kind, select) {
		const id = select.val();
		_settings()[kind] = { id, label: id ? $('option:selected', select).text() : '' };
		_save();
		_refreshButton();
		_showMessage('');
		try {
			if (kind == 'input')
				await audioIn.reopen();
			else
				await audioContext.setSinkId(id);
		} catch (e) {
			log('cambio dispositivo fallito', kind, e);
			_showMessage(`Could not open this device (${e.message || e.name}).`);
		}
	}

	function _showMessage(text) {
		if (_isOpen())
			$('.ad-message', $modal).text(text);
	}

	return {
		init,
		inputId,
		applyOutput,
	};

})();
