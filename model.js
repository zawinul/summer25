//"use strict";
//
// model — motore audio (AudioContext, worker, worklet), stato dei wave e dei
// preset, serializzazione. Niente DOM qui a parte la lettura dei valori dei
// parametri via $par/$parval (i parametri vivono nei controlli [par]: non e'
// stato introdotto uno store separato). Le poche volte in cui serve
// aggiornare qualcosa a schermo (spinner, nome preset, meter, ...) si chiama
// in view.

// ?fftsize=<n> la ritara per esperimenti (v. app-shell.js); costante per la sessione
const fftSize = window.APP_FFT_SIZE || 1024 * 8;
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

// Il cursore del mix non e' lineare: la curva lo rende piu' fine verso 0 e 1.
// paramStore e il controllo [par] tengono la posizione del cursore; worker e
// preset il mix vero, cosi' i preset salvati prima della curva suonano uguali.
const mixFromSlider = u => .5 - Math.cos(u * Math.PI) * .5;
const mixToSlider = m => Math.acos(1 - 2 * m) / Math.PI;
let demoWaves;
let recorder;
let reverb;

let voc_requested = 0;
let voc_received = 0;
// latenze dell'AudioContext, campionate insieme a playbackStats: baseLatency e'
// il buffer interno del contesto, cioe' quanto audio il browser renderizza per
// volta - su mobile e' grosso, e determina quanti frame servono di scorta nella
// coda del worklet (v. frameQueueTarget nel worklet)
let audioLatency = {};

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
	// VU meter d'uscita: un AnalyserNode per canale dopo masterGainNode (cioe'
	// quello che arriva davvero alla scheda audio), letti da view.js a ogni frame
	let outSplitter;
	let outAnalysers = [];
	let outBuffer;

	const jsonTerminator = '###\n';
	const fileMagic = '%S25P';

	async function initAudio() {
		if (audioContext) return;

		try {
			// ?sr=<hz>: v. app-shell.js. Senza il flag si prende il sample rate del
			// dispositivo, come sempre
			const AC = window.AudioContext || window.webkitAudioContext;
			// ?latency=<hint>: v. app-shell.js
			const acOptions = {};
			if (window.APP_LATENCY_HINT)
				acOptions.latencyHint = window.APP_LATENCY_HINT;
			// su mobile il percorso a bassa latenza del dispositivo e' troppo stretto:
			// buffer da pochi millisecondi che il sistema non riesce a riempire sempre
			// in tempo, e ogni colpo mancato e' un click. Misurato su Android: col
			// buffer di default scariche continue (su Android si sentono anche su una
			// sinusoide nuda, senza niente del vocoder - v. test-tone.html). 100ms e'
			// il valore trovato all'ascolto: 'playback' toglieva i click ma chiedeva un
			// buffer talmente grande da rendere il pad inservibile.
			// ?latency=interactive torna al default del dispositivo, ?latency=<secondi>
			// per ritentare la taratura
			else if (window.APP_SITUATION == 'mobile')
				acOptions.latencyHint = .1;
			audioContext = new AC(acOptions);
			log(`AudioContext a ${audioContext.sampleRate} Hz, `
				+ `buffer interno ${(audioContext.baseLatency * 1000).toFixed(1)} ms`);
			window.ctx = audioContext; // debug: accesso globale all'AudioContext
			// playbackStats (se supportato dal browser): contatori di glitch
			// lato output device, letti a intervalli e mostrati in testa al
			// pannello debug - v. debugStatus() in pad-view.js
			if (audioContext.playbackStats == undefined)
				alert('playbackStats non supportato da questo browser');
			else
				playbackStatsInterval = setInterval(() => {
					playbackStats = audioContext.playbackStats;
					audioLatency = {
						base_ms: audioContext.baseLatency * 1000,
						output_ms: (audioContext.outputLatency || 0) * 1000,
						// frame di un hop che stanno in un buffer di uscita: quanti wrap
						// il worklet fa dentro una sola raffica
						frames_per_buffer: audioContext.baseLatency * audioContext.sampleRate / (fftSize / overlap)
					};
				}, 1000);
			await audioContext.suspend();
			await audioDevices.applyOutput();

			const lib = initCommon(fftSize, overlap, audioContext.sampleRate);
			Object.assign(window, lib);
			mousepad.fillLinSpeedStops();
			mousepad.updateMotionUI();

			reverb = await initReverb(audioContext);

			await initVocoderWorker();
			await initVocoderOscillator();
			applyFrameQueueFlag();

			// main gain
			masterGainNode = audioContext.createGain();
			masterGainNode.gain.value = 1.0;

			// recorder
			recorder = await initRecorder(audioContext, $('#show-recorder')[0]);

			vocoderOscillatorNode.connect(reverb.inputNode, VOCODER_OUTPUT, 0);
			reverb.outputNode.connect(masterGainNode);

			// il recorder registra solo l'uscita stereo finale (post effetti)
			if (recorder.node)
				masterGainNode.connect(recorder.node, 0, RECORDER_INPUT);
			masterGainNode.connect(audioContext.destination);

			// VU meter: solo lettura, non tocca il percorso del segnale
			outSplitter = audioContext.createChannelSplitter(2);
			masterGainNode.connect(outSplitter);
			outAnalysers = [0, 1].map(ch => {
				let a = audioContext.createAnalyser();
				a.fftSize = 2048;
				outSplitter.connect(a, ch);
				return a;
			});
			outBuffer = new Float32Array(outAnalysers[0].fftSize);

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
		if (outSplitter) {
			outSplitter.disconnect();
			outSplitter = null;
			outAnalysers = [];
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
		// gli import del worklet sono statici e non possono portare la versione:
		// si rivalida la loro copia in cache prima che il worklet la legga
		await Promise.all(['stereo-delay.js', 'custom-effect.js'].map(f => fetch(f, { cache: 'no-cache' })));
		await audioContext.audioWorklet.addModule(window.assetUrl('vocoder-osc.worklet.js'));

		let outputChannelCount = [];
		outputChannelCount[VOCODER_OUTPUT] = 2;

		vocoderOscillatorNode = new AudioWorkletNode(audioContext, 'phase-vocoder-processor', {
			numberOfInputs: 0,
			numberOfOutputs: 1,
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

		vocoderWorker = new Worker(window.assetUrl('vocoder.js'));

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

	// La scorta di frame nella coda del worklet vive nel worklet stesso
	// (frameQueueTarget, 3 frame ~= 64ms a 48kHz). Avevo provato a scalarla sul
	// buffer di uscita, nell'ipotesi che il thread audio renderizzasse un buffer
	// intero per volta senza svuotare la coda dei messaggi: la misura l'ha
	// smentita (w.burst nel pannello resta 1) e in cambio sommava latenza a quella
	// del buffer, rendendo il pad inservibile. Qui resta solo l'override di
	// ?queue=<n>, per ritarare all'ascolto - ogni frame di scorta e' un hop
	function applyFrameQueueFlag() {
		if (!window.APP_FRAME_QUEUE)
			return;
		log(`coda frame del worklet forzata a ${window.APP_FRAME_QUEUE} (?queue)`);
		vocoderOscillatorNode.port.postMessage({ type: 'set-frame-queue', target: window.APP_FRAME_QUEUE });
	}

	function setAmp(dB) {
		let amp = dbToAmplitude(dB);
		masterGainNode.gain.setTargetAtTime(amp, audioContext.currentTime, 0.01);
		listenAmp = Math.min(amp, 1);
		if (listening)
			listening.gain.gain.setTargetAtTime(listenAmp, audioContext.currentTime, 0.01);
	}

	// picco di campione (lineare, 1 = 0 dBFS) degli ultimi ~40 ms per canale,
	// [L, R]; zero se l'audio e' in pausa (l'analyser terrebbe l'ultimo blocco)
	function getOutputPeaks() {
		if ((isSuspended && !listening) || outAnalysers.length == 0)
			return [0, 0];
		return outAnalysers.map(a => {
			a.getFloatTimeDomainData(outBuffer);
			let peak = 0;
			for (let i = 0; i < outBuffer.length; i++) {
				let v = Math.abs(outBuffer[i]);
				if (v > peak) peak = v;
			}
			return peak;
		});
	}

	function togglePause() {
		stopListen();
		if (isSuspended) {
			audioContext.resume();
			isSuspended = false;
			sendAllParameters();
			mousepad.forcePosition();
			mousepad.showCursor();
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
			// il pannello debug si riempie da debugStatus() (pad-view.js), che
			// altrimenti gira solo sugli eventi di puntatore/tastiera: a dito
			// staccato dal pad - il caso in cui si vanno a guardare i contatori
			// dei frame in ritardo - resterebbe congelato. Il monitor del worklet
			// arriva una volta al secondo, e ridisegnare il pannello a quel ritmo
			// non costa nulla. I contatori del worker (m.*) sono ripresi da
			// workerMonitor al giro successivo, quindi al massimo un secondo tardi
			if (window.mousepad)
				mousepad.debugStatus();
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
					size: size,
					maxFreq: view.getMeterMaxFreq(),
				});
				// il tab spectral ha un suo asse (20 Hz - 20 kHz) e una sua
				// larghezza: richiesta a parte, solo mentre e' visibile
				if (typeof spectralView != 'undefined' && spectralView.isVisible())
					vocoderWorker.postMessage(Object.assign({ type: 'graph-data-request', id: 'spectral' }, spectralView.getGraphRequest()));
			}
			voc_received++;
			//console.log(`voc_requested: ${voc_requested}, voc_received: ${voc_received}`)
		}
		if (d.type == 'graph-data' && d.id == 'spectral') {
			spectralView.drawSpectra(d.data);
			return;
		}
		if (d.type == 'graph-data') {
			let graphData = d.data;
			//log('graph data received');
			//log({graphData});
			window.graphData = graphData;
			view.drawMeters(graphData);
		}
		if (d.type == 'input-env') {
			// inviluppo di un ingresso audio, per le bande del pad (v. audio-in.js)
			mousepad.setInputEnvelope(d.index, d.min, d.max, d.realtime);
		}
		if (d.type == 'error') {

		}

	}

	function onMergeMixChange() {
		let mergeMix = mixFromSlider(paramStore.get("merge-mix"));
		vocoderWorker.postMessage({
			type: 'set-status', data: { mergeMix }
		});
	}

	function randomWave(index) {
		let w = demoWaves[Math.floor(Math.random() * demoWaves.length)];
		let { file, name } = w;
		let url = file.replace('./', wavePrefix);
		return loadWave(index, url);
	}

	async function loadWave(index, url) {
		try {
			view.spinnerOn();
			let resp = await fetch(url);
			if (!resp.ok)
				throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
			let buf = await resp.arrayBuffer();
			await setWave(index, buf, getFileName(url));
		} finally {
			view.spinnerOff();
		}
	}

	// configurazione dell'ingresso audio per canale ({ channel, mode, seconds }),
	// null se la sorgente e' un campione - v. audio-in.js
	let inputSource = { x: null, y: null };

	function getInputSource(index) {
		return inputSource[index];
	}

	// la sorgente index torna a essere un campione: l'ingresso, se nessun
	// altro lo usa, si rilascia (il worker butta il suo buffer da solo, con la
	// set-wave che segue)
	function releaseInput(index) {
		inputSource[index] = null;
		audioIn.release(index);
	}

	async function setAudioInput(index, cfg) {
		await audioIn.acquire(index);
		cfg = { channel: cfg.channel, mode: cfg.mode, seconds: cfg.seconds };
		inputSource[index] = cfg;
		let name = audioIn.label(cfg);
		// niente campione sul main thread: le bande del pad restano vuote
		if (index == 'y') {
			waveY = null;
			waveYname = name;
		}
		else {
			waveX = null;
			waveXname = name;
		}
		waveRange[index] = null;
		view.showWaveName(index, name);
		vocoderWorker.postMessage(Object.assign({ type: 'set-audio-in', index }, cfg));
		showWave(index);
	}

	// ingresso audio chiesto da un preset: il browser puo' chiedere il permesso
	// del microfono. Se non si apre la sorgente resta vuota, col nome che lo dice
	async function restoreInput(index, cfg) {
		try {
			await setAudioInput(index, cfg);
		} catch (e) {
			log(`preset: ingresso audio per ${index} non disponibile`, e);
			releaseInput(index);
			if (index == 'y')
				waveY = null;
			else
				waveX = null;
			waveRange[index] = null;
			view.showWaveName(index, audioIn.label(cfg) + ' (not available)');
			vocoderWorker.postMessage({ type: 'set-wave', index, buffer: new ArrayBuffer(0) });
			showWave(index);
		}
	}

	async function setWave(index, arrayBuffer, name) {
		// prima la decodifica: se il file non e' audio la sorgente resta com'era
		let audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
		installWave(index, toMono(audioBuffer), name);
	}

	// media di tutti i canali
	function toMono(audioBuffer) {
		const n = audioBuffer.numberOfChannels;
		const mono = audioBuffer.getChannelData(0).slice();
		for (let ch = 1; ch < n; ch++) {
			const data = audioBuffer.getChannelData(ch);
			for (let i = 0; i < mono.length; i++)
				mono[i] += data[i];
		}
		if (n > 1)
			for (let i = 0; i < mono.length; i++)
				mono[i] /= n;
		return mono;
	}

	// locatori dei due campioni, { left, right } in campioni; null se la
	// sorgente e' un ingresso audio (v. studio/wave/spec.md)
	let waveRange = { x: null, y: null };
	const MIN_SECTION_SECONDS = .05;
	const minSection = () => Math.round(MIN_SECTION_SECONDS * audioContext.sampleRate);

	// data (Float32Array mono) diventa il campione di index. range: i locatori,
	// default tutto il campione. data non si modifica mai sul posto: dopo una
	// copia X e Y possono condividere lo stesso array
	function installWave(index, data, name, range) {
		releaseInput(index);
		if (index == 'y') {
			waveY = data;
			waveYname = name;
		}
		else {
			waveX = data;
			waveXname = name;
		}
		range = range || { left: 0, right: data.length };
		waveRange[index] = clampWaveRange(data.length, range.left, range.right, minSection());
		view.showWaveName(index, name);
		vocoderWorker.postMessage(Object.assign({ type: 'set-wave', index, buffer: data.buffer }, waveRange[index]));
		showWave(index);
	}

	// pad, freccia del moto lineare e modale: vedono la sezione, non il campione
	function showWave(index) {
		const data = index == 'y' ? waveY : waveX;
		const range = waveRange[index];
		mousepad.setWave(index, range && waveSection(data, range.left, range.right));
		mousepad.updateMotionUI();
		if (listening && listening.index == index) {
			if (getWave(index))
				playListen();
			else
				stopListen();
		}
		sourceView.refresh(index);
	}

	// Ascolto diretto di una sorgente (bottone listen della modale): la sezione
	// fra i locatori in loop alla sua velocita', senza vocoder ne' effetti. Va
	// dritta all'uscita e ai VU: la registrazione non la riceve. Funziona anche
	// in pausa. { index, gain, source, buffer, left, len, startTime }, null se spento
	let listening = null;
	// il volume dell'app, ma mai sopra 0 dB: i preset lo alzano per compensare il
	// livello del vocoder, e il campione cosi' com'e' andrebbe in distorsione
	let listenAmp = 1;

	function startListen(index) {
		stopListen();
		const gain = audioContext.createGain();
		// stereo anche con un buffer mono, per i VU
		gain.channelCount = 2;
		gain.channelCountMode = 'explicit';
		gain.gain.value = listenAmp;
		gain.connect(audioContext.destination);
		gain.connect(outSplitter);
		reverb.outputNode.disconnect(masterGainNode);
		// niente frame nuovi: il motion resta fermo dov'e'
		sendOscFlags({ framesEnabled: false });
		listening = { index, gain, source: null };
		playListen();
		audioContext.resume();
		sourceView.refresh();
	}

	// (ri)parte dall'inizio della sezione
	function playListen() {
		const { data, left, right } = getWave(listening.index);
		const section = waveSection(data, left, right);
		const buffer = audioContext.createBuffer(1, section.length, audioContext.sampleRate);
		buffer.copyToChannel(section, 0);
		Object.assign(listening, { buffer, left, len: right - left });
		seekListen(left);
	}

	// sposta l'ascolto nel punto pos del campione; fuori dalla sezione non fa niente
	function seekListen(pos) {
		if (!listening)
			return;
		const { buffer, left, len } = listening;
		if (pos < left || pos >= left + len)
			return;
		if (listening.source)
			listening.source.disconnect();
		const source = listening.source = audioContext.createBufferSource();
		source.buffer = buffer;
		source.loop = true;
		source.connect(listening.gain);
		const offset = (pos - left) / audioContext.sampleRate;
		source.start(0, offset);
		// quando sarebbe partito dall'inizio della sezione
		listening.startTime = audioContext.currentTime - offset;
	}

	// punto del campione che si sta sentendo, null se listen e' spento. La
	// sezione e' quella che suona: durante il drag di un locatore e' ancora la
	// vecchia
	function getListenPosition() {
		if (!listening)
			return null;
		const { left, len, startTime } = listening;
		const t = audioContext.currentTime - startTime - (audioContext.outputLatency || 0);
		return left + Math.max(t, 0) * audioContext.sampleRate % len;
	}

	function stopListen() {
		if (!listening)
			return;
		listening.source.stop();
		listening.gain.disconnect();
		listening = null;
		reverb.outputNode.connect(masterGainNode);
		sendOscFlags({ framesEnabled: debugFrames });
		if (isSuspended)
			audioContext.suspend();
		sourceView.refresh();
	}

	// { data, name, left, right, minSection } del campione, null se non c'e'
	function getWave(index) {
		const data = index == 'y' ? waveY : waveX;
		if (!waveRange[index] || !data.length)
			return null;
		return Object.assign({ data, name: view.getWaveName(index), minSection: minSection() }, waveRange[index]);
	}

	// dragging: solo il suono, senza rifare i disegni del pad (su un campione
	// lungo costano troppo per seguire il mouse)
	function setWaveRange(index, left, right, dragging) {
		const wave = getWave(index);
		if (!wave)
			return;
		waveRange[index] = clampWaveRange(wave.data.length, left, right, wave.minSection);
		vocoderWorker.postMessage(Object.assign({ type: 'set-wave-range', index }, waveRange[index]));
		if (!dragging)
			showWave(index);
	}

	// taglia e aggiunge i silenzi davvero, e riporta i locatori ai bordi
	function freezeWave(index) {
		const { data, name, left, right } = getWave(index);
		installWave(index, waveSection(data, left, right), name);
	}

	// sorgente di un canale da portare sull'altro: di un ingresso audio solo la
	// configurazione, il suo buffer riparte vuoto
	async function applySource(index, input, wave) {
		if (input)
			await setAudioInput(index, input);
		else
			installWave(index, wave.data, wave.name, wave);
	}

	function copySource(from, to) {
		return applySource(to, inputSource[from], getWave(from));
	}

	async function swapSources() {
		const input = Object.assign({}, inputSource);
		const wave = { x: getWave('x'), y: getWave('y') };
		// per primo il canale che riceve un ingresso: se il campione arrivasse
		// prima, l'ingresso si chiuderebbe per riaprirsi subito dopo
		for (let index of input.x ? ['y', 'x'] : ['x', 'y']) {
			const from = index == 'x' ? 'y' : 'x';
			await applySource(index, input[from], wave[from]);
		}
	}

	function canRecordToWave() {
		return !!recorder && !recorder.isRecording() && recorder.getLength() > 0;
	}

	function recordToWave(index) {
		installWave(index, recorder.getMono(), 'recording');
	}

	async function loadPresetByName(name) {
		let presetlist = await fetch('data/presets/list.json');
		presetlist = await presetlist.json();
		let p = presetlist.find(x => x.name == name);
		if (!p) {
			// silenzioso fino a ieri: un nome sbagliato in ?preset= non caricava
			// nessuna wave e il vocoder produceva frame di zeri, cioe' silenzio -
			// indistinguibile da un problema audio. Nota: il nome e' quello del
			// campo "name" di list.json, non quello del file (che ha il .v2)
			console.warn(`preset "${name}" non trovato in data/presets/list.json: `
				+ `nomi disponibili: ${presetlist.map(x => x.name).join(', ')}`);
			return;
		}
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

	// diagnostica glitch: le due checkbox del pannello debug (v. view.js) -
	// framesEnabled/audioEnabled finiscono sull'istanza del worklet via 'set'
	// (v. onMessage() in vocoder-osc.worklet.js)
	let debugFrames = true;		// framesEnabled voluto dal pannello, v. stopListen()
	function setOscDebugFlags(value) {
		debugFrames = value.framesEnabled;
		sendOscFlags(value);
	}

	function sendOscFlags(value) {
		if (vocoderOscillatorNode)
			vocoderOscillatorNode.port.postMessage({ type: 'set', value });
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


	// preset di prima di loop/invert: speedx/speedy erano uno slider -1..1 con
	// segno e curva cubica. Si porta la stessa velocita' sulla curva nuova
	// (modalita' normale, segno in speed?inv), cosi' il preset suona uguale e
	// non eredita loop/inv dal preset caricato prima
	function migrateLinSpeed(par) {
		if (par.speedxloop !== undefined)
			return par;
		par = Object.assign({}, par);
		for (let axis of ['x', 'y']) {
			let old = par[`speed${axis}`];
			if (old === undefined)
				continue;
			let v = linearSpeedRescaleV1(old - 0);
			par[`speed${axis}`] = linearSpeedToSlider(v, false);
			par[`speed${axis}loop`] = false;
			par[`speed${axis}inv`] = v < 0;
		}
		return par;
	}

	function restoreDataV2(obj) {
		let wave = { x: waveX, y: waveY };
		for (let index of ['x', 'y']) {
			// sorgente audio in: il preset ne porta solo la configurazione
			// (xinput / yinput), nessun campione. Se l'ingresso era gia' aperto
			// non lo si chiude per riaprirlo subito dopo: setAudioInput lo riusa
			let input = obj[index + 'input'];
			if (input) {
				restoreInput(index, input);
				continue;
			}
			installWave(index, wave[index], obj[index + 'name'], obj[index + 'range']);
		}

		let par = migrateLinSpeed(obj.par);
		for (let paramName of Object.keys(paramStore.getAll())) {
			let v = par[paramName];
			if (v === undefined) {
				console.log(`nel file manca il parametro "${paramName}"`)
				// gain ed EQ del tab spectral: un preset che non li ha torna al
				// default (EQ piatto, 0 dB), non tiene quelli del preset prima. Non
				// defaultValue: su un input hidden .value riscrive anche l'attributo
				if (/^gain[XYM]$/.test(paramName))
					paramStore.set(paramName, 0, { source: 'preset' });
				else if (/^eq[XYM]$/.test(paramName))
					paramStore.set(paramName, eqDefaultJson(), { source: 'preset' });
			}
			else
				paramStore.set(paramName, paramName == 'merge-mix' ? mixToSlider(v) : v, { source: 'preset' });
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
		// preset senza alcuna indicazione (ne' codice ne' nome), o con un nome
		// che non c'e' fra i preset in locale: setup neutro (bypass / mix), non
		// quello rimasto dal preset caricato prima - nel secondo caso si avvisa
		let missing = [];
		if (obj.effect && obj.effect.scripts)
			customEffectEdit.restoreDoc(obj.effect);
		else if (!restoreByName(customEffectEdit, obj.par['effect-preset']))
			missing.push(`audio effect "${obj.par['effect-preset']}"`);
		if (obj.merge && obj.merge.scripts)
			customEdit.restoreDoc(obj.merge);
		else if (!restoreByName(customEdit, obj.par['merge-mode']))
			missing.push(`combine mode "${obj.par['merge-mode']}"`);
		if (missing.length)
			setTimeout(() => alert(`This preset uses ${missing.join(' and ')}, not available here: reset to neutral.`), 1);
	}

	// il giro per nome l'ha gia' fatto paramStore (sopra); qui si ripiega sul
	// neutro se il nome manca o non e' fra i preset noti. Ritorna false solo
	// se c'era un nome ma non e' stato trovato.
	function restoreByName(editor, name) {
		if (name && editor.hasPreset(name))
			return true;
		editor.restoreNeutral();
		return !name;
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
			par: { ...paramStore.getAll(), 'merge-mix': mixFromSlider(paramStore.get('merge-mix')) },
			// codice + nome + p1..p8 dell'effetto/merge custom in onda al momento
			// del salvataggio, cosi' il preset resta autosufficiente anche se
			// quel preset utente viene poi rinominato/cancellato/mai salvato in
			// libreria (par contiene gia' solo nome + p1..p8, non il codice)
			effect: customEffectEdit.getCurrentDoc(),
			merge: customEdit.getCurrentDoc()
		}
		// sorgente audio in: solo la configurazione, il campione resta vuoto
		// (wx/wy sono gia' lunghi 0). Assente per le sorgenti campione
		for (let index of ['x', 'y'])
			if (inputSource[index])
				d[index + 'input'] = Object.assign({}, inputSource[index]);
		// locatori, solo se spostati
		for (let index of ['x', 'y']) {
			const wave = getWave(index);
			if (wave && (wave.left != 0 || wave.right != wave.data.length))
				d[index + 'range'] = { left: wave.left, right: wave.right };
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
		let on = !recorder.isRecording();
		recorder.setRecording(on);
		view.setRecordingIndicator(on);
		sourceView.refresh(); // rec -> X / Y
	}

	return {
		initAudio,
		cleanup,
		togglePause,
		setAmp,
		getOutputPeaks,
		sendAllParameters,
		onMergeMixChange,
		randomWave,
		loadWave,
		setWave,
		setAudioInput,
		getInputSource,
		getWave,
		setWaveRange,
		freezeWave,
		copySource,
		swapSources,
		startListen,
		stopListen,
		isListening: () => !!listening,
		getListenPosition,
		seekListen,
		canRecordToWave,
		recordToWave,
		loadPresetByName,
		loadPreset,
		restoreBytes,
		savePreset,
		toggleRecording,
		setOscDebugFlags,
	};

})();


window.setpar = function (data) {
	vocoderWorker.postMessage({ type: 'set-status', data })
}

// 'pagehide' invece di 'beforeunload': la si vuole affidabile anche su mobile
// (dove 'beforeunload' spesso non parte) e non deve bloccare la navigazione -
// v. model.cleanup().
window.addEventListener('pagehide', () => model.cleanup());
