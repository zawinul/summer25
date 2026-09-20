// recorder.worklet.js - registra il solo segnale stereo in uscita dagli effetti.
// Il worklet non ha output: si limita a inoltrare i blocchi al main thread
// (record.js) quando la registrazione e' attiva.

class RecorderProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this.recording = false;

		// Messaggi dal main thread: { command: 'start' | 'stop' }
		this.port.onmessage = (e) => {
			const cmd = e.data && e.data.command;
			if (cmd === 'start')
				this.recording = true;
			else if (cmd === 'stop')
				this.recording = false;
		};
	}

	process(inputs /*, outputs */) {
		if (!this.recording) return true;

		const input = inputs[0] || [];
		const left = input[0];
		if (!left) return true; // nessun ingresso connesso in questo blocco
		const right = input[1] || left; // fallback mono -> due canali uguali

		this.port.postMessage({
			type: 'data',
			left: left.slice(),
			right: right.slice()
		});

		return true;
	}
}

registerProcessor('s25-recorder-worklet', RecorderProcessor);
