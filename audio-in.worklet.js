// audio-in.worklet.js - cattura l'ingresso audio del browser (v. audio-in.js).
// Il worklet non ha output: raccoglie BLOCK campioni stereo e li manda
// direttamente al worker del vocoder, su una MessagePort ricevuta dal main
// thread ({ type: 'port' }). Il main thread non vede passare l'audio: e' gia'
// lui il punto debole del percorso dei frame (v. AUDIO.md).
// Un ingresso mono arriva gia' duplicato su L e R (channelInterpretation
// 'speakers' sul nodo).

const BLOCK = 512;	// ~11ms a 48kHz: 4 quanti di render per messaggio

class AudioInProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this.out = null;
		this.left = new Float32Array(BLOCK);
		this.right = new Float32Array(BLOCK);
		this.fill = 0;

		this.port.onmessage = (e) => {
			const type = e.data && e.data.type;
			if (type === 'port')
				this.out = e.ports[0];
			else if (type === 'close') {
				if (this.out)
					this.out.close();
				this.out = null;
			}
		};
	}

	process(inputs /*, outputs */) {
		const input = inputs[0] || [];
		const left = input[0];
		if (!left || !this.out)
			return true;
		const right = input[1] || left;

		let i = 0;
		while (i < left.length) {
			const n = Math.min(left.length - i, BLOCK - this.fill);
			this.left.set(left.subarray(i, i + n), this.fill);
			this.right.set(right.subarray(i, i + n), this.fill);
			this.fill += n;
			i += n;
			if (this.fill == BLOCK) {
				this.out.postMessage({ left: this.left, right: this.right },
					[this.left.buffer, this.right.buffer]);
				this.left = new Float32Array(BLOCK);
				this.right = new Float32Array(BLOCK);
				this.fill = 0;
			}
		}
		return true;
	}
}

registerProcessor('s25-audio-in', AudioInProcessor);
