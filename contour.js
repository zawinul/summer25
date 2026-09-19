
// factory: alloca staticamente stops/avg/max/ret (ridimensionati solo se
// fftMagnitudes.length cresce oltre la capacita' corrente) cosicche' la
// funzione ritornata non faccia mai "new" a regime. Istanze diverse hanno
// array distinti.
function createCalcolaProfiloSpettrale() {
	let capacity = 0;
	let stops = new Int32Array(0);
	let avg = new Float64Array(0);
	let max = new Float64Array(0);
	let ret = new Float64Array(0);
	let retView = null, retViewLen = -1;
	let oldres = -1;

	function ensureCapacity(size) {
		if (size <= capacity)
			return;
		capacity = size;
		stops = new Int32Array(capacity + 2);
		avg = new Float64Array(capacity + 2);
		max = new Float64Array(capacity + 2);
		ret = new Float64Array(capacity);
		retView = null;
		retViewLen = -1;
	}

	return function calcolaProfiloSpettrale(fftMagnitudes, resolution) {
		const LEFTSTEPS = 3;
		const RIGHTSTEPS = fftMagnitudes.length;
		const steps = LEFTSTEPS * Math.pow(RIGHTSTEPS/LEFTSTEPS, resolution);
		const fact = Math.log(fftMagnitudes.length)/Math.log(steps);
		if (oldres!=resolution) {
			console.log({steps, fact});
			oldres = resolution;
		}

		ensureCapacity(fftMagnitudes.length);

		let x = fftMagnitudes;
		stops[0] = 0;
		stops[1] = 1;
		let nstops = 2, curstop = 1;
		while(true) {
			curstop = Math.round(Math.max(curstop+1, curstop * fact));
			curstop = Math.min(curstop, x.length);
			stops[nstops++] = curstop;
			if (curstop >= x.length)
				break;
		}
		for (let i = 0; i < nstops; i++) {
			avg[i] = 0;
			max[i] = 0;
		}
		curstop = 0;
		for(let i=0;i<x.length;i++) {
			avg[curstop] += x[i];
			max[curstop] = Math.max(max[curstop], x[i]);
			if(i >= stops[curstop+1]) {
				avg[curstop] /= (stops[curstop+1] - stops[curstop]);
				curstop++;
			}
		}
		avg[curstop] = x[x.length-1];
		max[curstop] = x[x.length-1];

		let currstop=0;
		let left=0, right=1;
		let yleft=avg[left], yright=avg[right];
		for(let i=0;i<x.length;i++) {
			if (i>=right) {
				currstop++;
				left=stops[currstop];
				right=stops[currstop+1];
				// yleft=avg[currstop]
				// yright=avg[currstop+1];
				yleft=max[currstop]
				yright=max[currstop+1];
				// yleft= (max[currstop] + avg[currstop]) / 2;
				// yright= (max[currstop+1] + avg[currstop+1]) / 2;
			}
			let y = yleft + (yright - yleft) * (i - left) / (right - left);
			ret[i] = y;
		}

		if (retViewLen !== x.length) {
			retView = ret.subarray(0, x.length);
			retViewLen = x.length;
		}
		return retView;
	};
}
/*
// Esempio di utilizzo:

// Supponiamo di avere le magnitudini della FFT in un array
// (qui generiamo dati casuali per l'esempio)
const magnitudiniFFT = new Float32Array(4096);
for (let i = 0; i < 2048; i++) {
	// Simuliamo dei picchi spettrali
	if (i > 100 && i < 120) magnitudiniFFT[i] = Math.random() * 0.8 + 0.1;
	if (i > 500 && i < 530) magnitudiniFFT[i] = Math.random() * 0.6 + 0.1;
	if (i > 1500 && i < 1550) magnitudiniFFT[i] = Math.random() * 0.4 + 0.05;
	else magnitudiniFFT[i] += Math.random() * 0.05;
}


const sampleRate = 44100;
const calcolaProfiloSpettrale = createCalcolaProfiloSpettrale();
const profiloSpettrale = calcolaProfiloSpettrale(magnitudiniFFT, sampleRate);

console.log("Profilo Spettrale Calcolato:", profiloSpettrale);
console.log("Lunghezza del Profilo:", profiloSpettrale.length);
*/
