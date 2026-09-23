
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
		customEffect.init(sampleRate);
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

	createOutBuffer(size, i, initialPh) {
		let oscillator = this;
		let ph = initialPh;
		let data = new Float32Array(size).fill(0);
		function getSample() {
			let ret = data[ph];
			ph++;
			if (ph >= data.length) {
				ph = 0;
				data.set(oscillator.lastFrame);
				//if (i==0 || i==2)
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
			Object.assign(this, d.value);
			if (d.clearDelay)
				clearDelay();
		}

		if (d.type === 'new-frame') {
			this.lastFrame.set(d.data)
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
				framesEnabled: this.framesEnabled, audioEnabled: this.audioEnabled
			}
		});
		this.time_acc = 0;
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
