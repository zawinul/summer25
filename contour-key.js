/*
	contour-key.js - inviluppo di uno spettro { f, a } campionato su punti
	equispaziati in chiave (numero di nota MIDI), non in banda/Hz.

	Usata da custom-merge.js per il contour() offerto agli scriptlet. Non
	sostituisce calcolaProfiloSpettrale (contour.js): quella resta com'e', la usa
	anche vocoder.js per altro (cx/cy). Questa e' un algoritmo diverso, per un
	altro uso.

	Perche' in chiave e non in Hz: le bande FFT sono equispaziate in Hz, quindi
	linearmente PIU' fitte in semitoni verso gli acuti (tra due ottave alte
	cadono molte piu' bande che tra due ottave basse). Un profilo con lo stesso
	numero di "mosse" per ottava a qualunque altezza, invece, corrisponde meglio
	a come si sente la timbrica - ed e' quello che chiedono hzToKey/keyToHz gia'
	in mano agli scriptlet.

	resolution va da 0 (pochi punti, mosse ampie) a 1 (un punto per banda circa).
	keyMin/keyMax delimitano il range di chiavi campionate (tipicamente
	hzToKey(20) e hzToKey(sampleRate/2), calcolati una volta dal chiamante).

	Ogni punto e' la media pesata delle ampiezze delle bande vicine, con un peso
	gaussiano nello spazio-chiave centrato sul punto: le bande gravi (poche per
	semitono) contribuiscono a piu' punti, quelle acute (tante per semitono) si
	mediano dentro pochi punti. Un punto senza bande abbastanza vicine (spettro
	rado, es. poche sinusoidi) eredita l'ampiezza del punto precedente invece di
	cadere a zero: e' un inviluppo, non deve avere buchi tra i parziali.

	Ritorna { keyMin, keySpacing, amps }: amps.length punti equispaziati in
	chiave da keyMin a keyMin + keySpacing * (amps.length - 1).
*/
function calcolaProfiloChiave(spectrum, resolution, keyMin, keyMax, hzToKey) {
	const MINPOINTS = 4;
	const maxpoints = Math.max(MINPOINTS, spectrum.length);
	const nPoints = Math.max(2, Math.round(MINPOINTS * Math.pow(maxpoints / MINPOINTS, resolution)));
	const keySpacing = (keyMax - keyMin) / (nPoints - 1);

	// sigma della gaussiana in spazio-chiave: meta' della spaziatura fra i punti,
	// cosi' le finestre di punti adiacenti si sovrappongono di circa un sigma.
	// W e' la finestra (in punti, non in bande) oltre la quale il contributo di
	// una banda e' trascurabile - 2 punti = 4 sigma, resta piccola e costante
	// qualunque sia resolution, quindi il costo resta O(bande).
	const sigma = keySpacing * .5;
	const W = 2;

	const weightedSum = new Float64Array(nPoints);
	const weightSum = new Float64Array(nPoints);

	for (let i = 0; i < spectrum.length; i++) {
		const a = spectrum[i].a;
		if (!(a > 0))
			continue;
		const f = spectrum[i].f;
		if (!(f > 0))
			continue;
		const key = hzToKey(f);
		if (key < keyMin || key > keyMax)
			continue;

		const centerIdx = (key - keyMin) / keySpacing;
		const j0 = Math.max(0, Math.floor(centerIdx - W));
		const j1 = Math.min(nPoints - 1, Math.ceil(centerIdx + W));
		for (let j = j0; j <= j1; j++) {
			const dk = key - (keyMin + j * keySpacing);
			const w = Math.exp(-0.5 * (dk / sigma) * (dk / sigma));
			weightedSum[j] += a * w;
			weightSum[j] += w;
		}
	}

	const amps = new Float32Array(nPoints);
	let lastValid = 0;
	for (let j = 0; j < nPoints; j++) {
		if (weightSum[j] > 0)
			lastValid = weightedSum[j] / weightSum[j];
		amps[j] = lastValid;
	}

	return { keyMin, keySpacing, amps };
}
