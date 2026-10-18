// Worker per il vocoder - vocoder.js
console.log('Vocoder Worker avviato');
importScripts("fft.js");
importScripts("common.js");
importScripts("contour-key.js");
importScripts("custom-merge.js");

// Frame chiesti dal worklet e non ancora consegnati. E' un contatore e non un
// flag: con un booleano due richieste arrivate a ridosso l'una dell'altra
// (comprese quelle di innesco della coda del worklet) collassavano in un solo
// frame prodotto. Il tetto evita che il worker resti a rincorrere all'infinito
// quando non ce la fa.
let pending = 0;
// Tetto delle richieste arretrate: quante ne puo' recuperare il worker dopo un
// rallentamento. Piu' alto vuol dire che un buco si recupera invece di restare
// un debito permanente, ma il grappolo di frame che ne esce deve stare nella
// coda del worklet: v. workerMaxPending in vocoder-osc.worklet.js, che duplica
// questa costante (come le altre condivise fra i tre contesti) - se cambia qui,
// va cambiata la'
const MAX_PENDING = 6;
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
// tempo speso a produrre frame: mergeTimeAcc conta solo customMerge.doIt(),
// questi contano tutto processAndSend() - le due analisi, il merge, la
// risintesi. frameMaxMs e' il frame singolo piu' lento visto nell'ultimo
// secondo: se supera il budget (un hop, v. budget_ms) il worklet e' rimasto
// senza frame e ha ripetuto l'ultimo, cioe' il glitch
let frameTimeAcc = 0;
let frameMaxMs = 0;
let framesInSecond = 0;
let nextMonitorTime = 0;
let lastHeapSize = null;
let gcDropCount = 0;

// Cede il turno alla coda dei task del worker, per far passare i messaggi
// arretrati (set-status, new-frame-request) fra un frame e l'altro. Non si usa
// setTimeout(0): il clamping dei timer annidati lo porta a un minimo di 4ms
// dopo pochi livelli di annidamento, e con un frame ogni hopSize (~21ms coi
// valori correnti) era latenza pura sul percorso critico dei frame audio. Un
// messaggio su MessageChannel e' un task come gli altri, ma senza clamp.
const drainChannel = new MessageChannel();
const drainWaiting = [];
drainChannel.port1.onmessage = () => {
	const resolve = drainWaiting.shift();
	if (resolve) resolve();
};
const drainMessages = () => new Promise(resolve => {
	drainWaiting.push(resolve);
	drainChannel.port2.postMessage(0);
});

function reportMonitor() {
	if (mergeTimeAcc > mergeMaxTimeAcc)
		mergeMaxTimeAcc = mergeTimeAcc;
	const data = {
		time_acc: mergeTimeAcc, max_time_acc: mergeMaxTimeAcc,
		call_max_ms: mergeCallMaxMs,
		// quanti frame sono stati chiesti e quanti consegnati da inizio sessione,
		// piu' quelli consegnati nell'ultimo secondo: dicono subito se il worker
		// non ce la fa (delivered_s molto sotto i frame al secondo richiesti)
		// oppure se non gli arrivano richieste (n_requested fermo)
		n_requested, n_delivered, delivered_s: framesInSecond,
		// tempo per frame: somma nell'ultimo secondo e frame peggiore
		frame_time_acc: frameTimeAcc, frame_max_ms: frameMaxMs,
		// budget per frame = un hop. Dipende dal sample rate del dispositivo:
		// a 48kHz con fftSize 4096 e overlap 4 sono ~21ms, a 96kHz la meta'
		budget_ms: sampleRate ? hopSize / sampleRate * 1000 : 0,
		sample_rate: sampleRate,
		// lunghezza delle due wave caricate, 0 se non sono mai arrivate: con
		// entrambe a 0 fillNextFrame esce subito riempiendo di zeri, cioe'
		// silenzio a costo zero - ed e' indistinguibile da "tutto sotto controllo"
		// se non lo si guarda (v. frame_time_acc)
		wave_x: waveX && waveX != emptyWave ? waveX.len : 0,
		wave_y: waveY && waveY != emptyWave ? waveY.len : 0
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
	frameTimeAcc = 0;
	frameMaxMs = 0;
	framesInSecond = 0;
}


let sampleRate;
let currentBuffer = null;

let fftSize;
let overlap;
let hopSize;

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
	// non dichiararlo qui costava caro: computeLfo fa Math.pow(.5,
	// lfostepglide*8), e con undefined il glide diventa NaN. outparams.lfox si
	// accumula con +=, quindi un solo frame calcolato prima che arrivi il primo
	// set-status lasciava lfox a NaN per sempre - e un NaN in posx+lfox finisce
	// in starts, che e' una Int32Array: NaN diventa 0 e l'analisi legge sempre
	// il campione 0, cioe' suono con lo spettro immobile. Ogni parametro va
	// dichiarato qui col tipo giusto (v. CLAUDE.md e la skill /add-param)
	lfostepglide: 0,

	scale: 1,
	steps: 0,

	transposeX: 0,
	transposeY: 0,
	transposeM: 0,
}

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
}

function incrementPosition() {
	let enabled = inparams['enable-linear'] === undefined || inparams['enable-linear'];
	outparams.maxdist = tractionRescale(inparams.traction);

	if (inparams.dragging) {
		// dx,dy: difference between target and current position
		// dx,dy will be used to update the current position based on the target position
		// if traction is less than 1, the movement will be limited based on the distance and maxdist (maxdist is function of traction)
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
	else /* if (enabled) */ {
		// speedx,speedy are the linear motion 		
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
	// rete di sicurezza: lfox/lfoy si accumulano, quindi un singolo valore non
	// finito (un parametro non ancora arrivato, o non dichiarato in inparams) li
	// avvelenerebbe per il resto della sessione
	if (!isFinite(glide))
		glide = 1;
	outparams.lfox += (newX - outparams.lfox) * glide;
	outparams.lfoy += (newY - outparams.lfoy) * glide;
	if (!isFinite(outparams.lfox))
		outparams.lfox = 0;
	if (!isFinite(outparams.lfoy))
		outparams.lfoy = 0;
}


// Asse X dei meter: lineare in semitoni da GRAPH_MIN_FREQ fino a maxFreq, che
// arriva con la graph-data-request (lo zoom X dei meter, v. view.js, che ha
// una copia di GRAPH_MIN_FREQ per la griglia). Si parte da 55 Hz e non dalla
// prima banda: sotto ci sono 2-3 bande che su una scala in semitoni si
// prenderebbero piu' di un'ottava di larghezza senza dire quasi niente.
// graphPixelBand(p) e' la banda (non arrotondata) all'inizio del pixel p di un
// grafico largo `size`.
const GRAPH_MIN_FREQ = 55;
function graphPixelBand(p, size, minBand, maxBand) {
	return minBand * Math.pow(maxBand / minBand, p / size);
}

function getGraphData(size, maxFreq, data) {
	let ret = getGraphData.ret;
	let bandCount = fftSize / 2 + 1;
	let nyquist = bandToFrequency(bandCount - 1);
	if (!(maxFreq > 0) || maxFreq > nyquist)
		maxFreq = nyquist;
	let minBand = GRAPH_MIN_FREQ / bandToFrequency(1);
	let maxBand = Math.max(maxFreq / bandToFrequency(1), minBand * 2);

	for (let key in data) {
		let src = data[key];

		// niente da mostrare questo frame (contourDisplay lasciato a null): non
		// lasciare in giro il valore del frame/preset precedente
		if (!src) {
			delete ret[key];
			continue;
		}

		let dst = ret[key];
		if (!dst || dst.length != size)
			dst = ret[key] = new Float32Array(size);

		// cx/cy/cm: non un array di banda ma una funzione di contour (freq ->
		// ampiezza) assegnata da contourDisplay - si valuta un punto per pixel,
		// al centro del pixel
		if (typeof src == 'function') {
			for (let p = 0; p < size; p++)
				dst[p] = src(bandToFrequency(graphPixelBand(p + .5, size, minBand, maxBand)));
			continue;
		}

		// x/y/m: per ogni pixel il massimo delle bande che ci cadono dentro; in
		// basso, dove un pixel e' piu' stretto di una banda, si interpola fra
		// le due bande vicine invece di lasciare buchi
		let lo = graphPixelBand(0, size, minBand, maxBand);
		for (let p = 0; p < size; p++) {
			let hi = graphPixelBand(p + 1, size, minBand, maxBand);
			let b0 = Math.ceil(lo), b1 = Math.min(Math.ceil(hi) - 1, src.length - 1);
			let v = 0;
			if (b1 >= b0) {
				for (let b = b0; b <= b1; b++)
					v = Math.max(v, src[b]);
			}
			else {
				let c = (lo + hi) / 2, i = Math.floor(c), t = c - i;
				if (i + 1 < src.length)
					v = src[i] * (1 - t) + src[i + 1] * t;
			}
			dst[p] = v;
			lo = hi;
		}
	}
	return ret;
}
getGraphData.ret = {};

let frameX, frameY, mergedFrame;
function fillNextFrame(memory) {

	if (waveX == emptyWave && waveY == emptyWave) {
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

	simplifiedResynthesize(mergedFrame, memory);

	for (let i = 0; i < memory.length; i++)
		memory[i] *= inparams.scale;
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

			let graphData = getGraphData(d.size, d.maxFreq, drawData);
			self.postMessage({
				type: 'graph-data',
				data: graphData,
			});
		}
	}
	if (type == 'new-frame-request') {
		onFrameRequest();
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

// Una richiesta di frame dal worklet, rimbalzata dal main thread.
function onFrameRequest() {
	n_requested++;
	pending = Math.min(pending + 1, MAX_PENDING);
	if (!processing)
		processAndSendLoop();
}

async function processAndSendLoop() {
	// processing va a true qui, in modo sincrono, prima di ogni await: un
	// 'new-frame-request' che arriva mentre il loop e' attivo trova il guard
	// gia' alzato e si limita a incrementare `pending`, invece di aprire un
	// secondo processAndSendLoop concorrente sullo stesso stato condiviso
	processing = true;
	while (pending > 0) {
		pending--;
		try {
			processAndSend();
		} catch (error) {
			console.log(error);
		}
		// svuoto eventualmente la coda dei messaggi
		await drainMessages();
	}
	processing = false;
}

function processAndSend() {
	// Date.now() e non now() di common.js: in fondo a questa funzione c'e' un
	// `const now = Date.now()` che ombreggia il now() globale per tutto lo scope
	const t0 = Date.now();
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
	const frameMs = Date.now() - t0;
	frameTimeAcc += frameMs;
	framesInSecond++;
	if (frameMs > frameMaxMs)
		frameMaxMs = frameMs;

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
