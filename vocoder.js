// Worker per il vocoder - vocoder.js
console.log('Vocoder Worker avviato');
importScripts("fft.js");
importScripts("common.js");
importScripts("contour.js");
importScripts("contour-key.js");
importScripts("custom-merge.js");

let requested = false;
let processing = false;
let n_requested = 0;
let n_delivered = 0;
// diagnostica ?nomerge (v. app-shell.js/model.js): true esclude del tutto
// customMerge.doIt(), niente compilazione new Function ne' oggetti emit -
// mergeFrame() usa un crossfade cablato al posto suo
let noMerge = false;

// monitor per il pannello debug: tempo speso in customMerge.doIt() nell'ultimo
// secondo/picco, piu' heap e un contatore di cali di heap (indizio indiretto
// di garbage collection - non esiste un evento diretto per "e' appena girato
// il GC", ne' qui ne' altrove)
let mergeTimeAcc = 0;
let mergeMaxTimeAcc = 0;
// mergeMaxTimeAcc e' il picco della SOMMA per secondo, non della singola
// chiamata (v. lo stesso problema nel worklet, vocoder-osc.worklet.js): un
// secondo puo' sommare poco e contenere comunque un singolo doIt() che da
// solo ha superato l'intervallo fra due frame (hopSize/sampleRate, ~21ms coi
// valori correnti) e fatto ripetere l'ultimo frame buono all'oscillatore -
// mergeCallMaxMs e' quella singola chiamata piu' lenta vista nel secondo
let mergeCallMaxMs = 0;
let nextMonitorTime = 0;
let lastHeapSize = null;
let gcDropCount = 0;

function reportMonitor() {
	if (mergeTimeAcc > mergeMaxTimeAcc)
		mergeMaxTimeAcc = mergeTimeAcc;
	const data = {
		time_acc: mergeTimeAcc, max_time_acc: mergeMaxTimeAcc,
		call_max_ms: mergeCallMaxMs
	};
	// performance.memory: estensione solo Chrome/Blink, non standard - qui
	// siamo pero' in un Worker classico (non l'AudioWorklet, dove performance
	// stessa manca su alcuni browser mobile), quindi puo' benissimo esistere
	if (typeof performance !== 'undefined' && performance.memory) {
		const heap = performance.memory.usedJSHeapSize;
		data.heap_mb = heap / (1024 * 1024);
		if (lastHeapSize !== null && heap < lastHeapSize)
			gcDropCount++;
		lastHeapSize = heap;
		data.gc_drops = gcDropCount;
	}
	self.postMessage({ type: 'monitor', data });
	mergeTimeAcc = 0;
	mergeCallMaxMs = 0;
}


let sampleRate;
let currentBuffer = null;

let fftSize;
let overlap;
let hopSize;

let spectralDataRequested = false;
let transformDataRequested = false;
let dumpData;

let window;

let inparams = {
	targetx: 0,
	targety: 0,
	dragging: false,
	traction: 0,
	mergeMix: .5,

	speedx: 0,
	speedy: 0,

	lfoxamp: 0,
	lfoyamp: 0,
	lfofreq: 0,
	speedmultx: 1,
	speedmulty: 1,

	lfowave: LFOWAVE_SINE,
	lfodeltaph: 0,

	// contourBands:120,
	// contourSmooth: 5,

	scale: 1,
	steps: 0,

	transposeX: 0,
	transposeY: 0,
	transposeM: 0,
}
let spectralTransformPoints = [[0, 0], [1, 1]];

let outparams = {
	posx: 0,
	posy: 0,
	maxdist: 0,
	lfoph: 0,
	xlfonorm: 0,
	ylfonorm: 0,
	lfox: 0,
	lfoy: 0,
	incx: 0,
	incy: 0,
};



let mergeFrameSpace;
let emptyFrame;
let emptyWave;
let waveY, waveX;
let outBuffer;



function log() {
	let pars = ['voc-worker'];
	for (let i = 0; i < arguments.length; i++) {
		pars.push(arguments[i]);
	}
	console.log.apply(console, pars);
}

async function init() {
	log('in vocoder init');

	const lib = initCommon(fftSize, overlap, sampleRate);
	Object.assign(self, lib);

	customMerge.init(fftSize, overlap, sampleRate);
	window = createHammingWindow(fftSize);

	outBuffer = new Float32Array(fftSize);

	mergeFrameSpace = {
		magnitudes: new Float32Array(fftSize / 2 + 1),
		phaseDeviation: new Float32Array(fftSize / 2 + 1)
	}

	emptyFrame = {
		magnitudes: new Float32Array(fftSize / 2 + 1).fill(0),
		phaseDeviation: new Float32Array(fftSize / 2 + 1).fill(0)
	}

	emptyWave = {
		getAnalizedFrame: function () {
			return emptyFrame;
		}
	}
	waveX = emptyWave;
	waveY = emptyWave;

	dumpData = {
		ampx: new Float32Array(fftSize / 2 + 1).fill(0),
		ampy: new Float32Array(fftSize / 2 + 1).fill(0),
		ampm: new Float32Array(fftSize / 2 + 1).fill(0),
		pretransAmp: new Float32Array(fftSize / 2 + 1).fill(0),
		pretransFreq: new Float32Array(fftSize / 2 + 1).fill(0),
		posttransAmp: new Float32Array(fftSize / 2 + 1).fill(0),
		posttransFreq: new Float32Array(fftSize / 2 + 1).fill(0),
	};

		

}

function incrementPosition() {
	let enabled = inparams['enable-linear'] === undefined || inparams['enable-linear'];
	outparams.maxdist = tractionRescale(inparams.traction);

	if (inparams.dragging) {
		let dx = inparams.targetx - outparams.posx;
		let dy = inparams.targety - outparams.posy;
		if (inparams.traction < 1) {
			const dist = Math.sqrt(dx * dx + dy * dy);
			outparams.dist = dist;
			let md = outparams.maxdist;
			md *= dist * dist;
			let f = dist > md ? md / dist : 1;
			if (dist > md) {
				dx *= f;
				dy *= f;
			}
		}
		outparams.posx = clip(outparams.posx + dx, 0, 1);
		outparams.posy = clip(outparams.posy + dy, 0, 1);
	}
	else if (enabled) {
		let incx = linearSpeedRescale(inparams.speedx);
		let incy = linearSpeedRescale(inparams.speedy);
		outparams.incx = waveX ? incx * (fftSize / overlap) / waveX.len : 0;
		outparams.incy = waveY ? incy * (fftSize / overlap) / waveY.len : 0;
		outparams.posx += outparams.incx;
		outparams.posy += outparams.incy;

		if (outparams.posx < 0) outparams.posx += 1;
		if (outparams.posx >= 1) outparams.posx -= 1;
		if (outparams.posy < 0) outparams.posy += 1;
		if (outparams.posy >= 1) outparams.posy -= 1;
	}

}

let ph = 0;
function computeLfo() {
	let enabled = inparams['enable-cyclic'] === undefined || inparams['enable-cyclic'];
	if (!enabled) {
		outparams.lfox = 0;
		outparams.lfoy = 0;
		return;
	}
	let spedhz = outparams.lfoHz = lfoSpeedRescale(inparams.lfofreq);
	let period = hopSize / sampleRate;
	let lfospeed = spedhz * period * 2 * Math.PI;

	ph += lfospeed;
	let v = ph;
	if (inparams.steps != 0) {
		let slice = 2 * Math.PI / inparams.steps;
		v = ph / slice;
		v = Math.round(v) % inparams.steps;
		v = v * slice;
	}
	outparams.lfoph = v = normalize(v);
	let xamp = lfoAmpRescale(inparams.lfoxamp);
	let yamp = lfoAmpRescale(inparams.lfoyamp);
	let newX = lfowaveX(inparams.lfowave, v * inparams.speedmultx, inparams.lfodeltaph) * xamp;
	let newY = lfowaveY(inparams.lfowave, v * inparams.speedmulty, inparams.lfodeltaph) * yamp;
	let glide = Math.pow(.5, inparams.lfostepglide*8);
	outparams.lfox += (newX - outparams.lfox) * glide;
	outparams.lfoy += (newY - outparams.lfoy) * glide;
}


// posizione (in banda, non arrotondata) sull'asse log corrispondente al
// pixel p di un grafico largo `size`: l'inversa della mappatura banda -> pixel
// usata piu' sotto per x/y/m, cosi' le curve di contour restano allineate
// alle barre sotto di loro.
function pixelToBand(p, size, bandCount) {
	if (p <= 0)
		return 0;
	let band = Math.exp(Math.log(p) * Math.log(bandCount) / Math.log(size));
	return Math.min(band, bandCount - 1);
}

function getGraphData(size, data) {
	let ret = getGraphData.ret;
	let pos = getGraphData.pos;
	let bandCount = fftSize / 2 + 1;

	for (let key in data) {
		let src = data[key];

		// cx/cy/cm: non un array di banda ma una funzione di contour (freq ->
		// ampiezza) assegnata da contourDisplay - si valuta un punto per pixel,
		// niente bucketing log (che serve solo a ridurre un array piu' grande)
		if (typeof src == 'function') {
			let dst = ret[key] = ret[key] || new Float32Array(size);
			for (let p = 0; p < size; p++)
				dst[p] = src(bandToFrequency(pixelToBand(p, size, bandCount)));
			continue;
		}

		// niente da mostrare questo frame (contourDisplay lasciato a null): non
		// lasciare in giro il valore del frame/preset precedente
		if (!src) {
			delete ret[key];
			continue;
		}

		let dst = ret[key] = ret[key] || new Float32Array(size);
		dst.fill(0);
		for (let j = 1; j < src.length; j++) {
			let p = pos[j];
			if (p === undefined)
				p = pos[j] = Math.round(Math.exp(Math.log(size) * Math.log(j) / Math.log(src.length)));
			dst[p] = Math.max(dst[p], src[j]);
		}
	}
	return ret;
}
getGraphData.ret = {};
getGraphData.pos = [];

let frameX, frameY, mergedFrame;
function fillNextFrame(memory) {

	if (waveY == emptyWave && waveY == emptyWave) {
		memory.fill(0);
		return;
	}
	frameX = waveX.getAnalizedFrame(outparams.posx + outparams.lfox, memory);
	frameY = waveY.getAnalizedFrame(outparams.posy + outparams.lfoy, memory);

	if (inparams.transposeX != 0) {
		const fact = Math.pow(2, inparams.transposeX / 12);
		transpose(frameX.magnitudes, frameX.phaseDeviation, f => f * fact);
	}
	if (inparams.transposeY != 0) {
		const fact = Math.pow(2, inparams.transposeY / 12);
		transpose(frameY.magnitudes, frameY.phaseDeviation, f => f * fact);
	}

	if (spectralDataRequested) {
		dumpData.ampx.set(frameX.magnitudes);
		dumpData.ampy.set(frameY.magnitudes);
	}

	if (waveX == emptyWave)
		mergedFrame = frameY;
	else if (waveY == emptyWave)
		mergedFrame = frameX;
	else
		mergedFrame = mergeFrame(frameX, frameY);

	if (inparams.transposeM != 0) {
		const fact = Math.pow(2, inparams.transposeM / 12);
		transpose(mergedFrame.magnitudes, mergedFrame.phaseDeviation, f => f * fact);
	}

	// aggiustamenti per errori vari
	if (mergedFrame.magnitudes)
		mergedFrame.magnitudes[fftSize / 2] = 0;
	if (mergedFrame.phaseDeviation)
		mergedFrame.phaseDeviation[fftSize / 2] = 0;

	if (spectralDataRequested) {
		dumpData.ampm.set(mergedFrame.magnitudes);
		if (transformDataRequested) {
			for (let i = 0; i < mergedFrame.magnitudes.length; i++) {
				dumpData.pretransAmp[i] = mergedFrame.magnitudes[i];
				dumpData.pretransFreq[i] = phaseDeviationToFrequency(mergedFrame.phaseDeviation[i], i);
			}
		}
	}


	spectralTransform(mergedFrame.magnitudes, mergedFrame.phaseDeviation, segmentSpectralTransformLog, { points: spectralTransformPoints });


	if (spectralDataRequested) {
		let data = {
			ampx: dumpData.ampx,
			ampy: dumpData.ampy,
			ampm: dumpData.ampm
		}
		if (transformDataRequested) {
			for (let i = 0; i < mergedFrame.magnitudes.length; i++) {
				dumpData.posttransAmp[i] = mergedFrame.magnitudes[i];
				dumpData.posttransFreq[i] = phaseDeviationToFrequency(mergedFrame.phaseDeviation[i], i);
			}
			data.pretransAmp = dumpData.pretransAmp;
			data.pretransFreq = dumpData.pretransFreq;
			data.posttransAmp = dumpData.posttransAmp;
			data.posttransFreq = dumpData.posttransFreq;
		}
		self.postMessage({
			type: 'spectral-data',
			data
		});
		spectralDataRequested = false;
	}

	simplifiedResynthesize(mergedFrame, memory);

	for (let i = 0; i < memory.length; i++)
		memory[i] *= inparams.scale;
}

function segmentSpectralTransformLin(freq, amp, band, params) {
	let fmin = bandToFrequency(1);
	let fmax = bandToFrequency(sampleRate / 2);
	let ampOut = 0, freqOut = freq;
	let freqnorm = (freq - fmin) / (fmax - fmin);
	const points = params.points;
	for (let i = 0; i < points.length - 1; i++) {
		let [x1, y1] = points[i];
		let [x2, y2] = points[i + 1];
		if (freqnorm >= x1 && freqnorm <= x2) {
			let freqnormOut = y1 + (freqnorm - x1) * (y2 - y1) / (x2 - x1);
			freqOut = fmin + freqnormOut * (fmax - fmin);
			ampOut = amp;
			break;
		}
	}
	return { a: ampOut, f: freqOut }
}



// oggetto { a, f } riusato fra le chiamate: segmentSpectralTransformLog gira
// una volta per banda dentro spectralTransform() (fino a fftSize/2+1 volte a
// frame, ogni frame), va letto subito e non conservato fra una chiamata e la
// successiva.
const segmentSpectralTransformLogOut = { a: 0, f: 0 };
function segmentSpectralTransformLog(freq, amp, band, params) {
	let normf = normalizeFreqLog(freq);
	let ampOut = 0, freqOut = freq;
	const points = params.points;
	for (let i = 0; i < points.length - 1; i++) {
		let [x1, y1] = points[i];
		let [x2, y2] = points[i + 1];
		if (normf >= x1 && normf <= x2) {
			let normFOut = y1 + (normf - x1) * (y2 - y1) / (x2 - x1);
			freqOut = denormalizeFreqLog(normFOut);
			ampOut = amp;
			break;
		}
	}
	segmentSpectralTransformLogOut.a = ampOut;
	segmentSpectralTransformLogOut.f = freqOut;
	return segmentSpectralTransformLogOut;
}

let drawData;
const clip = (v, min, max) => Math.min(Math.max(v, min), max);


// custom merge e' la sola modalita': le vecchie modalita' algoritmiche (mix,
// dx/dy, xcy/cxy, ...) sono ora preset di libreria della custom merge (v.
// data/presets/sample-custom.txt), non piu' rami di questa funzione.
function mergeFrame(frame1, frame2) {
	const input_m1 = frame1.magnitudes;
	const input_m2 = frame2.magnitudes;
	const mix = inparams.mergeMix;

	// diagnostica ?nomerge: crossfade cablato, customMerge.doIt() (quindi ogni
	// new Function/emit/pool) non gira proprio - v. app-shell.js/model.js
	let contourDisplay = { x: null, y: null, m: null };
	if (noMerge) {
		for (let i = 0; i < input_m1.length; i++) {
			mergeFrameSpace.magnitudes[i] = input_m1[i] * (1 - mix) + input_m2[i] * mix;
			mergeFrameSpace.phaseDeviation[i] = frame1.phaseDeviation[i] * (1 - mix) + frame2.phaseDeviation[i] * mix;
		}
	}
	else {
		// il try avvolge l'intero frame: se lo scriptlet utente esplode si perde
		// un frame, il merge custom si spegne e si torna al crossfade di default
		const t0 = Date.now();
		try {
			customMerge.doIt(frame1, frame2, mergeFrameSpace, outparams.posx, outparams.posy, mix);
		}
		catch (e) {
			customMerge.reset();
			self.postMessage({
				type: 'custom-merge-error',
				script: 'process',
				message: `${e.name || 'Error'}: ${e.message}\n\nscriptlet: process\n\n${e.stack || ''}`
			});
			mergeFrameSpace.magnitudes.fill(0);
			mergeFrameSpace.phaseDeviation.fill(0);
		}
		const mergeMs = Date.now() - t0;
		mergeTimeAcc += mergeMs;
		if (mergeMs > mergeCallMaxMs)
			mergeCallMaxMs = mergeMs;

		// contourDisplay.x/y/m: funzioni di contour (freq -> ampiezza) che lo
		// scriptlet process puo' assegnare per il display, al posto dei vecchi
		// cx/cy/cm calcolati qui dentro. null per chi non le usa.
		contourDisplay = customMerge.getContourDisplay();
	}
	drawData = {
		x: input_m1,
		y: input_m2,
		m: mergeFrameSpace.magnitudes,
		cx: contourDisplay.x,
		cy: contourDisplay.y,
		cm: contourDisplay.m,
	}
	return mergeFrameSpace;
}

function mixcep(ax, ay) {
	if (!mixcep.fft)
		mixcep.fft = new FFT(fftSize / 2);
	let mfft = mixcep.fft;

	let xComplexSpectrum = mfft.createComplexArray();
	mfft.realTransform(xComplexSpectrum, ax);
	mfft.completeSpectrum(xComplexSpectrum);

	let yComplexSpectrum = mfft.createComplexArray();
	mfft.realTransform(yComplexSpectrum, ay);
	mfft.completeSpectrum(yComplexSpectrum);

	let s = mfft.createComplexArray();
	for (let i = 0; i < s.length; i++)
		s[i] = xComplexSpectrum[i] * (1 - inparams.mergeMix) + yComplexSpectrum[i] * inparams.mergeMix;

	// debug: s = xComplexSpectrum;

	const amps = mfft.createComplexArray();
	mfft.inverseTransform(amps, s);

	let out = new Float32Array(fftSize / 2);
	for (let i = 0; i < out.length; i++)
		out[i] = amps[i * 2];
	return out;
}

function setwave(index, buffer) {
	let data = new Float32Array(buffer);
	let len = data.length;
	let left = 0;
	let right = len;
	let ph = 0;

	const analyzeAtPoint = createSimplifiedAnalysisAtPoint();

	function getAnalizedFrame(normPh) {
		let ph = Math.round(left + normPh * (right - left));
		ph = ph % len;
		//log('gaf', ph );
		return analyzeAtPoint(data, ph);
	}
	let w = { data, len, left, right, getAnalizedFrame, ph };
	if (index == 'y')
		waveY = w;
	else
		waveX = w;
	log('set wave ' + index);
}

self.onmessage = async function (event) {
	const d = event.data;
	const type = event.data.type;
	// log('Worker ricevuto messaggio:', type );

	if (type == 'init') {
		log('vocoder worker init', d);
		fftSize = d.fftSize;
		overlap = d.overlap;
		hopSize = fftSize / overlap;
		sampleRate = d.sampleRate;
		noMerge = !!d.noMerge;
		await init();
		self.postMessage({
			type: 'init_complete',
		});
		return;
	}

	// diagnostica ?nomerge: customMerge non deve girare proprio, nemmeno per
	// compilare/collaudare uno scriptlet mai destinato a essere usato da
	// mergeFrame() - v. app-shell.js/model.js
	if (!noMerge) {
		// scriptlet del merge custom: compila, collauda e riferisce l'esito
		if (type == 'custom-merge') {
			const res = customMerge.setup(d.scripts);
			self.postMessage(Object.assign({ type: 'custom-merge-result', id: d.id }, res));
			return;
		}
		if (type == 'custom-merge-off') {
			customMerge.reset();
			return;
		}
		// p1..p8 mossi nella modale: aggiorna cfg e rilancia subito onChange
		if (type == 'custom-merge-params') {
			const res = customMerge.setParams(d.value);
			if (!res.ok)
				self.postMessage(Object.assign({ type: 'custom-merge-error' }, res));
			return;
		}
	}
	if (type == 'set-status') {
		for (var k in d.data) {

			if (typeof (inparams[k]) == 'number')
				inparams[k] = d.data[k] - 0;
			else if (typeof (inparams[k]) == 'boolean')
				inparams[k] = !!d.data[k];
			else
				inparams[k] = d.data[k];
		}
		if (inparams.forcex) {
			outparams.posx = inparams.targetx;
			delete inparams.forcex;
		}
		if (inparams.forcey) {
			outparams.posy = inparams.targety;
			delete inparams.forcey;
		}
	}


	if (type == 'set-wave') {
		log('worker setwave ' + d.index);
		setwave(d.index, d.buffer);
	}

	if (type == 'graph-data-request') {
		// let x = frameX ? frameX.magnitudes : null;
		// let y = frameY ? frameY.magnitudes : null;
		// let m = mergedFrame ? mergedFrame.magnitudes : null;
		if (drawData) {

			let graphData = getGraphData(d.size, drawData);
			self.postMessage({
				type: 'graph-data',
				data: graphData,
			});
		}
	}
	if (type == 'new-frame-request') {
		n_requested++;
		requested = true;
		if (!processing)
			processAndSendLoop();
		return;
	}
	if (type == 'spec-points') {
		spectralTransformPoints = d.data;
		return;
	}
	if (type == 'req-spectral-data') {
		spectralDataRequested = true;
		transformDataRequested = !! event.data.transform;
		return;
	}

	self.postMessage({
		type: 'error',
		data: {
			error: 'Tipo di messaggio non supportato',
			receivedType: type
		}
	});
};

async function processAndSendLoop() {
	// processing va a true qui, in modo sincrono, prima di ogni await: un
	// 'new-frame-request' che arriva mentre il loop e' attivo trova il guard
	// gia' alzato e si limita a riarmare `requested`, invece di aprire un
	// secondo processAndSendLoop concorrente sullo stesso stato condiviso
	processing = true;
	while (requested) {
		requested = false;
		try {
			processAndSend();
		} catch (error) {
			console.log(error);
		}
		// svuoto eventualmente la coda dei messaggi
		await new Promise(resolve => setTimeout(resolve, 0));
	}
	processing = false;
}

function processAndSend() {
	try {
		incrementPosition();
		computeLfo();
		fillNextFrame(outBuffer);
		//outparams.elapsed = now() - t0;
	} catch (error) {
		console.log(error);
		outparams.error = error.message;
		self.postMessage({
			type: 'error',
			data: {
				error: error.message,
				filename: error.filename,
				lineno: error.lineno
			}
		});
	}
	n_delivered++;

	self.postMessage({
		type: 'new-frame',
		data: outBuffer,
	});
	self.postMessage({
		type: 'osc-in-status',
		data: inparams
	});


	outparams.n_requested = n_requested;
	outparams.n_delivered = n_delivered;
	self.postMessage({
		type: 'osc-out-status',
		data: outparams
	});

	// niente setInterval: stesso motivo del worklet (v. vocoder-osc.worklet.js),
	// qui non necessario visto che siamo in un Worker classico, ma il pattern
	// e' comunque piu' semplice - un frame viene comunque prodotto di continuo
	const now = Date.now();
	if (now >= nextMonitorTime) {
		reportMonitor();
		nextMonitorTime = now + 1000;
	}
}


self.postMessage({
	type: 'created',
});

// Gestione degli errori
self.onerror = function (error) {
	console.error('Errore nel worker:', error);

	self.postMessage({
		type: 'error',
		data: {
			error: error.message,
			filename: error.filename,
			lineno: error.lineno
		}
	});
};

log('Vocoder Worker inizializzato e pronto');
