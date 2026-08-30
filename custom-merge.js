let customMerge = (function () {

    let initFunction = function (cfg) { };
    let procFunction = function (cfg) {
        let { fx, ax, fy, ay, mix } = cfg;
        for (let i = 0; i < fx.length; i++) {
            ax[i] *= 1-mix;
            ay[i] *= mix;
        }
    };
    let cfg = {
        global: {},
        t0: Date.now(),
        count: 0,
        mix: .5,
        s1: .5,
        s2: .5
    };
    const mem = {};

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
        cfg.nbands = _fftSize/2;
        cfg.t0 = Date.now();
        cfg.fx = new Float32Array(cfg.fftSize).fill(0);
        cfg.fy = new Float32Array(cfg.fftSize).fill(0);
        cfg.ax = new Float32Array(cfg.fftSize).fill(0);
        cfg.ay = new Float32Array(cfg.fftSize).fill(0);

        cfg.randomizer = randomizer;
        // cfg.f = new Float32Array(cfg.fftSize).fill(0);
        // cfg.a = new Float32Array(cfg.fftSize).fill(0);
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

            _procFunction(cfg, mem);

            // tutto ok, salvo gli script originali (per debug o reset)
            initFunction = _initFunction;
            procFunction = _procFunction;
        }
        catch (e) {
            log('Errore in custom merge setup:', e);
        }
    };

    function doIt(frame1, frame2, outFrame, mousex, mousey, merge, slider1, slider2) {
        let magnitudes = outFrame.magnitudes;
        let { fx, fy, ax, ay } = cfg;
        cfg.mix = merge;
        cfg.s1 = slider1;
        cfg.s2 = slider2;
        for (let i = 0; i < magnitudes.length; i++) {
            let dph1 = frame1.phaseDeviation[i];
            let dph2 = frame2.phaseDeviation[i];

            fx[i] = phaseDeviationToFrequency(dph1, i);
            fy[i] = phaseDeviationToFrequency(dph2, i);
            ax[i] = frame1.magnitudes[i];
            ay[i] = frame2.magnitudes[i];
        }

        cfg.t = Date.now() - cfg.t0;
        cfg.count++;
        Object.assign(cfg, {
            mousex, mousey, merge, slider1, slider2,
        });


        procFunction(cfg, mem);
        outFrame.magnitudes.fill(0);


        for (let w = 0; w < 2; w++) {
            let f = w==0 ? fx : fy;
            let a = w==0 ? ax : ay;
            for (let i = 0; i < f.length; i++) {

                //const [ band, phdev ] = frequencyToPhaseDeviation(f[i]);
                const [band, _, phdev] = calcolaIndiceEDifferenzaFaseDaFrequenza(f[i]);
                const prevMagnitude = outFrame.magnitudes[band];
                const prevPhDev = outFrame.phaseDeviation[band];

                if (prevMagnitude == 0) {
                    outFrame.phaseDeviation[band] = phdev;
                    outFrame.magnitudes[band] = a[i];
                }
                else {
                    let phDevDiff = normalize(phdev - outFrame.phaseDeviation[band]);
                    let newDev = normalize(prevPhDev + merge * phDevDiff);
                    outFrame.phaseDeviation[band] = newDev;
                    outFrame.magnitudes[band] = a[i] + prevMagnitude;
                }
            }
        }
    }

    return {
        init, setup, doIt
    }
})();