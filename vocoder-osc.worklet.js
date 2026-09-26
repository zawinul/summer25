
console.log('in vocoder oscillator worklet');

import { clearDelay, setupDelay, doDelay, initDelay } from './stereo-delay.js';
import { customEffect } from './custom-effect.js';
const VOCODER_OUTPUT = 0;

// tono di test emesso col bottone "audio" del pannello debug spento (v.
// process()): due frequenze diverse sui due canali, cosi' si sente subito se
// un canale si interrompe o se i due si mescolano
const TEST_TONE_LEFT_HZ = 220;
const TEST_TONE_RIGHT_HZ = 330;
const TEST_TONE_AMP = .2;

let sampleRate;


class Vocoder extends AudioWorkletProcessor {

	constructor() {
		super();
		this.sampleCount = 0;
		this.port.onmessage = event => this.onMessage(event);
		this.port.postMessage({ type: 'created' });
		this.time_acc = 0;
		this.max_time_acc = 0;
		// scomposizione di time_acc nelle tre fasi di process(): serve a capire
		// dove va il tempo quando ?noeffect non lo cambia (v. commento in process())
		this.osc_time_acc = 0;
		this.effect_time_acc = 0;
		this.delay_time_acc = 0;
		// max_time_acc e' il picco della SOMMA per secondo, non della singola
		// chiamata: un secondo puo' sommare poco eppure contenere una singola
		// process() che da sola ha sforato il render quantum (~2.7ms a 48kHz/128
		// campioni) e prodotto un click udibile - call_max_ms e' quella singola
		// chiamata piu' lenta vista nel secondo, il numero che conta per capire
		// se si e' davvero sforato il budget
		this.call_max_ms = 0;
		// diagnostica glitch (le due checkbox del pannello debug, v. view.js):
		// framesEnabled=false non chiede piu' nuovi frame al worker,
		// audioEnabled=false salta del tutto la generazione audio in process().
		// Arrivano dal main thread come messaggio 'set'.
		this.framesEnabled = true;
		this.audioEnabled = true;
		// Coda dei frame pronti arrivati dal worker (v. onMessage/'new-frame').
		// Ogni wrap consuma la testa della coda e chiede un frame nuovo: con la
		// coda tenuta a N frame, la risposta del worker ha N hop di tempo prima
		// che tocchi il suo turno (un hop = hopSize/sampleRate, ~21ms coi valori
		// correnti). Prima non c'era coda e si consumava sempre l'ultimo frame
		// arrivato, cioe' esattamente un hop di tempo: oltre quello si ripeteva
		// il frame precedente, ed e' il click che si sente.
		this.frameQueue = [];
		// frame da tenere in coda a regime: e' un jitter buffer, assorbe i buchi
		// nella consegna del worker. Non basta coprire la latenza di un messaggio:
		// sul telefono un frame costa in media 7-14ms e nei picchi sfiora il budget
		// di un hop (v. m.frame_max_ms contro m.budget_ms nel pannello), quindi i
		// frame arrivano a grappoli con dei buchi in mezzo. 3 = ~64ms di margine a
		// 48kHz, che e' anche la latenza a regime che si paga fra pad e suono
		this.frameQueueTarget = 3;
		// Grappolo massimo che il worker puo' consegnare in una volta: quando ha
		// accumulato richieste ne produce fino a MAX_PENDING di fila. E' la
		// costante MAX_PENDING di vocoder.js, duplicata qui come le altre costanti
		// condivise fra i tre contesti - se cambia la', va cambiata qui
		this.workerMaxPending = 6;
		// Tetto della coda: deve contenere la scorta piu' un grappolo intero.
		// Con un tetto piu' basso si buttavano proprio i frame di scorta arrivati
		// in gruppo, quelli che servivano a coprire il buco successivo, e la coda
		// oscillava fra pieno e vuoto - w.frames_dropped e w.frames_starved che
		// crescono entrambi, irregolarmente
		this.frameQueueMax = this.frameQueueTarget + this.workerMaxPending;
		// wrap in cui la coda era vuota e si e' dovuto ripetere lastFrame: e'
		// esattamente il glitch da frame in ritardo, contato qui e riportato nel
		// pannello debug (v. monitor())
		this.frameStarved = 0;
		// frame ricevuti dal worker e frame buttati perche' la coda era piena: il
		// confronto fra frames_received qui e n_delivered nel worker dice se i
		// frame consegnati arrivano davvero, e quanti si perdono per il tetto
		this.framesReceived = 0;
		this.framesDropped = 0;
		// gli stessi conteggi nell'ultimo secondo, azzerati da monitor(): i
		// cumulativi si leggono male a occhio su un pannello che si aggiorna una
		// volta al secondo, e un tasso stimato a mano vale poco. wraps_s e' il
		// numero di frame che l'oscillatore consuma in un secondo
		// (sampleRate/hopSize, ~47 a 48kHz) ed e' il riferimento per tutti gli altri
		this.wrapsInSecond = 0;
		this.starvedInSecond = 0;
		this.receivedInSecond = 0;
		this.droppedInSecond = 0;
		// quanti render quantum il thread audio macina in raffica: sul desktop
		// process() viene chiamata ogni ~2.7ms, su mobile il buffer di uscita e'
		// grosso e il browser ne renderizza molti di fila e poi dorme. Dentro una
		// raffica i wrap si susseguono senza che la coda dei messaggi venga
		// svuotata, quindi la coda dei frame deve coprire un'intera raffica
		this.quantaInSecond = 0;
		this.quantaBurst = 0;
		this.maxQuantaBurst = 0;
		this.lastProcessMs = 0;
		// fase dei due toni di test (v. process()), tenuta fra un blocco e
		// l'altro perche' la sinusoide non salti a ogni render quantum
		this.testPhLeft = 0;
		this.testPhRight = 0;
	}

	init(fftSize, overlap, _sampleRate, noEffect) {
		this.fftSize = fftSize;
		this.overlap = overlap;
		this.sampleRate = sampleRate = _sampleRate;
		this.outFrames = [];
		initDelay(sampleRate, 3 * sampleRate);
		customEffect.init(sampleRate, fftSize);
		this.sampleCount = 0;
		// diagnostica ?noeffect (v. app-shell.js/model.js): customEffect non gira
		// proprio, ne' per compilare uno scriptlet ne' per il fallback col pan di
		// default - process() fa il pan da solo, coi pesi tenuti qui
		this.noEffect = !!noEffect;
		this.pan = .5;
		this.wleft = Math.cos(this.pan * .5 * Math.PI);
		this.wright = Math.sin(this.pan * .5 * Math.PI);
		for (let i = 0; i < overlap; i++)
			this.outFrames[i] = this.createOutBuffer(fftSize, i, i * fftSize / overlap);

		this.lastFrame = new Float32Array(fftSize).fill(0);
		this.primeFrameQueue();
		// scratch del render quantum per customEffect.processBlock, allocati alla
		// prima process() (la dimensione del blocco non e' nota qui) e riusati -
		// v. process()
		this.blockInput = null;
		this.blockOutL = null;
		this.blockOutR = null;
		this.port.postMessage({ type: 'initialized' });
		// niente setInterval: come performance, i timer non sono garantiti in
		// AudioWorkletGlobalScope (mancano su alcuni browser mobile - "setInterval
		// is not defined"). Il monitor scatta da solo dentro process(), contando i
		// campioni invece che il tempo reale
		this.nextMonitorSample = this.sampleCount + this.sampleRate;
	}

	askForANewFrame() {
		this.port.postMessage({ type: 'new-frame-request' });
	}

	// Un frame pronto, da qualunque via sia arrivato: in coda, e se la coda
	// sfora il tetto si buttano i piu' vecchi (v. frameQueueMax).
	onNewFrame(data) {
		this.framesReceived++;
		this.receivedInSecond++;
		this.frameQueue.push(data);
		while (this.frameQueue.length > this.frameQueueMax) {
			this.frameQueue.shift();
			this.framesDropped++;
			this.droppedInSecond++;
		}
	}

	// Chiede in anticipo i frame di scorta: a regime ogni wrap consuma un frame
	// e ne chiede uno, quindi la scorta non si formerebbe mai da sola. Si innesca
	// a init() e quando le richieste riprendono dopo un bypass 'new frames'.
	primeFrameQueue() {
		this.frameQueue.length = 0;
		for (let i = 0; i < this.frameQueueTarget; i++)
			this.askForANewFrame();
	}

	createOutBuffer(size, i, initialPh) {
		let oscillator = this;
		let ph = initialPh;
		let data = new Float32Array(size).fill(0);
		function getSample() {
			let ret = data[ph];
			ph++;
			if (ph >= data.length) {
				ph = 0;
				// si consuma il frame piu' vecchio in coda; se la coda e' vuota il
				// worker e' in ritardo e si ripete lastFrame - il frame duplicato
				// nell'overlap-add e' il click che si sente
				oscillator.wrapsInSecond++;
				const next = oscillator.frameQueue.shift();
				if (next)
					oscillator.lastFrame.set(next);
				else {
					oscillator.frameStarved++;
					oscillator.starvedInSecond++;
				}
				data.set(oscillator.lastFrame);
				// checkbox "new frames" del pannello debug: se spenta il worker non
				// viene piu' interpellato, l'overlap-add continua a girare sull'ultimo
				// frame ricevuto
				if (oscillator.framesEnabled)
					oscillator.askForANewFrame();
			}
			return ret;
		}
		return { ph, data, getSample }
	}


	async onMessage(event) {
		let d = event.data;
		if (d.type == 'init') {
			this.init(d.fftSize, d.overlap, d.sampleRate, d.noEffect);
			this.port.postMessage({ type: 'initialized' });
		}
		if (d.type === 'set') {
			const wasEnabled = this.framesEnabled;
			Object.assign(this, d.value);
			// riaccendendo 'new frames' la coda e' vuota (nessuno ha chiesto frame
			// per tutta la durata del bypass): va reinnescata, altrimenti si
			// resterebbe senza scorta fino al prossimo init
			if (this.framesEnabled && !wasEnabled)
				this.primeFrameQueue();
			if (d.clearDelay)
				clearDelay();
		}

		if (d.type === 'set-frame-queue') {
			// il main thread dimensiona la scorta sul buffer di uscita del
			// dispositivo (v. sizeFrameQueue in model.js). Il tetto resta scorta piu'
			// un grappolo intero del worker
			this.frameQueueTarget = Math.min(12, Math.max(2, d.target | 0));
			this.frameQueueMax = this.frameQueueTarget + this.workerMaxPending;
			this.primeFrameQueue();
		}

		if (d.type === 'new-frame') {
			// d.data e' una copia fresca (structured clone), si accoda com'e'.
			// lastFrame non si aggiorna qui ma al wrap, quando il frame viene
			// davvero messo in uscita (v. createOutBuffer)
			this.onNewFrame(d.data);
		}
		if (d.type === 'dump-request') {
			console.log('dump-request received');
			this.port.postMessage({ type: 'dump', data: { frames: this.outFrames, lastFrame: this.lastFrame } });
		}
		if (d.type === 'set-delay') {
			setupDelay(d.value);
		}

		// diagnostica ?noeffect: customEffect non deve proprio girare, nemmeno
		// per compilare/collaudare uno scriptlet mai destinato a essere usato -
		// pan/pesi restano quelli tenuti sull'istanza (v. init())
		if (d.type === 'custom-effect-params' && this.noEffect) {
			if (d.value && isFinite(d.value.pan)) {
				this.pan = d.value.pan;
				this.wleft = Math.cos(this.pan * .5 * Math.PI);
				this.wright = Math.sin(this.pan * .5 * Math.PI);
			}
		}
		else if (!this.noEffect) {
			// scriptlet dell'audio effect: compila, collauda e riferisce l'esito
			if (d.type === 'custom-effect') {
				const res = customEffect.setup(d.scripts);
				this.port.postMessage(Object.assign({ type: 'custom-effect-result', id: d.id }, res));
			}
			if (d.type === 'custom-effect-off') {
				customEffect.reset();
			}
			if (d.type === 'custom-effect-params') {
				const res = customEffect.setParams(d.value);
				if (!res.ok)
					this.port.postMessage(Object.assign({ type: 'custom-effect-error' }, res));
			}
			// posizione col motion applicato (cx/cy): non rilancia onChange
			if (d.type === 'custom-effect-motion') {
				const res = customEffect.setMotion(d.value);
				if (!res.ok)
					this.port.postMessage(Object.assign({ type: 'custom-effect-error' }, res));
			}
		}
	}

	monitor() {
		if (this.time_acc > this.max_time_acc)
			this.max_time_acc = this.time_acc;
		this.port.postMessage({
			type: 'monitor', data: {
				time_acc: this.time_acc, max_time_acc: this.max_time_acc,
				osc_time_acc: this.osc_time_acc, effect_time_acc: this.effect_time_acc,
				delay_time_acc: this.delay_time_acc, call_max_ms: this.call_max_ms,
				// eco dei due flag di debug: nel pannello si vede lo stato vero
				// qui dentro, non quello dei bottoni - se non cambia, il
				// messaggio 'set' non sta arrivando al worklet
				framesEnabled: this.framesEnabled, audioEnabled: this.audioEnabled,
				// frame in ritardo: wrap in cui la coda dei frame era vuota e si e'
				// ripetuto l'ultimo frame (il glitch da frame duplicato). Contatore
				// cumulativo, non azzerato: se sale mentre si guarda, sta glitchando
				frames_starved: this.frameStarved,
				frames_received: this.framesReceived,
				frames_dropped: this.framesDropped,
				// i tassi al secondo, quelli da leggere: wraps_s e' quanti frame
				// servono, received_s quanti ne arrivano, starved_s quanti mancano
				// all'appello e dropped_s quanti se ne buttano
				wraps_s: this.wrapsInSecond,
				received_s: this.receivedInSecond,
				starved_s: this.starvedInSecond,
				dropped_s: this.droppedInSecond,
				frames_queued: this.frameQueue.length,
				// render quantum nell'ultimo secondo e raffica piu' lunga vista:
				// ~375/s a 48kHz, e sul desktop la raffica e' 1 o 2
				quanta_s: this.quantaInSecond,
				max_quanta_burst: this.maxQuantaBurst,
			}
		});
		this.time_acc = 0;
		this.wrapsInSecond = 0;
		this.starvedInSecond = 0;
		this.receivedInSecond = 0;
		this.droppedInSecond = 0;
		this.quantaInSecond = 0;
		this.maxQuantaBurst = 0;
		this.osc_time_acc = 0;
		this.effect_time_acc = 0;
		this.delay_time_acc = 0;
		this.call_max_ms = 0;
	}

	/**
	 * Questo metodo viene chiamato dal motore audio del browser ogni volta
	 * che ha bisogno di un nuovo blocco di campioni audio.
	 * @param {Array} inputs - Array di input (non usato qui)
	 * @param {Array} outputs - Array di output che dobbiamo riempire
	 * @param {Object} parameters - Parametri audio (non usato qui)
	 * @returns {boolean} - true per mantenere attivo il processore
	 */
	process(inputs, outputs, parameters) {
		// performance non e' garantita in AudioWorkletGlobalScope (non e' nel
		// WorkletGlobalScope di spec, e su alcuni browser mobile manca davvero -
		// "performance is not defined"): Date.now() e' un builtin JS puro,
		// disponibile ovunque, e la risoluzione al ms basta per un monitor
		// aggregato al secondo
		const t0 = Date.now();
		this.quantaInSecond++;
		if (t0 == this.lastProcessMs)
			this.quantaBurst++;
		else {
			if (this.quantaBurst > this.maxQuantaBurst)
				this.maxQuantaBurst = this.quantaBurst;
			this.quantaBurst = 1;
			this.lastProcessMs = t0;
		}
		const wetOuput = outputs[VOCODER_OUTPUT];
		const wetLeft = wetOuput[0];
		const wetRight = wetOuput[1];
		const len = wetLeft.length;

		// bottone "audio" del pannello debug: salta tutta la generazione audio
		// (overlap-add, effetto, delay) e al suo posto mette due sinusoidi di
		// frequenza diversa su L e R - un tono continuo rende udibile qualunque
		// interruzione del flusso audio, cosa che il silenzio non farebbe.
		// Il monitor continua a partire lo stesso, altrimenti il pannello si
		// congelerebbe proprio mentre si guarda l'effetto del bypass
		if (!this.audioEnabled) {
			// il bottone puo' essere premuto prima di init(): senza fallback sul
			// sample rate l'incremento di fase sarebbe NaN e uscirebbe NaN
			const sr = this.sampleRate || 48000;
			const dphL = 2 * Math.PI * TEST_TONE_LEFT_HZ / sr;
			const dphR = 2 * Math.PI * TEST_TONE_RIGHT_HZ / sr;
			for (let i = 0; i < len; i++) {
				this.testPhLeft += dphL;
				if (this.testPhLeft > Math.PI)
					this.testPhLeft -= 2 * Math.PI;
				this.testPhRight += dphR;
				if (this.testPhRight > Math.PI)
					this.testPhRight -= 2 * Math.PI;
				wetLeft[i] = TEST_TONE_AMP * Math.sin(this.testPhLeft);
				wetRight[i] = TEST_TONE_AMP * Math.sin(this.testPhRight);
			}
			this.sampleCount += len;
			if (this.sampleCount >= this.nextMonitorSample) {
				this.monitor();
				this.nextMonitorSample = this.sampleCount + this.sampleRate;
			}
			return true;
		}

		// scratch del render quantum, riusati blocco dopo blocco (la dimensione
		// e' quasi sempre la stessa, ma non e' garantita: si riallocano solo se
		// cambia)
		if (!this.blockInput || this.blockInput.length < len) {
			this.blockInput = new Float32Array(len);
			this.blockOutL = new Float32Array(len);
			this.blockOutR = new Float32Array(len);
		}
		const input = this.blockInput;
		const outL = this.blockOutL;
		const outR = this.blockOutR;

		for (let i = 0; i < len; i++) {
			outL[i] = input[i] * this.wleft;
			outR[i] = input[i] * this.wright;
		}

		for (let i = 0; i < len; i++) {
			let oscOutSample = 0;
			for (let outFrame of this.outFrames)
				oscOutSample += outFrame.getSample();
			input[i] = oscOutSample;
		}
		const t1 = Date.now();

		// blockOutL/R sono scratch riusati, non azzerati dal motore audio come
		// gli output veri: se uno scriptlet esce presto (un return residuo del
		// vecchio contratto uscirebbe dall'intero blocco, non dalla singola
		// iterazione - setup() lo respinge, ma per sicurezza lo copre anche qui)
		// il blocco resta silenzioso invece di ripetere avanzi del blocco precedente
		// outL.fill(0);
		// outR.fill(0);

		// diagnostica ?noeffect: pan cablato, customEffect.processBlock() (quindi
		// ogni scriptlet compilato, incluso il fallback col pan di default) non
		// gira proprio - v. app-shell.js/model.js
		if (this.noEffect) {
			for (let i = 0; i < len; i++) {
				outL[i] = input[i] * this.wleft;
				outR[i] = input[i] * this.wright;
			}
		}
		// un'unica chiamata per blocco: lo scriptlet utente gira dentro
		// customEffect (v. custom-effect.js), non piu' un attraversamento del
		// confine worklet -> custom-effect per ogni campione
		else try {
			customEffect.processBlock(input, outL, outR, this.sampleCount);
		}
		catch (e) {
			customEffect.reset();
			outL.fill(0);
			outR.fill(0);
			this.port.postMessage({
				type: 'custom-effect-error',
				script: 'process',
				message: `${e.name || 'Error'}: ${e.message}\n\nscriptlet: process\n\n${e.stack || ''}`
			});
			console.log(e);
		}
		const t2 = Date.now();

		for (let i = 0; i < len; i++) {
			let delOut = doDelay(outL[i], outR[i]);
			wetLeft[i] = delOut[0];
			wetRight[i] = delOut[1];
		}
		this.sampleCount += len;

		const t3 = Date.now();
		this.osc_time_acc += t1 - t0;
		this.effect_time_acc += t2 - t1;
		this.delay_time_acc += t3 - t2;
		const callMs = t3 - t0;
		this.time_acc += callMs;
		if (callMs > this.call_max_ms)
			this.call_max_ms = callMs;
		//console.log(`Block processing time: ${callMs} ms`);

		if (this.sampleCount >= this.nextMonitorSample) {
			this.monitor();
			this.nextMonitorSample = this.sampleCount + this.sampleRate;
		}

		return true; // Continua a processare
	}
}


registerProcessor('phase-vocoder-processor', Vocoder);
