// record.js - registrazione dell'uscita stereo degli effetti, con
// visualizzazione grafica dell'onda su canvas.
// Si registra un solo segnale (lo stereo che va al destination). getMono() lo
// da' in mono a chi lo usa come sorgente X o Y (v. model.recordToWave).

// Costanti di configurazione
const drawPow = .5; // potenza usata per la visualizzazione
const SLICESIZE = 100000; // dimensione di una singola slice

/**
 * Inizializza il registratore audio e la gestione del canvas.
 * @param {AudioContext} audioContext - contesto Web Audio
 * @param {HTMLCanvasElement} canvas - canvas per la visualizzazione
 */
async function initRecorder(audioContext, canvas) {
	if (!window.APP_NO_RECORD)
		await audioContext.audioWorklet.addModule(window.assetUrl('recorder.worklet.js'));

	// Buffer di registrazione (catene di slice)
	let recLeft, recRight;
	let recCursor; // posizione corrente nel buffer

	// Stati
	let recording = false;
	let stopped = false;
	// il canvas e' dimensionato dal CSS: senza allineare il buffer di disegno
	// resterebbe al default 300x150, e il grafico uscirebbe stirato
	if (canvas.clientWidth)
		canvas.width = Math.round(canvas.clientWidth);
	if (canvas.clientHeight)
		canvas.height = Math.round(canvas.clientHeight);
	let graphLen = canvas.width; // lunghezza del grafico in pixel
	let graphMin = new Float32Array(graphLen).fill(0);
	let graphMax = new Float32Array(graphLen).fill(0);

	// Gestione della dimensione dinamica
	let lastRecording;
	let lastRecCursor = -1;
	let drawSize;

	// Debug - esposti su window per la console
	window.graphMin = graphMin;
	window.graphMax = graphMax;

	/**
	 * AudioWorkletNode: un solo ingresso stereo, nessuna uscita.
	 */
	let node = null;
	if (!window.APP_NO_RECORD) {
		node = new AudioWorkletNode(audioContext, 's25-recorder-worklet', {
			numberOfInputs: 1,
			numberOfOutputs: 0,
			channelCount: 2,
			channelCountMode: 'explicit',
			channelInterpretation: 'speakers'
		});
		// Gestore dei messaggi dal worklet
		node.port.onmessage = evt => onRecorderMessage(evt);
	}

	/**
	 * Crea una nuova slice vuota
	 * @returns {Float32Array}
	 */
	function newSlice() {
		return new Float32Array(SLICESIZE).fill(0);
	}

	/**
	 * Scrive un valore in una posizione della catena di slice
	 * @param {number} value - valore da scrivere
	 * @param {Array<Float32Array>} chain - catena di slice
	 * @param {number} pos - posizione globale
	 */
	function write(value, chain, pos) {
		let sliceIndex = Math.floor(pos / SLICESIZE);
		while (sliceIndex >= chain.length)
			chain.push(newSlice());

		let slicePos = pos % SLICESIZE;
		chain[sliceIndex][slicePos] = value;
	}

	/**
	 * Legge un valore da una posizione della catena di slice
	 * @param {Array<Float32Array>} chain - catena di slice
	 * @param {number} pos - posizione globale
	 * @returns {number} - valore letto
	 */
	function read(chain, pos) {
		let sliceIndex = Math.floor(pos / SLICESIZE);
		if (sliceIndex >= chain.length)
			return 0; // fuori spazio (non dovrebbe succedere)
		let slicePos = pos % SLICESIZE;
		return chain[sliceIndex][slicePos];
	}

	/**
	 * Azzera lo stato del registratore e prepara una nuova registrazione
	 */
	function clear() {
		recLeft = [newSlice()];
		recRight = [newSlice()];
		drawSize = 60 * audioContext.sampleRate;

		recCursor = 0;
		graphMin.fill(0);
		graphMax.fill(0);
	}
	clear();

	/**
	 * Gestisce i messaggi dal worklet: accumula i campioni e aggiorna il grafico
	 * @param {Object} evt - evento dal worklet
	 */
	function onRecorderMessage(evt) {
		let d = evt.data;
		if (d.type != 'data' || !recording) return;

		const left = d.left;
		const right = d.right;
		const n = left.length; // stessa lunghezza per i due canali

		for (let i = 0; i < n; i++) {
			const writePosition = recCursor + i;
			const gpos = Math.round(writePosition * graphLen / drawSize);

			write(left[i], recLeft, writePosition);
			write(right[i], recRight, writePosition);

			graphMin[gpos] = Math.min(graphMin[gpos], left[i], right[i]);
			graphMax[gpos] = Math.max(graphMax[gpos], left[i], right[i]);
		}

		recCursor = recCursor + n;

		// Se il buffer grafico e' pieno, allarga di meta' la finestra disegnata
		if (recCursor >= drawSize) {
			console.log('incrementDrawSize: ' + drawSize + ' -> ' + (drawSize * 1.5));
			drawSize = Math.round(drawSize * 1.5);
			const relPos = Math.round(graphLen / 1.5);
			graphMin.fill(0, relPos);
			graphMax.fill(0, relPos);
			redrawOldSamples();
		}
	}

	/**
	 * Ridisegna i campioni gia' registrati sul nuovo drawSize, a pezzi per non
	 * bloccare il thread
	 */
	function redrawOldSamples(end = drawSize) {
		let cur = 0;

		function updateSection() {
			console.log('Redrawing samples: ' + cur + ' / ' + end);
			for (let j = 0; j < 10000; j++) {
				const wpos = cur++;
				const gpos = Math.round(wpos * graphLen / drawSize);
				const l = read(recLeft, wpos);
				const r = read(recRight, wpos);
				graphMin[gpos] = Math.min(graphMin[gpos], l, r);
				graphMax[gpos] = Math.max(graphMax[gpos], l, r);

				if (cur >= end) return;
			}
			setTimeout(updateSection, 1);
		}
		setTimeout(updateSection, 1);
	}

	/**
	 * Riallinea il grafico alla dimensione corrente del canvas (dimensionato
	 * dal CSS, quindi cambia a ogni resize della finestra) e ricostruisce
	 * graphMin/graphMax dai campioni gia' registrati.
	 */
	function resize() {
		let cw = Math.round(canvas.clientWidth), ch = Math.round(canvas.clientHeight);
		if (!cw || !ch)
			return;
		if (canvas.width != cw)
			canvas.width = cw;
		if (canvas.height != ch)
			canvas.height = ch;
		lastRecCursor = -1; // forza il ridisegno: il resize ha ripulito il canvas
		if (cw == graphLen)
			return;
		graphLen = cw;
		graphMin = new Float32Array(graphLen).fill(0);
		graphMax = new Float32Array(graphLen).fill(0);
		redrawOldSamples(recCursor);
	}

	/**
	 * Disegna sul canvas la forma d'onda registrata
	 */
	function drawRecorder() {
		if (recCursor == lastRecCursor && lastRecording == recording) return;
		lastRecCursor = recCursor;
		lastRecording = recording;

		// funzione potenza per una scala visiva piu' rappresentativa
		const p = (y) => y < 0 ? -Math.pow(-y, drawPow) : Math.pow(y, drawPow);

		let ctx = canvas.getContext('2d');
		ctx.clearRect(0, 0, canvas.width, canvas.height);
		ctx.fillStyle = 'black';

		let cy = canvas.height / 2; // centro Y
		let hy = -canvas.height / 2; // scala

		for (let i = 0; i < graphLen; i++) {
			let y1 = p(graphMin[i]);
			let y2 = p(graphMax[i]);
			ctx.fillRect(i, cy + hy * y1, 1, (y2 - y1) * hy);
		}
	}

	/**
	 * Loop di disegno (~3 fps)
	 */
	async function drawRecorderLoop() {
		while (!stopped) {
			try {
				drawRecorder();
			} catch (e) {
				console.log('drawRecorderLoop error: ' + e);
			}
			await new Promise(resolve => setTimeout(resolve, 333));
		}
	}
	drawRecorderLoop();

	/**
	 * Scrive una stringa dentro un DataView
	 * @param {DataView} view - DataView di destinazione
	 * @param {number} offset - posizione iniziale
	 * @param {string} string - stringa da scrivere
	 */
	function writeString(view, offset, string) {
		for (let i = 0; i < string.length; i++) {
			view.setUint8(offset + i, string.charCodeAt(i));
		}
	}

	/**
	 * Audio registrato, in mono (media dei due canali)
	 * @returns {Float32Array}
	 */
	function getMono() {
		const out = new Float32Array(recCursor);
		for (let i = 0; i < recCursor; i++)
			out[i] = (read(recLeft, i) + read(recRight, i)) * .5;
		return out;
	}

	/**
	 * Crea il file WAV stereo con l'audio registrato
	 * @returns {Blob} - blob audio in formato WAV
	 */
	function createWavFile() {
		const len = recCursor;

		// intestazione WAV
		const sampleRate = audioContext.sampleRate;
		const numChannels = 2; // stereo
		const bitsPerSample = 16;
		const blockAlign = numChannels * bitsPerSample / 8;
		const byteRate = sampleRate * blockAlign;
		const dataLength = len * blockAlign;

		const buffer = new ArrayBuffer(44 + dataLength);
		const view = new DataView(buffer);

		let offset = 0;

		// --- RIFF HEADER ---
		writeString(view, offset, "RIFF"); offset += 4;
		view.setUint32(offset, 36 + dataLength, true); offset += 4; // dimensione file - 8
		writeString(view, offset, "WAVE"); offset += 4;

		// --- subchunk fmt ---
		writeString(view, offset, "fmt "); offset += 4;
		view.setUint32(offset, 16, true); offset += 4; // dimensione header PCM
		view.setUint16(offset, 1, true); offset += 2;  // formato PCM = 1
		view.setUint16(offset, numChannels, true); offset += 2;
		view.setUint32(offset, sampleRate, true); offset += 4;
		view.setUint32(offset, byteRate, true); offset += 4;
		view.setUint16(offset, blockAlign, true); offset += 2;
		view.setUint16(offset, bitsPerSample, true); offset += 2;

		// --- subchunk data ---
		writeString(view, offset, "data"); offset += 4;
		view.setUint32(offset, dataLength, true); offset += 4;

		// interleaving + conversione float -> int16
		for (let i = 0; i < len; i++) {
			const sampleLeft = Math.max(-1, Math.min(1, read(recLeft, i)));
			const sampleRight = Math.max(-1, Math.min(1, read(recRight, i)));

			view.setInt16(offset, sampleLeft * 0x7fff, true); offset += 2;
			view.setInt16(offset, sampleRight * 0x7fff, true); offset += 2;
		}

		return new Blob([buffer], { type: "audio/wav" });
	}

	/**
	 * Scarica la registrazione come file WAV
	 */
	function downloadBlob() {
		const blob = createWavFile();
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		a.href = url;
		a.download = 'summer25.out.wav';
		a.click();
		URL.revokeObjectURL(url);
	}

	/**
	 * Avvia/ferma la registrazione. Il flag va tenuto allineato con quello del
	 * worklet, che invia i blocchi solo quando e' attivo.
	 * @param {boolean} on
	 */
	function setRecording(on) {
		recording = !!on;
		if (node)
			node.port.postMessage({ command: recording ? 'start' : 'stop' });
	}

	// Ferma il loop di disegno e stacca il worklet - chiamata da model.cleanup()
	// prima di chiudere l'AudioContext (v. model.js).
	function stop() {
		stopped = true;
		setRecording(false);
		if (node) {
			node.port.onmessage = null;
			node.disconnect();
		}
	}

	return {
		node,
		isRecording: () => recording,
		resize,
		setRecording,
		getLength: () => recCursor,
		getMono,
		createWavFile,
		downloadBlob,
		clear,
		stop
	}
}
