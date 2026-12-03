//"use strict";
//
// audio-in — l'ingresso audio del browser come sorgente di X e/o Y.
//
// Le porte si aprono solo quando almeno una delle due sorgenti usa
// l'ingresso (acquire) e si rilasciano appena nessuna lo usa piu' (release):
// getUserMedia -> MediaStreamSource -> worklet di cattura (audio-in.worklet.js),
// che manda i blocchi stereo direttamente al worker del vocoder su un
// MessageChannel. Il worker tiene un buffer circolare per sorgente e ne
// sceglie il canale (left / right / mix): qui non passa audio.
//
// Il worklet gira solo ad AudioContext attivo: in pausa il buffer non si
// riempie. Elaborazioni del browser pensate per la voce (cancellazione d'eco,
// soppressione del rumore, guadagno automatico) spente: rovinano il segnale
// musicale e spesso forzano il mono.

audioIn = (function () {

	function log() {
		let pars = ['audio-in'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	let used = { x: false, y: false };
	let opening = null;			// promise dell'apertura in corso / fatta
	let stream = null, source = null, node = null;
	let moduleLoaded = false;

	async function acquire(index) {
		used[index] = true;
		if (!opening)
			opening = _open();
		try {
			await opening;
		} catch (e) {
			used[index] = false;
			opening = null;
			throw e;
		}
	}

	function release(index) {
		if (!used[index])
			return;
		used[index] = false;
		if (!used.x && !used.y)
			_close();
	}

	function isUsed(index) {
		return used[index];
	}

	// cambio di dispositivo (v. audio-devices.js): se l'ingresso e' aperto lo
	// si riapre sul nuovo, il buffer del worker resta e l'orologio si riallinea
	async function reopen() {
		if (!opening)
			return;
		await opening.catch(() => { });
		_close();
		opening = _open();
		try {
			await opening;
		} catch (e) {
			opening = null;
			throw e;
		}
	}

	// exact: con ideal il browser puo' tenersi il default. Se il dispositivo
	// scelto non c'e' piu' si apre il default invece di lasciare vuota la sorgente
	async function _getStream(deviceId) {
		const audio = {
			echoCancellation: false,
			noiseSuppression: false,
			autoGainControl: false,
			channelCount: { ideal: 2 },
		};
		if (!deviceId)
			return navigator.mediaDevices.getUserMedia({ audio });
		try {
			return await navigator.mediaDevices.getUserMedia({
				audio: { ...audio, deviceId: { exact: deviceId } }
			});
		} catch (e) {
			if (e.name != 'OverconstrainedError' && e.name != 'NotFoundError')
				throw e;
			log('ingresso scelto non disponibile, si apre il default', e);
			return navigator.mediaDevices.getUserMedia({ audio });
		}
	}

	async function _open() {
		if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia)
			throw new Error('the audio input needs a secure context (https or localhost)');
		stream = await _getStream(audioDevices.inputId());
		if (!moduleLoaded) {
			await audioContext.audioWorklet.addModule(window.assetUrl('audio-in.worklet.js'));
			moduleLoaded = true;
		}
		source = audioContext.createMediaStreamSource(stream);
		node = new AudioWorkletNode(audioContext, 's25-audio-in', {
			numberOfInputs: 1,
			numberOfOutputs: 0,
			channelCount: 2,
			channelCountMode: 'explicit',
			channelInterpretation: 'speakers',
		});
		const ch = new MessageChannel();
		node.port.postMessage({ type: 'port' }, [ch.port1]);
		vocoderWorker.postMessage({ type: 'audio-in-port' }, [ch.port2]);
		source.connect(node);
		const t = stream.getAudioTracks()[0];
		log('ingresso aperto:', t && t.label, t && t.getSettings());
	}

	function _close() {
		if (source)
			source.disconnect();
		if (node)
			node.port.postMessage({ type: 'close' });
		if (stream)
			stream.getTracks().forEach(t => t.stop());
		if (vocoderWorker)
			vocoderWorker.postMessage({ type: 'audio-in-close' });
		stream = source = node = null;
		opening = null;
		log('ingresso rilasciato');
	}

	// "in mix buffered 60s" / "in left realtime": il nome della sorgente nel
	// pannello
	function label(cfg) {
		return `in ${cfg.channel} ${cfg.mode}` + (cfg.mode == 'buffered' ? ` ${cfg.seconds}s` : '');
	}

	return {
		acquire,
		release,
		reopen,
		isUsed,
		label,
	};

})();
