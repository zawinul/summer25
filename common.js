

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

		return function simplifiedAnalysisAtPoint(signal, point) {
			const len = signal.length;

			starts[0] = modlen(Math.round(point + len - windowSize / 2 - hopSize / 2), len);
			starts[1] = modlen(starts[0] + hopSize, len);

			// analizza 2 slice a 1 hop di distanza per poter fare la differenza e calcolare la ph voc
			for (let s = 0; s < 2; s++) {
				const start = starts[s];
				const slice = slices[s];
				for (let i = 0; i <= windowSize; i++)
					slice[i] = signal[modlen(start + i + len, len)] * window[i];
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


