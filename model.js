//"use strict";
//
// model — motore audio (AudioContext, worker, worklet), stato dei wave e dei
// preset, serializzazione. Niente DOM qui a parte la lettura dei valori dei
// parametri via $par/$parval (i parametri vivono nei controlli [par]: non e'
// stato introdotto uno store separato). Le poche volte in cui serve
// aggiornare qualcosa a schermo (spinner, nome preset, meter, ...) si chiama
// in view.

const fftSize = 1024 * 4;
const overlap = 4;

let audioContext;
let vocoderWorker;
let waveX, waveY;
let waveXname, waveYname;
let oscInStatus = {};
let oscOutStatus = {};
let oscMonitor = {};
let workerMonitor = {};
let playbackStats = {};
let vocoderOscillatorNode;
let presetName;
let isSuspended = true;
let demoWaves;
let recorder;
let reverb;

let voc_requested = 0;
let voc_received = 0;

const wavePrefix = 'data/waves/';

model = (function () {

	function log() {
		let pars = ['model'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	let oscCreated = Promise.withResolvers();
	let oscInitialized = Promise.withResolvers();
	let workerCreated = Promise.withResolvers();
	let workerInitialized = Promise.withResolvers();

	let masterGainNode;
	let playbackStatsInterval;

	const jsonTerminator = '###\n';
	const fileMagic = '%S25P';

	async function initAudio() {
		if (audioContext) return;

		try {
			audioContext = new (window.AudioContext || window.webkitAudioContext)();
			window.ctx = audioContext; // debug: accesso globale all'AudioContext
			// playbackStats (se supportato dal browser): contatori di glitch
			// lato output device, letti a intervalli e mostrati in testa al
			// pannello debug - v. debugStatus() in pad-view.js
			if (audioContext.playbackStats == undefined)
				alert('playbackStats non supportato da questo browser');
			else
				playbackStatsInterval = setInterval(() => {
					playbackStats = audioContext.playbackStats;
				}, 1000);
			await audioContext.suspend();

			const lib = initCommon(fftSize, overlap, audioContext.sampleRate);
			Object.assign(window, lib);
			mousepad.updateMotionUI();

			reverb = await initReverb(audioContext);

			await initVocoderWorker();
			await initVocoderOscillator();

			// main gain
			masterGainNode = audioContext.createGain();
			masterGainNode.gain.value = 1.0;

			// recorder
			recorder = await initRecorder(audioContext, $('#show-recorder')[0]);

			vocoderOscillatorNode.connect(reverb.inputNode, VOCODER_WET_OUTPUT, 0);


			if (recorder.node)
				vocoderOscillatorNode.connect(recorder.node, VOCODER_DRY_OUTPUT, RECORDER_DRY_INPUT);
			reverb.outputNode.connect(masterGainNode);

			if (recorder.node)
				masterGainNode.connect(recorder.node, 0, RECORDER_WET_INPUT);
			masterGainNode.connect(audioContext.destination);

		}
		catch (e) {
			log(e);
			alert('Errore: ' + e);
		}
	}

	// Rilascia le risorse pesanti (AudioContext, worker, worklet, timer) prima
	// che la pagina venga scaricata - v. window 'pagehide' in fondo al file.
	// Serve soprattutto su mobile: senza una chiusura esplicita dell'AudioContext
	// alcuni browser/webview non rilasciano subito la sessione audio, con glitch
	// o silenzio sulla pagina successiva.
	function cleanup() {
		if (playbackStatsInterval) {
			clearInterval(playbackStatsInterval);
			playbackStatsInterval = null;
		}
		if (recorder) {
			recorder.stop();
			recorder = null;
		}
		if (vocoderWorker) {
			vocoderWorker.terminate();
			vocoderWorker = null;
		}
		if (vocoderOscillatorNode) {
			vocoderOscillatorNode.port.onmessage = null;
			vocoderOscillatorNode.disconnect();
			vocoderOscillatorNode = null;
		}
		if (masterGainNode) {
			masterGainNode.disconnect();
			masterGainNode = null;
		}
		if (reverb) {
			reverb.inputNode.disconnect();
			reverb.outputNode.disconnect();
			reverb = null;
		}
		if (audioContext && audioContext.state != 'closed') {
			audioContext.close();
		}
		audioContext = null;
	}

	async function initVocoderOscillator() {
		log('in initVocoderOscillator');
		await audioContext.audioWorklet.addModule('vocoder-osc.worklet.js');

		let outputChannelCount = [];
		outputChannelCount[VOCODER_DRY_OUTPUT] = 1;
		outputChannelCount[VOCODER_WET_OUTPUT] = 2;

		vocoderOscillatorNode = new AudioWorkletNode(audioContext, 'phase-vocoder-processor', {
			numberOfInputs: 0,
			numberOfOutputs: 2,
			outputChannelCount
		});
		vocoderOscillatorNode.port.onmessage = evt => onOscillatorMessage(evt);
		await oscCreated.promise;
		log('initVocoderOscillator: osc created');

		vocoderOscillatorNode.port.postMessage({
			type: 'init',
			sampleRate: audioContext.sampleRate,
			fftSize,
			overlap,
			noEffect: !!window.APP_NO_EFFECT
		});
		await oscInitialized.promise;
		log('initVocoderOscillator: osc initialized');
	}

	async function initVocoderWorker() {
		if (vocoderWorker) {
			vocoderWorker.terminate();
		}

		vocoderWorker = new Worker('vocoder.js');

		vocoderWorker.onmessage = event => onVocoderMessage(event);

		vocoderWorker.onerror = function (error) {
			console.error('Errore worker:', error);
		};


		await workerCreated.promise;
		log('Worker vocoder creato');


		vocoderWorker.postMessage({
			type: 'init',
			sampleRate: audioContext.sampleRate,
			fftSize,
			overlap,
			noMerge: !!window.APP_NO_MERGE
		});
		await workerInitialized.promise;
		log('Worker vocoder inizializzato');
	}

	function setAmp(dB) {
		let amp = dbToAmplitude(dB);
		masterGainNode.gain.setTargetAtTime(amp, audioContext.currentTime, 0.01);
	}

	function togglePause() {
		if (isSuspended) {
			audioContext.resume();
			isSuspended = false;
			sendAllParameters();
			mousepad.forcePosition();
		}
		else {
			audioContext.suspend();
			isSuspended = true;
		}
	}

	function sendAllParameters() {
		onMergeMixChange();
		mousepad.setMode('drag');
		mousepad.updateEffectsParams();
		mousepad.updateMotionParams();
		mousepad.updateMotionUI();
		mousepad.forcePosition();

	}
	window.sendAllParameters = sendAllParameters;

	async function onOscillatorMessage(evt) {
		//log({ onOscillatorMessage: evt.data.type })
		let d = evt.data;
		if (d.type == 'new-frame-request') {
			voc_requested++;
			vocoderWorker.postMessage({ type: 'new-frame-request' });
		}
		if (d.type == 'created') {
			oscCreated.resolve();
			log('osc created');
		}
		if (d.type == 'initialized') {
			oscInitialized.resolve();
			log('osc initialized');
		}
		if (d.type == 'custom-effect-result' || d.type == 'custom-effect-error') {
			customEffectEdit.onWorkletMessage(d);
		}
		if (d.type == 'monitor') {
			oscMonitor = d.data;
		}
	}


	async function onVocoderMessage(evt) {
		//log({ onVocoderMessage: evt.data.type })
		let d = evt.data;
		if (d.type == 'init_complete') {
			workerInitialized.resolve();
			log('worker initialized');

		}
		if (d.type == 'created') {
			log('worker has been created');
			workerCreated.resolve();
		}
		if (d.type == 'custom-merge-result' || d.type == 'custom-merge-error') {
			customEdit.onWorkletMessage(d);
		}
		if (d.type == 'monitor') {
			workerMonitor = d.data;
		}
		if (d.type == 'osc-in-status') {
			oscInStatus = d.data;
		}
		if (d.type == 'osc-out-status') {
			oscOutStatus = d.data;
			mousepad.showOscStatus(oscOutStatus);
			// spinge ux/uy e cx/cy verso l'audio effect custom (no-op se non attivo)
			customEffectEdit.sendMotion(oscOutStatus);
		}
		if (d.type == 'new-frame') {
			vocoderOscillatorNode.port.postMessage({
				type: 'new-frame',
				data: d.data
			});
			// situazione mobile: .meters e' display:none (v. .no-fullscreen in
			// situations/mobile/style.less), non ha senso chiedere al worker di
			// calcolare i dati dei meter e poi disegnarli su canvas nascosti -
			// tolgono CPU proprio sul percorso critico dei frame audio
			if (window.APP_SITUATION != 'mobile') {
				let size = view.getMeterSize();
				vocoderWorker.postMessage({
					type: 'graph-data-request',
					size: size
				});
			}
			voc_received++;
			//console.log(`voc_requested: ${voc_requested}, voc_received: ${voc_received}`)

		}
		if (d.type == 'graph-data') {
			let graphData = d.data;
			log('graph data received');
			//log({graphData});
			window.graphData = graphData;
			view.drawMeters(graphData);
		}
		if (d.type == 'error') {

		}

	}

	function onMergeMixChange() {
		let mergeMix = paramStore.get("merge-mix");
		vocoderWorker.postMessage({
			type: 'set-status', data: { mergeMix }
		});
	}

	function randomWave(index) {
		let w = demoWaves[Math.floor(Math.random() * demoWaves.length)];
		let { file, name } = w;
		let url = file.replace('./', wavePrefix);
		loadWave(index, url);
	}

	async function loadWave(index, url) {
		try {
			view.spinnerOn();
			let resp = await fetch(url);
			let buf = await resp.arrayBuffer();
			await setWave(index, buf, getFileName(url));
		} finally {
			view.spinnerOff();
		}
	}

	async function setWaveFromRecorder(index) {
		const data = recorder.getDryRecord();
		if (data.length <= 0)
			return;
		if (index == 'y') {
			waveY = data.slice();
			mousepad.setWave(index, waveY);
		}
		else {
			waveX = data.slice();
			mousepad.setWave(index, waveX);
		}

		let payload = {
			type: 'set-wave',
			index: index,
			buffer: data.buffer
		};
		vocoderWorker.postMessage(payload, [payload.buffer]);

	}

	async function setWave(index, arrayBuffer, name) {
		if (index == 'y')
			waveYname = name;
		else
			waveXname = name;
		let audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
		if (audioBuffer.numberOfChannels > 1) {
			console.warn("L'audio non è mono. Si utilizza solo il primo canale.");
		}
		const monoChannelData = audioBuffer.getChannelData(0);
		if (index == 'y') {
			waveY = monoChannelData.slice()
			mousepad.setWave(index, waveY);
		}
		else {
			waveX = monoChannelData.slice();
			mousepad.setWave(index, waveX);
		}
		view.showWaveName(index, name);

		let payload = {
			type: 'set-wave',
			index: index,
			buffer: monoChannelData.buffer
		};
		vocoderWorker.postMessage(payload, [payload.buffer]);

	}

	async function loadPresetByName(name) {
		let presetlist = await fetch('data/presets/list.json');
		presetlist = await presetlist.json();
		let p = presetlist.find(x => x.name == name);
		if (!p)
			return;
		let url = `data/presets/${p.file}.s25`
		await loadPreset(url);
	}


	async function loadPreset(url) {
		view.spinnerOn();
		try {
			let resp = await fetch(url);
			let buf = await resp.arrayBuffer();
			let ok = restoreBytes(buf);
			if (ok) {
				view.showPresetName(getFileName(url));
				mousepad.setMode('drag');
			}
		} finally {
			view.spinnerOff();
		}
	}

	// il delay stereo vive nel worklet (stereo-delay.js), non nel worker: va
	// azzerato mandando 'set' con clearDelay al port dell'oscillatore, non
	// 'set-status' al worker (che lo assorbiva silenziosamente dentro inparams
	// senza mai raggiungere il worklet - il delay non veniva mai davvero pulito
	// cambiando preset, la coda del preset precedente restava a circolare)
	function clearVocoderDelay() {
		if (vocoderOscillatorNode)
			vocoderOscillatorNode.port.postMessage({ type: 'set', value: {}, clearDelay: true });
	}

	function restoreBytes(arrayBuffer) {
		clearVocoderDelay();
		const jsonBytes = new Uint8Array(arrayBuffer);

		for (let i = 0; i < fileMagic.length; i++) {
			if (jsonBytes[i] != fileMagic.charCodeAt(i)) {
				alert('File non valido');
				return false;
			}
		}
		let jsonText = '', terminatorFound = false;
		let offset = fileMagic.length;
		for (; offset < jsonBytes.length; offset++) {
			jsonText += String.fromCharCode(jsonBytes[offset]);
			if (jsonText.endsWith(jsonTerminator)) {
				terminatorFound = true;
				offset++;
				break;
			}
		}
		jsonText = jsonText.substring(0, jsonText.length - jsonTerminator.length);
		let json = jsonText.trimStart().startsWith('{') ? JSON.parse(jsonText) : jsyaml.load(jsonText);
		console.log(json);

		let xsize = json.xlength * Float32Array.BYTES_PER_ELEMENT;
		const xBuffer = arrayBuffer.slice(offset, offset + xsize);
		waveX = new Float32Array(xBuffer);
		offset += xsize;

		let ysize = json.ylength * Float32Array.BYTES_PER_ELEMENT;
		const yBuffer = arrayBuffer.slice(offset, offset + ysize);
		waveY = new Float32Array(yBuffer);
		restoreDataV2(json);
		setTimeout(sendAllParameters, 1);
		clearVocoderDelay();

		return true;

	}


	function restoreDataV2(obj) {
		mousepad.setWave('x', waveX, obj.xname);
		view.showWaveName('x', obj.xname);
		mousepad.setWave('y', waveY, obj.yname);
		view.showWaveName('y', obj.yname);

		let xpayload = {
			type: 'set-wave',
			index: 'x',
			buffer: waveX.buffer
		};
		vocoderWorker.postMessage(xpayload);

		let ypayload = {
			type: 'set-wave',
			index: 'y',
			buffer: waveY.buffer
		};
		vocoderWorker.postMessage(ypayload);

		for (let paramName of Object.keys(paramStore.getAll())) {
			let v = obj.par[paramName];
			if (v === undefined)
				console.log(`nel file manca il parametro "${paramName}"`)
			else
				paramStore.set(paramName, v, { source: 'preset' });
		}
		mousepad.setTarget(obj.par.targetx, obj.par.targety);
		mousepad.redraw();
		setTimeout(function () {
			mousepad.forcePosition();
		}, 1);

		// preset vecchi (senza obj.effect/obj.merge) restano sul solo giro
		// nome+p1..p8 appena fatto sopra via paramStore, cercando fra i preset
		// di libreria/utente gia' presenti in locale; qui invece il preset
		// porta il proprio codice ed e' autosufficiente - va applicato dopo,
		// cosi' vince lui sull'eventuale corrispondenza per nome
		if (obj.effect && obj.effect.scripts)
			customEffectEdit.restoreDoc(obj.effect);
		if (obj.merge && obj.merge.scripts)
			customEdit.restoreDoc(obj.merge);
	}

	function savePreset() {
		let fileName = presetName;
		if (!fileName) {
			const now = new Date();
			const pad = (num) => String(num).padStart(2, '0');

			const timestamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
			fileName = `preset_${timestamp}`;
		}

		let bytes = saveBytes();
		const fileBlob = new Blob(
			[bytes],
			{ type: 'application/s25' }
		);

		let dataURL = URL.createObjectURL(fileBlob);
		const link = document.createElement('a');
		link.href = dataURL;
		link.target = "anotherWin";
		link.download = fileName + '.s25';
		document.body.appendChild(link);
		link.addEventListener('click', (e) => {
			e.stopPropagation();
		}, { once: true });
		link.click();
	}

	function saveBytes() {
		let wx = waveX || new Float32Array(0);
		let wy = waveY || new Float32Array(0);
		let xname = view.getWaveName('x');
		let yname = view.getWaveName('y');

		let d = {
			version: 3,
			xlength: wx.length,
			xname,
			ylength: wy.length,
			yname,
			par: paramStore.getAll(),
			// codice + nome + p1..p8 dell'effetto/merge custom in onda al momento
			// del salvataggio, cosi' il preset resta autosufficiente anche se
			// quel preset utente viene poi rinominato/cancellato/mai salvato in
			// libreria (par contiene gia' solo nome + p1..p8, non il codice)
			effect: customEffectEdit.getCurrentDoc(),
			merge: customEdit.getCurrentDoc()
		}

		let txt = fileMagic + '\n' + jsyaml.dump(d) + jsonTerminator;
		return concatenateBytes(txt, wx, wy);
	}

	function concatenateBytes(text, wx, wy) {
		const encoder = new TextEncoder();
		const textBytes = encoder.encode(text);
		const totalLength = textBytes.length + wx.byteLength + wy.byteLength;

		const resultBuffer = new ArrayBuffer(totalLength);
		const resultView = new Uint8Array(resultBuffer);
		let offset = 0;

		resultView.set(textBytes, offset);
		offset += textBytes.length;
		resultView.set(new Uint8Array(wx.buffer), offset);
		offset += wx.byteLength;
		resultView.set(new Uint8Array(wy.buffer), offset);
		return resultBuffer;
	}

	function toggleRecording() {
		let on = recorder.isRecording();
		on = !on;
		recorder.setRecording(on)
		view.setRecordingIndicator(on);
	}

	return {
		initAudio,
		cleanup,
		togglePause,
		setAmp,
		sendAllParameters,
		onMergeMixChange,
		randomWave,
		loadWave,
		setWave,
		setWaveFromRecorder,
		loadPresetByName,
		loadPreset,
		restoreBytes,
		savePreset,
		toggleRecording,
	};

})();


window.setpar = function (data) {
	vocoderWorker.postMessage({ type: 'set-status', data })
}

// 'pagehide' invece di 'beforeunload': la si vuole affidabile anche su mobile
// (dove 'beforeunload' spesso non parte) e non deve bloccare la navigazione -
// v. model.cleanup().
window.addEventListener('pagehide', () => model.cleanup());
