customEdit = function () {
    let editing = false;
    let editorsInitialized = false;
    let initEditor, processEditor;
    let samples;

    async function init() {

        $('.do-custom-edit').on('click', open);
        $('.cs-close').on('click', function (evt) {
            editing = false;
            $('.custom-script-frame').addClass('hidden');
        });

        $('.cs-run').on('click', function (evt) {
            $par("merge-mode").val('custom');
            const initScript = initEditor.getValue();
            const processScript = processEditor.getValue();
            vocoderWorker.postMessage({
                type: 'custom-merge',
                initScript,
                processScript
            });
        });

        samples = await _readExamples();
        for (let sample of samples) {
            const option = $(`<option value="${sample.name}">${sample.name}</option>`);
            $('.cs-sample-select').append(option);
        }

        $('.cs-sample-select').on('change click', _onSampleSelect);
        setTimeout(_initMonaco, 100);
    }

    function open() {
        editing = true;
        $('.custom-script-frame').removeClass('hidden');

        if (!editorsInitialized)
            _initializeEditors();

    }

    function _initializeEditors() {
        let initElement = $('.cs-text-init .custom-text')[0];
        let processElement = $('.cs-text-process .custom-text')[0];

        initEditor = monaco.editor.create(initElement, {
            value: '',
            language: 'javascript',
            minimap: {
                enabled: false
            },
            lineNumbers: 'off',
            renderOverviewRuler: false
        });

        processEditor = monaco.editor.create(processElement, {
            value: '',
            language: 'javascript',
            minimap: {
                enabled: false
            },
            lineNumbers: 'off',
            renderOverviewRuler: false
        });

        window.addEventListener("resize", () => {
            initEditor.layout({
                width: initElement.offsetWidth,
                height: initElement.offsetHeight
            });
            processEditor.layout({
                width: processElement.offsetWidth,
                height: processElement.offsetHeight
            });
        });
        editorsInitialized = true;

    }

    function onKey(evt) {
        if (evt.key == 'Escape' && editing) {
            console.log('close');
            $('.cs-close').trigger('click');
            evt.preventDefault();
            return true;
        }
        if (evt.key == 'r' && evt.ctrlKey && editing) {
            $('.cs-run').trigger('click');
            evt.preventDefault();
            return true;
        }
        return false;
    };

    function _initMonaco() {
        // Proxy Monaco Editor workers using a data URL (adapted from: https://github.com/microsoft/monaco-editor/blob/main/docs/integrate-amd-cross.md)
        require.config({
            paths: {
                vs: "https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.29.1/min/vs/"
            }
        });

        window.MonacoEnvironment = {
            getWorkerUrl: function (workerId, label) {
                const baseUrl = "https://cdnjs.cloudflare.com/ajax/libs/monaco-editor/0.29.1/min/";
                const scriptUrl = `${baseUrl}vs/base/worker/workerMain.min.js`;
                const code = `
					self.MonacoEnvironment = { baseUrl: "${baseUrl}" };
					importScripts("${scriptUrl}");
				`;

                return `data:text/javascript;charset=utf-8,${encodeURIComponent(code)}`;
            }
        };

        require(["vs/editor/editor.main"], function () {
            console.log('monaco loaded')
        });
    }

    function _onSampleSelect() {
        const selectedName = $('.cs-sample-select').val();
        const sample = samples.find(s => s.name === selectedName);
        if (sample) {
            initEditor.setValue(sample.initScript);
            processEditor.setValue(sample.processScript);
        }
    }
    /*
    legge da server tramite fetch il file di testo sample-custom.it e fa il parsing per ritornare un array di esempi (oggetto js) gon i campi: name, initScript, processScript.
    nel file gli initScript sono preceduti da una riga con la sintassi: #<nome>:init e i processScript da una riga con la sintassi: #<nome>:process
    uno dei due script può essere opzionale, ma almeno uno dei due deve essere presente per ogni esempio.
    Se all'inizio o alla fine di uno script ci sono delle righe vuote queste vengono eliminate. 
    */
    async function _readExamples() {
        try {
            // Legge il file sample-custom.txt
            const response = await fetch('sample-custom.txt');
            const text = await response.text();

            // Dividi il testo in blocchi separati da #
            const lines = text.split('\n');

            // Struttura per contenere gli esempi
            const examples = {};

            let currentExample = null;
            let currentType = null;
            let currentScript = '';

            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];

                // Controllo se è una nuova sezione (#nome:type)
                if (line.trim().startsWith('#') && line.includes(':')) {
                    // Estrai nome ed eventuali separatori
                    const match = line.trim().match(/^#([^:]+):(.+)$/);
                    if (match) {
                        const exampleName = match[1];
                        const scriptType = match[2];

                        // Se abbiamo uno script precedente, lo salviamo
                        if (currentExample && currentScript) {
                            examples[currentExample][currentType] = currentScript.trim();
                        }

                        // Inizializza nuovo esempio
                        if (!examples[exampleName]) {
                            examples[exampleName] = {};
                        }

                        currentExample = exampleName;
                        currentType = scriptType;
                        currentScript = '';
                    }
                } else if (currentExample) {
                    // Aggiungi la riga allo script corrente
                    if (currentScript) {
                        currentScript += '\n';
                    }
                    currentScript += line;
                }
            }

            // Salva l'ultimo script
            if (currentExample && currentScript) {
                examples[currentExample][currentType] = currentScript.trim();
            }

            // Trasforma l'oggetto in array di oggetti
            const ret = Object.keys(examples).map(name => ({
                name,
                initScript: examples[name]['init'] || '',
                processScript: examples[name]['process'] || ''
            })).filter(example => example.initScript || example.processScript);

            console.log({ ret });
            return ret;
        } catch (error) {
            console.error('Errore durante la lettura degli esempi:', error);
            return [];
        }
    }

    return {
        init,
        onKey,
        open
    }
}();