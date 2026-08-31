# Specifica: componente `codeEditor` (agnostico)

Versione rivista di `code editor prompt.txt`, dopo analisi del codice esistente.

## Contesto

- `custom-merge-edit.js` è già un editor Monaco quasi-modale (`.custom-script-frame`) con **due**
  scriptlet (`init`, `process`), una `<select>` di esempi letti da `sample-custom.txt` e i pulsanti
  Run/Close. Non salva, non ha preset con descrizione, non mostra errori: `customMerge.setup()`
  intercetta l'eccezione e la logga soltanto, quindi oggi l'errore non torna mai al main thread.
- `audio-effect.js` è un modulo ES con esattamente `init` / `onChange` / `process`.
- Monaco 0.29.1 arriva da cdnjs tramite loader AMD; `require.config` è già invocato da
  `custom-merge-edit.js`.
- `main.js:1082` ha già un sistema modale a promise (`openModal` / `closeModals`).

## Obiettivo

Un componente di code editing **riutilizzabile e agnostico**: azioni dei pulsanti, stato iniziale e
libreria dei preset sono **tutti iniettati** dal chiamante. Il custom merge attuale resta funzionante
e invariato; il nuovo componente nasce sganciato, senza wiring verso worker o audio effect.

**Nuovo file `code-editor.js`** (pattern IIFE come gli altri, tab, `log()` con tag proprio, es.
`'code-edit'`), caricato da `index.html`. Non tocca `custom-merge-edit.js`, `custom-merge.js`,
`.custom-script-frame` né il LESS relativo.

## API

```js
openEditor({
    title:       'Custom audio effect',   // intestazione modale
    document:    {                        // stato iniziale (l'oggetto transazionale)
        name:        'my effect',
        description: '',
        scripts:     { init: '…', onChange: '…', process: '…' }
    },
    presets:     [ {name, description, scripts:{init,onChange,process}}, … ],
                                          // array, oppure funzione (anche async) che lo ritorna
    help:        '<h2>…</h2><p>…</p>',    // html, oppure funzione (anche async) che lo ritorna
    actions: {
        try:    async (doc) => { … },     // ritorna ok | errore (vedi sotto)
        save:   async (doc) => { … },
        saveAs: async (doc, newName) => { … },
        close:  async (doc, {dirty}) => { … }   // opzionale: veto sulla chiusura
    }
}) → Promise<doc | null>
```

- **Solo `title` è obbligatorio.** Tutto il resto ha un default, e **ogni pulsante compare solo se il
  relativo handler è iniettato** — così lo stesso componente serve contesti diversi. `Close` c'è
  sempre.
- I tre scriptlet formano **un unico oggetto transazionale**: si aprono, provano, salvano e caricano
  sempre insieme. Gli handler ricevono sempre il documento completo, mai un singolo scriptlet.
- **Esito degli handler**, tollerante a più forme: `undefined` / `true` / `{ok:true}` = successo;
  `{ok:false, message, script?, line?, column?}` oppure un'eccezione lanciata = errore. `message` può
  essere un testo strutturato su più righe. Se `script` e `line` sono presenti l'editor evidenzia la
  riga nello scriptlet giusto; altrimenti prova a dedurli dal testo del messaggio.
- Il risultato della promise è il documento finale, oppure `null` se si è chiuso senza salvare.
  Esporre anche `codeEditor.isOpen()` e `codeEditor.close()` per il resto dell'app.

## UI

- Overlay modale scuro a schermo quasi pieno, con titolo e nome del documento (`*` se ci sono
  modifiche non salvate). La natura modale deve essere evidente: il resto dell'app non è
  interagibile.
- **Tre editor Monaco a fisarmonica verticale** (`INIT`, `ON CHANGE`, `PROCESS`): quello attivo
  prende lo spazio, gli altri due si riducono a header più due o tre righe; click sull'header o Tab
  per commutare. Gli header restano sempre visibili, così si sa sempre dove si è.
- Barra inferiore: a sinistra il **selettore preset**, con nome e descrizione del preset selezionato
  visibili, e conferma se il caricamento sovrascrive modifiche non salvate; a destra
  `Try` · `Save` · `Save as…` · `Close`.
- **Pannello output** in basso *dentro* la modale, per evitare l'effetto sgradevole di modale sopra
  modale: scorrevole, monospace, si apre in caso di errore mostrando il testo strutturato integrale,
  richiudibile. L'esito positivo è invece un feedback transitorio e discreto.
- Anche il **prompt del nome per "Save as"** e la **conferma di uscita con modifiche non salvate**
  sono barre inline nella stessa modale, mai finestre annidate.
- **Help on line**: il testo è html iniettato, e il pulsante `Help` compare solo se quel testo c'è
  davvero. Il pannello copre tutta la modale, scorre, e si chiude con il proprio pulsante o con
  `Esc`. Lo stile è quello di `help/help.css` — già caricato da `index.html` e agganciato tutto a
  `.paper`: se l'html iniettato non porta già un `.paper`, il componente lo incapsula.
- Scorciatoie: `Esc` = Close (o chiude l'help, se aperto), `F1` = Help, `Ctrl+Enter` = Try,
  `Ctrl+S` = Save.
- Etichette UI in inglese, coerenti con l'esistente.

## Note tecniche

- Monaco è già caricato via loader AMD e `custom-merge-edit.js` chiama già `require.config`: il
  caricamento va reso **idempotente e condiviso** (promise a livello di modulo), senza rompere
  l'editor esistente.
- Stili in `style.less` con `style.css` tenuto in sync; indentazione a tab, line ending LF.
- Nel file, un header di commento con **un esempio completo di iniezione** (preset più
  `try` / `save` / `saveAs`), così il punto di aggancio è ovvio.
- Verifica finale con `npm run lint`.
