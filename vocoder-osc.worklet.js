
console.log('in vocoder oscillator worklet');

import { clearDelay, setupDelay, doDelay, initDelay }  from './stereo-delay.js';
import { effect } from './audio-effect.js';
import { customEffect } from './custom-effect.js';
console.log('effect', effect);
const VOCODER_DRY_OUTPUT = 0;
const VOCODER_WET_OUTPUT = 1;

let sampleRate;


class Vocoder extends AudioWorkletProcessor {

	constructor() {
		super();
		this.sampleCount = 0;
		this.port.onmessage = event => this.onMessage(event);
		this.port.postMessage({ type: 'created' });
	}

	init(fftSize, overlap, _sampleRate) {
		this.fftSize = fftSize;
		this.overlap = overlap;
		this.sampleRate = sampleRate = _sampleRate;
		this.outFrames = [];
		this.pan = .5;
		initDelay(sampleRate, 3 * sampleRate);
		effect.init(sampleRate);
		customEffect.init(sampleRate);
		this.sampleCount = 0;
		for (let i = 0; i < overlap; i++)
			this.outFrames[i] = this.createOutBuffer(fftSize, i * fftSize / overlap);

		this.lastFrame = new Float32Array(fftSize).fill(0);
		this.port.postMessage({ type: 'initialized' });
	}

	askForANewFrame() {
		this.port.postMessage({ type: 'new-frame-request' });
	}

	createOutBuffer(size, initialPh) {
		let oscillator = this;
		let ph = initialPh;
		let data = new Float32Array(size).fill(0);
		function getSample() {
			let ret = data[ph];
			ph++;
			if (ph >= data.length) {
				ph = 0;
				data.set(oscillator.lastFrame);
				oscillator.askForANewFrame();
			}
			return ret;
		}
		return { ph, data, getSample }
	}


	async onMessage(event) {
		let d = event.data;
		if (d.type == 'init') {
			this.init(d.fftSize, d.overlap, d.sampleRate);
			this.port.postMessage({ type: 'initialized' });
		}
		if (d.type === 'set') {
			Object.assign(this, d.value);
			if (d.clearDelay)
				clearDelay();
			this.panLeft = Math.cos(this.pan * Math.PI / 2);
			this.panRight = Math.sin(this.pan * Math.PI / 2);
			console.log(`pan: ${this.pan}, left: ${this.panLeft}, right: ${this.panRight}`);
		}

		if (d.type === 'new-frame') {
			this.lastFrame.set(d.data)
		}
		if (d.type === 'dump-request') {
			this.port.postMessage({ type: 'dump', data: { frames: this.outFrames, lastFrame: this.lastFrame } });
		}
		if (d.type === 'set-delay') {
			setupDelay(d.value);
		}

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


	/**
	 * Questo metodo viene chiamato dal motore audio del browser ogni volta
	 * che ha bisogno di un nuovo blocco di campioni audio.
	 * @param {Array} inputs - Array di input (non usato qui)
	 * @param {Array} outputs - Array di output che dobbiamo riempire
	 * @param {Object} parameters - Parametri audio (non usato qui)
	 * @returns {boolean} - true per mantenere attivo il processore
	 */
	process(inputs, outputs, parameters) {
		const dryOutput = outputs[VOCODER_DRY_OUTPUT];
		const wetOuput = outputs[VOCODER_WET_OUTPUT];
		const wetLeft = wetOuput[0];
		const wetRight = wetOuput[1];
		const dryMono = dryOutput[0];

		// il try avvolge l'intero blocco, non il singolo campione: se lo scriptlet
		// utente esplode si perde un blocco, l'effetto custom si spegne e l'audio
		// riparte dall'effetto di default invece di fermarsi
		const custom = customEffect.isReady();
		try {
			for (let i = 0; i < wetLeft.length; i++) {
				let oscOutSample = 0;
				for (let outFrame of this.outFrames)
					oscOutSample += outFrame.getSample();

				dryMono[i] = oscOutSample;
				let left = oscOutSample * this.panLeft;
				let right = oscOutSample * this.panRight;
				let effected = custom
					? customEffect.process(left, right, this.sampleCount++)
					: effect.process([left, right]);
				let delOut = doDelay(effected[0], effected[1]);
				wetLeft[i] = delOut[0];
				wetRight[i] = delOut[1];
			}
		}
		catch (e) {
			customEffect.reset();
			this.port.postMessage({
				type: 'custom-effect-error',
				script: 'process',
				message: `${e.name || 'Error'}: ${e.message}\n\nscriptlet: process\n\n${e.stack || ''}`
			});
		}
		return true; // Continua a processare
	}
}


registerProcessor('phase-vocoder-processor', Vocoder);
