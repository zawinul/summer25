/*
	custom-merge.js - compilazione ed esecuzione degli scriptlet di merge custom
	dentro il worker vocoder.

	Contratto della funzione "process" (nuovo):

		Vede come variabili locali le chiavi di cfg, fra cui:
			nbands       numero di bande (= fftSize / 2)
			sampleRate   frequenza di campionamento
			sx, sy       array di nbands oggetti { f, a }, indice = banda:
			             f = frequenza reale della banda (centro + deviazione di fase),
			             a = magnitude. Sono riusati fra un frame e l'altro: leggerli,
			             non conservarne i riferimenti.
			mix          crossfade X/Y (0..1), alias merge
			slider1/2    i due slider custom (customValue1/2)
			mousex/mousey, t, count
			randomizer   factory di rumore pseudo-casuale deterministico
		e l'oggetto mem come memoria persistente fra le chiamate.

		DEVE restituire un unico array di oggetti { f, a }, senza vincoli sulla
		lunghezza. In ricostruzione ogni { f, a } viene ributtato nella banda piu'
		vicina: le ampiezze della stessa banda si sommano, la frequenza della banda
		e' la media delle frequenze pesata per l'ampiezza gia' accumulata.

	Gli script utente sono compilati con new Function, senza sandbox. E' voluto.
*/

let customMerge = (function () {

	let initFunction = function (_, mem) { };
	let procFunction = function (_, mem) {
		let { sx, sy, mix, nbands } = _;
		let out = [];
		for (let i = 0; i < nbands; i++) {
			out.push({ f: sx[i].f, a: sx[i].a * (1 - mix) });
			out.push({ f: sy[i].f, a: sy[i].a * mix });
		}
		return out;
	};
	let cfg = {
		global: {},
		t0: Date.now(),
		count: 0,
		t: 0,
		mix: .5,
		merge: .5,
		s1: .5,
		s2: .5,
		slider1: 0,
		slider2: 0,
		mousex: 0,
		mousey: 0
	};
	const mem = {};

	// accumulatori per la ricostruzione dello spettro (riusati ad ogni frame)
	let accF = null;
	let accA = null;

	function randomizer(seed) {
		seed = seed || Math.random() * 1000;
		/*
		dato un valore float "seed" restituisce un numero pseudo-casuale tra 0 e 1, sempre lo stesso per lo stesso seed.
		La funzione deve essere veloce e assicurare che anche a piccole variazioni di seed corrispondano numeri molto diversi (es. seed=1 e seed=1.001 devono restituire numeri molto diversi).
		*/
		function seedRandom(seed) {
			// Hash function migliorata basata su algoritmo ad hoc
			// Per ogni variabile seed piccola, genera un output altamente diverso

			// Converte il seed in un valore intero a 32-bit usando XOR e shift
			let x = Math.abs(seed);

			// Applica operazioni non lineari per ottenere alta sensibilità
			x = Math.sin(x) * 43758.5453;

			// Sposta la parte decimale in posizioni diverse per aumentare la diversità
			x = ((x * 2747636419) ^ (x >> 13)) * 0.000000000931322574615478515625;

			// Estrae solo la parte frazionaria come risultato
			return x - Math.floor(x);
		}

		return x=>seedRandom(seed + x);
	}

	function init(_fftSize, _overlap, _sampleRate) {
		cfg.fftSize = _fftSize;
		cfg.overlap = _overlap;
		cfg.sampleRate = _sampleRate;
		cfg.nbands = _fftSize / 2;
		cfg.t0 = Date.now();

		// array di input riusati: un oggetto per banda, indice === banda
		cfg.sx = Array.from({ length: cfg.nbands }, () => ({ f: 0, a: 0 }));
		cfg.sy = Array.from({ length: cfg.nbands }, () => ({ f: 0, a: 0 }));

		cfg.randomizer = randomizer;

		// +1 perche' calcolaIndiceEDifferenzaFaseDaFrequenza puo' arrivare a fftSize/2
		accF = new Float32Array(cfg.nbands + 1);
		accA = new Float32Array(cfg.nbands + 1);
	}

	function setup(initScript, procScript) {
		try {
			log('Custom merge setup', initScript, procScript);
			const vars = Object.keys(cfg).join(', ');
			const initText = `
                let { ${vars} } = _;
                _=null;
                ${initScript};`;

			const _initFunction = new Function('_', 'mem', initText);
			_initFunction(cfg, mem);

			const procText = `
                let { ${vars} } = _;
                _=null;

                ${procScript}\n`;

			const _procFunction = new Function('_', 'mem', procText);

			const probe = _procFunction(cfg, mem);
			if (!Array.isArray(probe))
				throw new Error('lo script process deve restituire un array di { f, a }');

			// tutto ok, salvo gli script originali (per debug o reset)
			initFunction = _initFunction;
			procFunction = _procFunction;
		}
		catch (e) {
			log('Errore in custom merge setup:', e);
		}
	};

	function doIt(frame1, frame2, outFrame, mousex, mousey, merge, slider1, slider2) {
		const nbands = cfg.nbands;
		const { sx, sy } = cfg;

		for (let i = 0; i < nbands; i++) {
			const dev1 = frame1.phaseDeviation[i];
			const dev2 = frame2.phaseDeviation[i];
			sx[i].f = calcolaFrequenzaDaDifferenzaFase(i, faseAttesa[i] + dev1);
			sy[i].f = calcolaFrequenzaDaDifferenzaFase(i, faseAttesa[i] + dev2);
			sx[i].a = frame1.magnitudes[i];
			sy[i].a = frame2.magnitudes[i];
		}

		cfg.t = Date.now() - cfg.t0;
		cfg.count++;
		cfg.mix = cfg.merge = merge;
		cfg.s1 = slider1;
		cfg.s2 = slider2;
		Object.assign(cfg, { mousex, mousey, slider1, slider2 });

		const out = procFunction(cfg, mem);

		outFrame.magnitudes.fill(0);
		outFrame.phaseDeviation.fill(0);
		accF.fill(0);
		accA.fill(0);

		if (Array.isArray(out)) {
			for (let k = 0; k < out.length; k++) {
				const p = out[k];
				if (!p)
					continue;
				const a = p.a;
				if (!(a > 0))
					continue;
				const f = p.f;
				const [band] = calcolaIndiceEDifferenzaFaseDaFrequenza(f);
				accF[band] = (f * a + accF[band] * accA[band]) / (accA[band] + a);
				accA[band] += a;
			}
		}

		for (let band = 0; band <= nbands; band++) {
			if (accA[band] <= 0)
				continue;
			const [, , phdev] = calcolaIndiceEDifferenzaFaseDaFrequenza(accF[band]);
			outFrame.magnitudes[band] = accA[band];
			outFrame.phaseDeviation[band] = phdev;
		}
	}

	return {
		init, setup, doIt
	}
})();
