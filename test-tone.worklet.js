// test-tone.worklet.js - v. test-tone.html
// Una sinusoide e niente altro. Serve a capire se i click vengono dal percorso
// audio del dispositivo invece che dal nostro vocoder: qui non c'e' worker, non
// c'e' overlap-add, non ci sono effetti, e nessuno ha scadenze da rispettare.
// Misura anche il ritardo fra una process() e l'altra: se il thread audio viene
// servito in ritardo, il buffer di uscita si svuota - ed e' il click.

class Tone extends AudioWorkletProcessor {

	constructor() {
		super();
		this.ph = 0;
		this.hz = 220;
		this.amp = .2;
		// diagnostica delle pause fra chiamate: gap_max e' la pausa piu' lunga
		// vista nell'ultimo secondo, quanta_s quante chiamate ci sono state
		this.lastMs = 0;
		this.gapMax = 0;
		this.quanta = 0;
		this.sampleCount = 0;
		this.nextReport = sampleRate;
		this.port.onmessage = e => {
			if (e.data.hz)
				this.hz = e.data.hz;
		};
	}

	process(inputs, outputs) {
		const out = outputs[0];
		const len = out[0].length;

		const t = Date.now();
		if (this.lastMs) {
			const gap = t - this.lastMs;
			if (gap > this.gapMax)
				this.gapMax = gap;
		}
		this.lastMs = t;
		this.quanta++;

		const dph = 2 * Math.PI * this.hz / sampleRate;
		for (let i = 0; i < len; i++) {
			this.ph += dph;
			if (this.ph > Math.PI)
				this.ph -= 2 * Math.PI;
			const v = this.amp * Math.sin(this.ph);
			for (let ch = 0; ch < out.length; ch++)
				out[ch][i] = v;
		}

		this.sampleCount += len;
		if (this.sampleCount >= this.nextReport) {
			this.nextReport = this.sampleCount + sampleRate;
			this.port.postMessage({
				type: 'monitor',
				// il blocco vero passato dal motore audio: su alcuni dispositivi non
				// e' 128, e cambia il conto delle chiamate al secondo
				block: len, quanta_s: this.quanta, gap_max_ms: this.gapMax
			});
			this.quanta = 0;
			this.gapMax = 0;
		}
		return true;
	}
}

registerProcessor('test-tone', Tone);
