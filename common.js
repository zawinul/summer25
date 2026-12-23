

const LFOWAVE_SINE = 0;
const LFOWAVE_COSINE = 1;
const LFOWAVE_TRIANGLE = 2;
const LFOWAVE_SAW_UP = 3;
const LFOWAVE_SAW_DOWN = 4;
const LFOWAVE_SQUARE = 5;

const VOCODER_OUTPUT = 0; // unica uscita dell'oscillatore vocoder (stereo)
const RECORDER_INPUT = 0; // unico ingresso del recorder (stereo wet)


const pi = Math.PI;
const twoPi = 2 * Math.PI;

function lfowave(shape, rad, lfoDeltaPh) { // -PI < rad <PI
	rad = normalize(rad);
	if (shape == LFOWAVE_SQUARE)
		return rad >= 0 ? 1 : -1;
	if (shape == LFOWAVE_SINE)
		return Math.sin(rad);
	// if (shape == LFOWAVE_COSINE)
	// 	return Math.cos(rad);
	if (shape == LFOWAVE_SAW_UP)
		return rad / pi;
	if (shape == LFOWAVE_SAW_DOWN)
		return - rad / pi;
	if (shape == LFOWAVE_TRIANGLE)
		return 2 * Math.abs(rad) / pi - 1;
	return 0;
}

function lfowaveX(shape, rad, lfoDeltaPh) {
	return lfowave(shape, rad - lfoDeltaPh);
}

function lfowaveY(shape, rad, lfoDeltaPh) {
	const shapeYDeltaPh = (shape == LFOWAVE_SINE || shape == LFOWAVE_TRIANGLE) ? Math.PI / 2 : 0;
	return lfowave(shape, rad + lfoDeltaPh + shapeYDeltaPh);
}

// Locatori di un campione (v. studio/wave/spec.md): left e right in campioni,
// left < 0 e right > data.length sono silenzio in testa e in coda.
// Ritorna la sezione come array: data stesso se la sezione e' tutto il campione
function waveSection(data, left, right) {
	if (left == 0 && right == data.length)
		return data;
	const out = new Float32Array(right - left);
	out.set(data.subarray(Math.max(left, 0), Math.min(right, data.length)), Math.max(-left, 0));
	return out;
}

// left e right interi, distanti almeno minLen e con almeno minLen campioni veri
// in mezzo: una sezione lunga 0 bloccherebbe il worker in modlen()
function clampWaveRange(len, left, right, minLen) {
	const min = Math.min(minLen, len);
	left = Math.min(Math.round(left), len - min);
	right = Math.max(Math.round(right), left + min, min);
	return { left, right };
}

function normalize(x) {
	x = x % twoPi; // porta il valore in [-2π, 2π)
	if (x <= -Math.PI) {
		x += twoPi;
	} else if (x > Math.PI) {
		x -= twoPi;
	}
	return x;;
}


function initCommon(fftSize, overlap, sampleRate) {

	const doPhaseVocoder = true;
	const simplifiedPhaseVocoder = true;


	const windowSize = fftSize;
	const hopSize = windowSize / overlap;

	let lastPhases = new Float32Array(fftSize / 2 + 1).fill(0);
	const lastMagnitudes = new Float32Array(fftSize / 2 + 1);
	const resetPhases = () => {
		lastPhases.fill(0);
		lastMagnitudes.fill(0);
	};

	const binCenterFreqHz = i => i * freqPerBin;
	let hopSizeSec = hopSize / sampleRate;
	let hopSizeHz = sampleRate / hopSize;
	let freqPerBin = sampleRate / fftSize; // Frequenza di ogni bin in Hz

	let fft = new FFT(fftSize);

	// storage riusato fra le chiamate da simplified_phaseVocoderToComplexSpectrum/
	// simplifiedResynthesize: una sola chiamata a frame (fillNextFrame in
	// vocoder.js), mai reentrante, quindi un buffer condiviso per istanza va bene.
	// Ogni ciclo li riscrive per intero (loop bande + fft.completeSpectrum,
	// fft.inverseTransform), quindi non serve azzerarli a ogni chiamata.
	const resynthComplexSpectrum = fft.createComplexArray();
	const resynthTimeDomainFrame = fft.createComplexArray();

	const window = createHammingWindow(windowSize);


	//const normalize = x => x > Math.PI ? x - twoPi : (x < -Math.PI ? x + twoPi : x);


	function createHammingWindow(size) {
		const window = new Float32Array(size);
		for (let i = 0; i < size; i++) {
			window[i] = 0.54 - 0.46 * Math.cos(2 * Math.PI * i / (size - 1));
		}
		return window;
	}

	function phaseDeviationToFrequency(phaseDeviation, band) {
		if (typeof phaseDeviation == 'object') {
			band = phaseDeviation.band;
			phaseDeviation = phaseDeviation.phaseDeviation;
		}
		phaseDeviation = normalize(phaseDeviation);

		// Calcola la frequenza reale
		// La frequenza reale è la frequenza del bin più la deviazione,
		// convertita da radianti a Hz.
		// const freqDeviationHz = (phaseDeviation * sampleRate) / (twoPi * hopSize);
		const freqDeviationHz = (phaseDeviation / twoPi) * hopSizeHz;

		let freq = binCenterFreqHz(band) + freqDeviationHz;
		return freq;
	}

	function frequencyToBand(f) {
		return Math.round(f / freqPerBin);
	}

	function bandToFrequency(band) {
		return band * freqPerBin;
	}

	// coppia [band, phaseDeviation] riusata fra le chiamate: chiamata per banda
	// dentro transpose() (fino a fftSize/2+1 volte a frame), va letta subito e
	// non conservata fra una chiamata e la successiva.
	const frequencyToPhaseDeviationOut = [0, 0];
	function frequencyToPhaseDeviation(frequency) {
		const band = frequencyToBand(frequency);
		let freqDeviationHz = frequency - binCenterFreqHz(band);
		let expectedPhase_Delta = twoPi * hopSize * band / fftSize;
		let phaseDeviation = twoPi * freqDeviationHz / hopSizeHz;
		// let phase_Delta = normalize(expectedPhase_Delta + phaseDeviation);
		frequencyToPhaseDeviationOut[0] = band;
		frequencyToPhaseDeviationOut[1] = phaseDeviation;
		return frequencyToPhaseDeviationOut;
	}



	/*
		Continuita' di fase per i parziali che cambiano banda. lastPhases e' per
		banda: un parziale che si sposta (es. un morph che fa scorrere le
		frequenze) arriva in una banda con una fase che non c'entra nulla con la
		sua, e i frame sovrapposti si cancellano a vicenda (buchi fino a -15 dB su
		una sinusoide in glissando). Se la banda era quasi muta e una vicina era
		ben piu' forte, il parziale viene da li': la banda riparte dalla fase
		della vicina invece che dalla propria.

		Il termine PI * (source - k) allinea le fasi al centro del frame, dove la
		finestra pesa di piu': al campione N/2 la sinusoide della banda k ha
		ruotato di PI * k, quindi due bande adiacenti sono in opposizione.

		Vale solo per i frame del merge, dove emit() concentra ogni parziale in
		poche bande. Su uno spettro analizzato e non toccato legherebbe fra loro
		le bande del lobo di ogni parziale fermo, e il livello salirebbe di
		2-5 dB: per questo inheritPhases e' un'opzione del chiamante.

		L'idea di legare la fase di una banda a quella del picco vicino viene dal
		phase locking di J. Laroche, M. Dolson, "Improved phase vocoder time-scale
		modification of audio", IEEE Trans. Speech and Audio Processing 7(3), 1999.
	*/
	const PHASE_INHERIT_RADIUS = 3;		// in bande
	const PHASE_INHERIT_RATIO = 4;		// quanto la vicina deve superare la banda stessa
	const newPhases = new Float32Array(fftSize / 2 + 1);

	function phaseSourceBand(k) {
		const from = Math.max(0, k - PHASE_INHERIT_RADIUS);
		const to = Math.min(lastMagnitudes.length - 1, k + PHASE_INHERIT_RADIUS);
		let source = k;
		let strongest = lastMagnitudes[k] * PHASE_INHERIT_RATIO;
		for (let j = from; j <= to; j++) {
			if (j != k && lastMagnitudes[j] > strongest) {
				strongest = lastMagnitudes[j];
				source = j;
			}
		}
		return source;
	}

	function simplified_phaseVocoderToComplexSpectrum(magnitudes, phaseDeviation, inheritPhases) {

		const complexSpectrum = resynthComplexSpectrum;

		for (let k = 0; k < magnitudes.length; k++) {
			const source = inheritPhases && magnitudes[k] > 0 ? phaseSourceBand(k) : k;
			const startPhase = lastPhases[source] + Math.PI * (source - k);
			const ph = normalize(startPhase + faseAttesa[k] + phaseDeviation[k]);
			newPhases[k] = ph;
			complexSpectrum[2 * k] = magnitudes[k] * Math.cos(ph);
			complexSpectrum[2 * k + 1] = magnitudes[k] * Math.sin(ph);
		}

		// fuori dal ciclo: ogni banda deve leggere le fasi del frame precedente,
		// non quelle gia' aggiornate. Una banda muta tiene la sua ultima fase
		for (let k = 0; k < magnitudes.length; k++) {
			if (magnitudes[k] > 0 || !inheritPhases)
				lastPhases[k] = newPhases[k];
			lastMagnitudes[k] = magnitudes[k];
		}

		return complexSpectrum;

	}

	
	function modlen(x, len) {
		while (x < 0) x += len;
		while (x >= len) x -= len;
		return x;
	}

	// factory: alloca staticamente tutto il necessario (slice, spettri, output)
	// cosicche' la funzione ritornata non faccia mai "new" ad ogni chiamata.
	// Istanze diverse (una per wave X, una per wave Y) hanno array distinti.
	function createSimplifiedAnalysisAtPoint() {
		const window = createHammingWindow(windowSize);
		const nbins = fftSize / 2 + 1;

		const starts = new Int32Array(2);
		const slices = [new Float32Array(windowSize + 1), new Float32Array(windowSize + 1)];
		const complexSpectrums = [fft.createComplexArray(), fft.createComplexArray()];
		const phasesArr = [new Float32Array(nbins), new Float32Array(nbins)];
		const magnitudes2 = new Float32Array(nbins);

		const outMagnitudes = new Float32Array(nbins);
		const outPhaseDeviation = new Float32Array(nbins);
		const result = { magnitudes: outMagnitudes, phaseDeviation: outPhaseDeviation };

		// left, len: sezione di signal da analizzare come se fosse un segnale a
		// se' (point e' relativo a left, il giro e' su len); fuori da signal e'
		// silenzio. Default: tutto il segnale
		return function simplifiedAnalysisAtPoint(signal, point, left = 0, len = signal.length) {
			const signalLen = signal.length;

			starts[0] = modlen(Math.round(point + len - windowSize / 2 - hopSize / 2), len);
			starts[1] = modlen(starts[0] + hopSize, len);

			// analizza 2 slice a 1 hop di distanza per poter fare la differenza e calcolare la ph voc
			for (let s = 0; s < 2; s++) {
				const start = starts[s];
				const slice = slices[s];
				for (let i = 0; i <= windowSize; i++) {
					const p = left + modlen(start + i + len, len);
					slice[i] = p >= 0 && p < signalLen ? signal[p] * window[i] : 0;
				}
				const complexSpectrum = complexSpectrums[s];
				fft.realTransform(complexSpectrum, slice);
				fft.completeSpectrum(complexSpectrum);
				const phases = phasesArr[s];
				for (let k = 0; k < nbins; k++) {
					const re = complexSpectrum[2 * k];
					const im = complexSpectrum[2 * k + 1];

					if (s == 1) // è inutile calcolare la prima magnitude
						magnitudes2[k] = Math.sqrt(re * re + im * im);
					phases[k] = Math.atan2(im, re);
				}
			}

			const phases1 = phasesArr[0], phases2 = phasesArr[1];
			for (let i = 0; i < nbins; i++) {
				outMagnitudes[i] = magnitudes2[i];
				let ph_diff = normalize(phases2[i] - phases1[i]);
				let phaseDeviation = normalize(ph_diff - faseAttesa[i]);

				// per evitare "danni"
				if (Number.isNaN(phaseDeviation))
					phaseDeviation = 0;
				if (Number.isNaN(outMagnitudes[i]))
					phaseDeviation = 0;
				outPhaseDeviation[i] = phaseDeviation;
			}

			return result;
		};
	}

	function transpose(magnitudes, phaseDeviation, freqFunction) {

		let outm = transpose.outm;
		if (!outm)
			outm = transpose.outm = new Float32Array(magnitudes.length);
		let outdev = transpose.outph;
		if (!outdev)
			outdev = new Float32Array(phaseDeviation.length);

		outm.fill(0);
		outdev.fill(0);

		for (let srcBand = 0; srcBand < magnitudes.length; srcBand++) {
			let freq = phaseDeviationToFrequency(phaseDeviation[srcBand], srcBand);
			const newFreq = freqFunction(freq, srcBand);
			let [band, phdev] = frequencyToPhaseDeviation(newFreq);

			if (magnitudes[srcBand] == 0)
				continue;

			outdev[band] = (phdev * magnitudes[srcBand] + outdev[band] * outm[band]) / (outm[band] + magnitudes[srcBand]);
			outm[band] += magnitudes[srcBand];
		}
		for (let i = 0; i < outm.length; i++) {
			magnitudes[i] = outm[i];
			phaseDeviation[i] = outdev[i];
		}
	}


	function simplifiedResynthesize(frame, outArea, inheritPhases) {
		const { magnitudes, phaseDeviation } = frame;
		let complexSpectrum = simplified_phaseVocoderToComplexSpectrum(magnitudes, phaseDeviation, inheritPhases);
		fft.completeSpectrum(complexSpectrum);

		const timeDomainFrame = resynthTimeDomainFrame;
		fft.inverseTransform(timeDomainFrame, complexSpectrum);
		outArea.fill(0);
		for (let j = 0; j < windowSize; j++)
			// L'output della iFFT di fft.js è solo nella parte reale dell'array (indici pari)
			outArea[j] += timeDomainFrame[j * 2] * window[j];
	}

	// motion lineare: slider 0..1 -> velocita'. Modalita' normale: moltiplicatore
	// della velocita' originale del campione (0..2). Modalita' loop: ripetizioni
	// dell'intero campione al secondo (0..10). Il segno lo da' "invert", non lo
	// slider. Curva esponenziale traslata, (e^kx - 1)/(e^k - 1): passa per 0 a
	// sinistra senza zona morta
	const LINSPEED_K = 4;
	const LINSPEED_MAX = 2;
	const LINSPEED_LOOP_MAX = 10;
	function linearSpeedRescale(x, loop, invert) {
		const max = loop ? LINSPEED_LOOP_MAX : LINSPEED_MAX;
		x = Math.min(Math.max(x, 0), 1);
		const v = max * (Math.exp(LINSPEED_K * x) - 1) / (Math.exp(LINSPEED_K) - 1);
		return invert ? -v : v;
	}

	// inversa di linearSpeedRescale (valore assoluto -> posizione dello slider)
	function linearSpeedToSlider(v, loop) {
		const max = loop ? LINSPEED_LOOP_MAX : LINSPEED_MAX;
		v = Math.min(Math.abs(v), max);
		return Math.log(1 + v / max * (Math.exp(LINSPEED_K) - 1)) / LINSPEED_K;
	}

	// curva dei preset vecchi (slider -1..1 con segno, cubica): serve solo a
	// convertirli al caricamento (restoreDataV2)
	function linearSpeedRescaleV1(x) {
		if (x < 0)
			return -linearSpeedRescaleV1(-x);
		const D = .01;
		if (x < D)
			return 0;
		x = (x - D) / (1 - D);
		x = x * x * x * 2;
		return x;
	}


	function lfoAmpRescale(x) {
		const D = .01;
		x = x < D ? 0 : (x - D) / (1 - D);
		x = x * x * x * .5;
		return x;
	}

	function delayLengthRescale(x) {
		const D = .01;
		x = x < D ? 0 : (x - D) * (1 - D);
		x = Math.round(x * x * x * 3000) / 1000;
		return x;
	}

	const LEFTTRACTIONVALUE = .0005;
	const RIGHTTRACTIONVALUE = .2;
	function tractionRescale(x) {
		return LEFTTRACTIONVALUE * Math.pow(RIGHTTRACTIONVALUE / LEFTTRACTIONVALUE, x);
	}

	function lfoSpeedRescale(x) {
		return Math.pow(x, 3) * 10;
	}

	function cutoffToAlpha(cutoff) {
		return 1 - Math.exp(-2 * Math.PI * cutoff / sampleRate);
	}

	function alphaToCutoff(alpha) {
		return -(sampleRate / (2 * Math.PI)) * Math.log(1 - alpha);
	}

	function amplitudeToDb(amplitude) {
		if (amplitude <= 0) {
			return -96; // l'ampiezza nulla corrisponde a -∞ dB
		}
		return Math.max(-96, 20 * Math.log10(amplitude));
	}

	const G = 0.54;	// tipico della finestra di Hamming
	const dbfsToAmplitudeFactor = (fftSize / 2) * G;
	const amplitudeToDBFSFactor = 1 / dbfsToAmplitudeFactor;
	const EPS = 1e-12;
	function amplitudeToDBFS(amplitude) {
		const a = Math.abs(amplitude) * amplitudeToDBFSFactor;
		const dBFS = 20 * Math.log10(Math.max(a, EPS));
		return dBFS;
	}

	function dbfsToAmplitude(dbfs) {
		const amp = Math.pow(10, dbfs / 20);
		return amp * amplitudeToDBFSFactor;
	}

	function dbToAmplitude(db) {
		return Math.pow(10, db / 20);
	}







	//------------------------------------------------------------------
	/**
	 * PARAMETRI DI SISTEMA
	 * Precalcolati per evitare ricalcoli inutili durante il loop audio.
	 */
	const SAMPLE_RATE = sampleRate;          // Frequenza di campionamento in Hz
	const FFT_SIZE = fftSize;              // Dimensione della FFT (numero di punti)
	const OVERLAP = overlap;                  // Fattore di overlap
	const HOP_SIZE = FFT_SIZE / OVERLAP;               // 1024 campioni
	const FREQ_PER_BIN = SAMPLE_RATE / FFT_SIZE;           // ~11.71875 Hz
	const PHASE_TO_FREQ = SAMPLE_RATE / (2 * Math.PI * HOP_SIZE); // ~7.45719 Hz/rad

	const freqCentrale = new Float32Array(FFT_SIZE / 2 + 1).map((e,i)=> i * FREQ_PER_BIN); // Frequenza centrale di un bin k
	const faseAttesa = new Float32Array(FFT_SIZE / 2 + 1).map((e,i)=> normalize(2 * Math.PI * i * HOP_SIZE / FFT_SIZE));

	/**
	 * Normalizza un angolo in radianti nell'intervallo [-π, π].
	 */
	function normalizzaFase(rad, center = 0) {
		//return Math.atan2(Math.sin(rad), Math.cos(rad));
		while((rad-center)>=Math.PI) rad -= twoPi;
		while((rad-center)<-Math.PI) rad += twoPi;	
		return rad;
	}

	/**
	 * Stima la frequenza istantanea (Hz) partendo dall'indice del bin FFT
	 * e dalla differenza di fase misurata tra due frame consecutivi.
	 *
	 * @param {number} indiceBanda - Indice del bin (0 <= k <= N/2)
	 * @param {number} diffFase    - Differenza di fase grezza normalizzata in [-π, π]
	 * @returns {number} Frequenza istantanea in Hz
	 */
	function calcolaFrequenzaDaDifferenzaFase(indiceBanda, diffFase) {

		// Deviazione di fase rispetto al centro del bin (unwrapping locale)
		const deviazioneFase = normalizzaFase(diffFase - faseAttesa[indiceBanda], 0);
		// Conversione della deviazione angolare in spostamento di frequenza
		return freqCentrale[indiceBanda] + deviazioneFase * PHASE_TO_FREQ;
	}

	/**
	 * Data una frequenza, restituisce il bin FFT più vicino e la differenza di fase
	 * normalizzata che la rappresenta esattamente nel contesto del Phase Vocoder.
	 *
	 * @param {number} frequenzaHz - Frequenza target in Hz
	 * @returns {{indiceBanda: number, diffFase: number}}
	 */
	// terna [indiceBanda, diffFase, deviazioneNecessaria] riusata fra le
	// chiamate: in custom-merge.js:doIt() viene chiamata una volta per punto
	// emesso (potenzialmente migliaia a frame) piu' una volta per banda, va
	// letta subito e non conservata fra una chiamata e la successiva.
	const calcolaIndiceEDifferenzaFaseDaFrequenzaOut = [0, 0, 0];
	function calcolaIndiceEDifferenzaFaseDaFrequenza(frequenzaHz) {
		// Quantizzazione al bin più vicino.
		// NOTA: se la frequenza cade oltre ±π/2 dal centro del bin originale,
		// l'indice cambierà. Questo è CORRETTO e desiderato nel PV.
		let indiceBanda = Math.round(frequenzaHz / FREQ_PER_BIN);
		indiceBanda = Math.max(0, Math.min(indiceBanda, FFT_SIZE / 2));


		// Quanto deve spostarsi la fase rispetto a questo nuovo centro bin
		// per rappresentare esattamente frequenzaHz?
		const deviazioneNecessaria = (frequenzaHz - freqCentrale[indiceBanda]) / PHASE_TO_FREQ;

		// Ricompone la differenza di fase che, passata alla funzione inversa,
		// restituirà ESATTAMENTE frequenzaHz.
		const diffFase = normalizzaFase(faseAttesa[indiceBanda] + deviazioneNecessaria, faseAttesa[indiceBanda]);

		calcolaIndiceEDifferenzaFaseDaFrequenzaOut[0] = indiceBanda;
		calcolaIndiceEDifferenzaFaseDaFrequenzaOut[1] = diffFase;
		calcolaIndiceEDifferenzaFaseDaFrequenzaOut[2] = deviazioneNecessaria;
		return calcolaIndiceEDifferenzaFaseDaFrequenzaOut;
	}



	function testCalcoliFaseFrequenza() {
		let f1 = Math.random()*100* Math.random()*100;
		let [ indiceBanda, diffFase ] = calcolaIndiceEDifferenzaFaseDaFrequenza(f1);
		let f2 = calcolaFrequenzaDaDifferenzaFase(indiceBanda, diffFase);
		console.log(`Freq: [${f1.toFixed(2)}, ${f2.toFixed(2)}], Indice banda: ${indiceBanda}, Diff fase: ${diffFase.toFixed(4)}`);

		let band = Math.floor(Math.random() * (FFT_SIZE / 2 + 1));
		let diff = faseAttesa[band];
		diff +=  diff * (Math.random()*2-1)*.1; 
		let f3 = calcolaFrequenzaDaDifferenzaFase(band, diff);
		let [ b2, d2 ] = calcolaIndiceEDifferenzaFaseDaFrequenza(f3);
		console.log(`Banda: [${band}=>${b2}], Diff fase: [${diff.toFixed(4)}=>${d2.toFixed(4)}] freq: ${f3.toFixed(2)}`);
	}

	//------------------------------------------------------------------





	const now = () => new Date().getTime();
	let exp = {
		createHammingWindow, normalize,
		fft, fftSize, windowSize, overlap, hopSize,
		doPhaseVocoder, simplifiedPhaseVocoder,
		createSimplifiedAnalysisAtPoint, simplifiedResynthesize,
		// complexSpectrumToPhaseVocoder, phaseVocoderToComplexSpectrum,
		//simplified_complexSpectrumToPhaseVocoder,
		simplified_phaseVocoderToComplexSpectrum,
		frequencyToPhaseDeviation,
		phaseDeviationToFrequency,
		bandToFrequency,
		transpose,

		resetPhases,
		linearSpeedRescale,
		linearSpeedToSlider,
		linearSpeedRescaleV1,
		lfoAmpRescale,
		delayLengthRescale,
		tractionRescale,
		lfoSpeedRescale,
		cutoffToAlpha,
		alphaToCutoff,
		amplitudeToDb,
		dbToAmplitude,
		amplitudeToDBFS,
		dbfsToAmplitude,

		now,

		freqCentrale,
		faseAttesa,
		calcolaFrequenzaDaDifferenzaFase,
		calcolaIndiceEDifferenzaFaseDaFrequenza,
		testCalcoliFaseFrequenza
	};
	return exp;
}



//------------------------------------------------------------------
// Equalizzatore spettrale del tab spectral (v. spectral-spec.md sez. 3).
// Una sola funzione params -> ampiezze, usata dal worker per applicare la curva
// ai bin e dal main thread (spectral-view.js) per disegnarla: la curva disegnata
// e' per costruzione quella che si sente. Niente DOM qui (il worker importa
// questo file).
//
// Le risposte sono le ampiezze dei biquad RBJ (cookbook) valutate alla frequenza
// di ogni bin; i cut a 24/48 dB/oct sono la risposta Butterworth (Q 0.707)
// elevata a potenza 2/4, cioe' sezioni in cascata.

const EQ_FREQ_MIN = 20;
const EQ_FREQ_MAX = 20000;
const EQ_BAND_GAIN_MAX = 18;		// dB, per banda (+/-)
const EQ_Q_MIN = 0.3;
const EQ_Q_MAX = 12;
const EQ_CURVE_MAX_DB = 12;			// tetto della curva totale (prima del gain di sezione)
const EQ_SLOPES = [12, 24, 48];
const EQ_BAND_TYPES = [
	['lowcut', 'lowshelf'],
	['peak'],
	['peak'],
	['peak'],
	['highshelf', 'highcut'],
];
const EQ_BAND_DEFAULTS = [
	{ on: true, type: 'lowshelf', freq: 80, gain: 0, q: 0.7, slope: 12 },
	{ on: true, type: 'peak', freq: 250, gain: 0, q: 1 },
	{ on: true, type: 'peak', freq: 1000, gain: 0, q: 1 },
	{ on: true, type: 'peak', freq: 4000, gain: 0, q: 1 },
	{ on: true, type: 'highshelf', freq: 10000, gain: 0, q: 0.7, slope: 12 },
];

// EQ "free": curva a segmenti fra punti {freq, gain}, dritti in log(f) / dB.
// Un punto a EQ_FREE_DB_MIN vale gain 0 esatto (-inf dB), non -60 dB. Due punti
// alla stessa frequenza fanno un taglio verticale
const EQ_TYPES = ['bands', 'free'];
const EQ_FREE_DB_MIN = -60;

function eqDefaultPoints() {
	return [{ freq: EQ_FREQ_MIN, gain: 0 }, { freq: EQ_FREQ_MAX, gain: 0 }];
}

function eqDefaultBand(i) {
	return Object.assign({}, EQ_BAND_DEFAULTS[i]);
}

function eqDefault() {
	return { type: 'bands', bypass: false, bands: EQ_BAND_DEFAULTS.map((b, i) => eqDefaultBand(i)), points: eqDefaultPoints() };
}

// JSON dell'EQ piatto: default degli hidden [par] eqX/eqY/eqM e di inparams
function eqDefaultJson() {
	return JSON.stringify(eqDefault());
}

// testo JSON (o oggetto) -> EQ completo e nei range. Un campo malformato o
// mancante prende il default; logFn(msg), se c'e', riceve una riga per ogni
// correzione
function eqParse(src, logFn) {
	let o = src;
	if (typeof src == 'string') {
		try {
			o = src ? JSON.parse(src) : null;
		}
		catch (e) {
			if (logFn)
				logFn('JSON non valido, uso l\'EQ piatto: ' + e.message);
			o = null;
		}
	}
	const eq = eqDefault();
	if (!o || typeof o != 'object')
		return eq;
	const note = msg => { if (logFn) logFn(msg); };
	const num = (v, min, max, def, what) => {
		v = Number(v);
		if (v === undefined || !isFinite(v)) {
			note(`${what} mancante o non numerico, uso ${def}`);
			return def;
		}
		return Math.min(max, Math.max(min, v));
	};
	eq.bypass = !!o.bypass;
	const bands = Array.isArray(o.bands) ? o.bands : [];
	if (bands.length != 5)
		note(`attese 5 bande, trovate ${bands.length}`);
	for (let i = 0; i < 5; i++) {
		const b = bands[i];
		const d = eq.bands[i];
		if (!b || typeof b != 'object')
			continue;
		const w = `banda ${i + 1}:`;
		d.on = b.on === undefined ? true : !!b.on;
		if (EQ_BAND_TYPES[i].indexOf(b.type) >= 0)
			d.type = b.type;
		else
			note(`${w} tipo "${b.type}" non valido, uso ${d.type}`);
		d.freq = num(b.freq, EQ_FREQ_MIN, EQ_FREQ_MAX, d.freq, w + ' freq');
		d.gain = num(b.gain === undefined ? 0 : b.gain, -EQ_BAND_GAIN_MAX, EQ_BAND_GAIN_MAX, 0, w + ' gain');
		d.q = num(b.q, EQ_Q_MIN, EQ_Q_MAX, d.q, w + ' q');
		if (i == 0 || i == 4)
			d.slope = EQ_SLOPES.indexOf(Number(b.slope)) >= 0 ? Number(b.slope) : 12;
	}
	// type e points mancano nei preset precedenti all'EQ free: restano i default
	if (EQ_TYPES.indexOf(o.type) >= 0)
		eq.type = o.type;
	if (Array.isArray(o.points) && o.points.length) {
		eq.points = o.points.map((p, i) => ({
			freq: num(p && p.freq, EQ_FREQ_MIN, EQ_FREQ_MAX, 1000, `punto ${i + 1}: freq`),
			gain: num(p && p.gain, EQ_FREE_DB_MIN, EQ_CURVE_MAX_DB, 0, `punto ${i + 1}: gain`),
		}));
		// sort stabile: due punti alla stessa frequenza tengono il loro ordine
		eq.points.sort((a, b) => a.freq - b.freq);
	}
	return eq;
}

const eqIsCut = type => type == 'lowcut' || type == 'highcut';

// la banda cambia qualcosa? (un cut acceso si', una campana/shelf solo se ha gain)
function eqBandActive(b) {
	return b.on && (eqIsCut(b.type) || b.gain != 0);
}

// EQ piatto o in bypass: la curva vale 1 ovunque
function eqIsFlat(eq) {
	return eq.bypass || !(eq.type == 'free' ? eq.points.some(p => p.gain != 0) : eq.bands.some(eqBandActive));
}

// coefficienti RBJ della banda, piu' l'esponente da dare a |H|^2 (sezioni
// in cascata dei cut a 24/48 dB/oct)
function eqBandCoefs(b, sampleRate) {
	const f0 = Math.min(b.freq, sampleRate * .49);
	const w0 = 2 * Math.PI * f0 / sampleRate;
	const cos = Math.cos(w0), sin = Math.sin(w0);
	let q = b.q, power = 1;
	if (eqIsCut(b.type) && b.slope != 12) {
		q = Math.SQRT1_2;
		power = b.slope / 12;
	}
	const alpha = sin / (2 * q);
	const A = Math.pow(10, b.gain / 40);
	const sA = 2 * Math.sqrt(A) * alpha;
	let b0, b1, b2, a0, a1, a2;
	switch (b.type) {
		case 'peak':
			b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
			a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
			break;
		case 'lowshelf':
			b0 = A * ((A + 1) - (A - 1) * cos + sA);
			b1 = 2 * A * ((A - 1) - (A + 1) * cos);
			b2 = A * ((A + 1) - (A - 1) * cos - sA);
			a0 = (A + 1) + (A - 1) * cos + sA;
			a1 = -2 * ((A - 1) + (A + 1) * cos);
			a2 = (A + 1) + (A - 1) * cos - sA;
			break;
		case 'highshelf':
			b0 = A * ((A + 1) + (A - 1) * cos + sA);
			b1 = -2 * A * ((A - 1) + (A + 1) * cos);
			b2 = A * ((A + 1) + (A - 1) * cos - sA);
			a0 = (A + 1) - (A - 1) * cos + sA;
			a1 = 2 * ((A - 1) - (A + 1) * cos);
			a2 = (A + 1) - (A - 1) * cos - sA;
			break;
		case 'lowcut':
			b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
			a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
			break;
		default: // highcut
			b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
			a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
	}
	return {
		nb: (b0 + b1 + b2) * (b0 + b1 + b2), nb1: 4 * (b0 * b1 + 4 * b0 * b2 + b1 * b2), nb2: 16 * b0 * b2,
		na: (a0 + a1 + a2) * (a0 + a1 + a2), na1: 4 * (a0 * a1 + 4 * a0 * a2 + a1 * a2), na2: 16 * a0 * a2,
		power, sampleRate
	};
}

// ampiezza (non dB) della banda alla frequenza f, dai coefficienti di eqBandCoefs.
// |H(e^jw)|^2 nella forma del cookbook, con phi = sin^2(w/2)
function eqBandAmp(c, f) {
	const s = Math.sin(Math.PI * f / c.sampleRate);
	const phi = s * s;
	const num = c.nb - c.nb1 * phi + c.nb2 * phi * phi;
	const den = c.na - c.na1 * phi + c.na2 * phi * phi;
	let m2 = den > 0 ? Math.max(num, 0) / den : 0;
	if (c.power != 1)
		m2 = Math.pow(m2, c.power);
	return Math.sqrt(m2);
}

// ampiezza della curva free alla frequenza f; costante fuori dai punti estremi
function eqFreeAmp(points, f) {
	const n = points.length;
	let i = 0;
	while (i < n && points[i].freq <= f)
		i++;
	let db;
	if (i == 0)
		db = points[0].gain;
	else if (i == n)
		db = points[n - 1].gain;
	else {
		const a = points[i - 1], b = points[i];
		db = a.gain + (b.gain - a.gain) * Math.log(f / a.freq) / Math.log(b.freq / a.freq);
	}
	return db <= EQ_FREE_DB_MIN ? 0 : Math.pow(10, db / 20);
}

// curva totale (ampiezze) sulle frequenze freqs[i] -> out[i]: prodotto delle
// bande attive, col tetto di EQ_CURVE_MAX_DB, per gainLin (gain di sezione,
// lineare, applicato dopo il tetto). Ritorna out.
function eqResponse(eq, freqs, sampleRate, out, gainLin) {
	if (gainLin === undefined)
		gainLin = 1;
	out = out || new Float32Array(freqs.length);
	if (eq.type == 'free' && !eq.bypass) {
		for (let i = 0; i < freqs.length; i++)
			out[i] = eqFreeAmp(eq.points, freqs[i]) * gainLin;
		return out;
	}
	const coefs = eq.bypass ? [] : eq.bands.filter(eqBandActive).map(b => eqBandCoefs(b, sampleRate));
	const cap = Math.pow(10, EQ_CURVE_MAX_DB / 20);
	for (let i = 0; i < freqs.length; i++) {
		let v = 1;
		for (const c of coefs)
			v *= eqBandAmp(c, freqs[i]);
		out[i] = Math.min(v, cap) * gainLin;
	}
	return out;
}

// curva per i bin di una FFT: out ha fftSize/2 + 1 elementi, il bin i sta a
// i * sampleRate / fftSize. Ritorna false se la curva vale 1 ovunque (EQ
// piatto o in bypass, gain di sezione 0): il worker salta la moltiplicazione.
function eqCurve(eq, gainDb, fftSize, sampleRate, out) {
	const flat = eqIsFlat(eq);
	if (flat && !gainDb)
		return false;
	const n = fftSize / 2 + 1;
	if (!eqCurve.freqs || eqCurve.freqs.length != n || eqCurve.sr != sampleRate) {
		eqCurve.freqs = new Float32Array(n);
		eqCurve.sr = sampleRate;
		for (let i = 0; i < n; i++)
			eqCurve.freqs[i] = i * sampleRate / fftSize;
	}
	eqResponse(eq, eqCurve.freqs, sampleRate, out, Math.pow(10, (gainDb || 0) / 20));
	return true;
}
