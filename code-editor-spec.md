# Specifica: componente `codeEditor` (agnostico)

Versione rivista di `code editor prompt.txt`, dopo analisi del codice esistente.

**Stato: implementato.** `code-editor.js` esiste, è agganciato sia a `custom-effect-edit.js`
che a `custom-merge-edit.js`, ed è cresciuto oltre questo documento su alcuni punti (Try
transazionale con OK/Not OK, parametri p1..p8, provenienza libreria/utente) — vedi le
sezioni dedicate più sotto, aggiornate di conseguenza. In caso di dubbio il codice fa fede:
l'header di `code-editor.js` porta lo stesso esempio di iniezione, tenuto in sync a mano.

## Contesto

- `custom-merge-edit.js` e `custom-effect-edit.js` usano entrambi `codeEditor.open()` per
  la propria modale (rispettivamente "Custom combine" e "Custom audio effect"): stato
  iniziale, libreria dei preset e azioni dei pulsanti restano iniettati dal chiamante,
  `code-editor.js` non sa nulla di worker/worklet/vocoder.
- Monaco 0.29.1 arriva da cdnjs tramite loader AMD; il caricamento è reso idempotente e
  condiviso a livello di modulo (`monacoPromise`), con fallback su `<textarea>` se Monaco
  non è disponibile.

## Obiettivo

Un componente di code editing **riutilizzabile e agnostico**: azioni dei pulsanti, stato
iniziale e libreria dei preset sono **tutti iniettati** dal chiamante.

**File `code-editor.js`** (pattern IIFE come gli altri, tab, `log()` con tag proprio
`'code-edit'`), caricato da `index.html`.

## API

```js
codeEditor.open({
    title:        'Custom audio effect',   // intestazione modale - solo campo obbligatorio
    activeScript: 'process',               // pannello aperto all'avvio (default 'process')
    document:     {                        // stato iniziale (l'oggetto transazionale)
        name:        'my effect',
        description: '',                   // il "commento" del preset
        kind:        'user',               // 'user' (sovrascrivibile) | 'library' (solo Save as)
        scripts:     { init: '…', onChange: '…', process: '…' },
        params:      { p1: .5, … },        // opzionale, vedi sezione "Parametri" sotto
        paramNames:  { p1: 'rate', … }     // opzionale: etichette rinominate da init (vedi sotto)
    },
    params:      [ { name, label, min, max, step, default, ticks }, … ],  // opzionale
    presets:     { libraryUrl, library, user },   // vedi sezione "Preset" sotto
    help:        '<h2>…</h2><p>…</p>',    // html, oppure funzione (anche async) che lo ritorna
    labels:      { … },                   // opzionale: rimpiazza le etichette di default (EN)
    actions: {
        try:         async (doc) => { … },              // ritorna ok | errore (vedi sotto)
        commit:      async (doc) => { … },               // opzionale, vedi "Try transazionale"
        revert:      async () => { … },                  // opzionale, vedi "Try transazionale"
        paramChange: (doc) => { … },                     // opzionale, un cursore mosso dal vivo
        save:        async (doc) => { … },
        saveAs:      async (doc, newName) => { … },
        close:       async (doc, {dirty}) => { … }       // opzionale: veto sulla chiusura
    }
}) → Promise<doc | null>

codeEditor.isOpen()        // true se la modale è aperta
codeEditor.close()         // chiusura programmatica (stessa strada di Esc/Close)
codeEditor.getDocument()   // il documento corrente, o null se chiusa
codeEditor.showError(res, what)   // segnala un errore arrivato da fuori (guasto a runtime
                                   // dopo che il Try aveva già risposto ok); durante una
                                   // conferma Try in corso vale come Not OK
```

- **Solo `title` è obbligatorio.** Tutto il resto ha un default, e **ogni pulsante compare
  solo se il relativo handler è iniettato** — così lo stesso componente serve contesti
  diversi. `Close` c'è sempre.
- I tre scriptlet formano **un unico oggetto transazionale**: si aprono, provano, salvano e
  caricano sempre insieme. Gli handler ricevono sempre il documento completo, mai un
  singolo scriptlet.
- **Esito degli handler**, tollerante a più forme: `undefined` / `true` / `{ok:true}` =
  successo; `{ok:false, message, script?, line?, column?}`, una stringa, un `Error` o
  un'eccezione lanciata = errore. `message` può essere un testo strutturato su più righe.
  Se `script`/`line` sono noti - o deducibili dal testo - la riga viene marcata nello
  scriptlet giusto.
- Il risultato della promise di `open()` è il documento finale **se è stato salvato almeno
  una volta** durante la sessione di editing (Save o Save as andati a buon fine), altrimenti
  `null` alla chiusura.

## Try transazionale (OK / Not OK)

Se è iniettata anche l'azione `revert`, un Try riuscito **non è definitivo**: la barra
nasconde Save / Save as / Close e mostra `OK` / `Not OK`, il codice gira "in prova".

- **OK** conferma: chiama `commit` (se iniettata) e torna alla barra normale.
- **Not OK** - come pure un errore del Try o un guasto segnalato a runtime via
  `codeEditor.showError()` - chiama `revert`, che deve rimettere in onda il codice
  precedente (tipicamente rifacendo girare `init`/`onChange` sul codice di prima).
- Se il testo viene modificato mentre si aspetta OK/Not OK, il codice in prova non
  corrisponde più a quanto scritto: si esce dalla conferma e si torna alla barra normale,
  pronta per un nuovo Try.
- Il testo negli editor non viene mai toccato da OK/Not OK.
- **Senza azione `revert`** il Try resta immediato (nessuna conferma, comportamento
  precedente a questa sezione).

Sia `custom-merge-edit.js` che `custom-effect-edit.js` iniettano `revert` (tornano al
codice/parametri "in onda" precedenti) e `commit` (promuovono la prova a codice in onda,
lo ricordano come "ultimo script" per la sessione).

## Parametri (p1..p8)

Opzionale: due file di cursori sotto agli editor, per gli 8 parametri utente di
`custom-merge-edit.js`/`custom-effect-edit.js` (indipendenti dai controlli `[par]` del
pannello principale, vivono solo dentro la modale).

- `params` (opzione di `open()`): array di spec `{ name, label, min, max, step, default,
  ticks }` - `ticks` disegna dei segni di riferimento sul cursore. Tipicamente `PARAM_NAMES
  = ['p1', … , 'p8']` con `min:0, max:1, step:.01, default:.5`.
- `document.params` porta i valori correnti (`{ p1: .5, … }`); ogni preset può portare i
  suoi in `params`.
- `document.paramNames` porta le **etichette rinominate**: lo scriptlet `init` può
  assegnare `paramNames.p1 = 'rate'` eccetera (visto in `data/presets/effect-presets.yaml`,
  es. chorus/flanger/overdrive) - l'editor le usa al posto di `p1`/`p2`/… nell'interfaccia,
  e il risultato di `try`/`commit` può restituire `res.paramNames` per confermare/aggiornare
  la risoluzione fatta da `init`.
- L'azione `paramChange(doc)` scatta a ogni movimento di un cursore, **senza uscire dal Try
  in prova** (non passa per OK/Not OK) - serve per sentire l'effetto dal vivo mentre si
  regola un parametro.

## Preset e provenienza (`kind`)

`presets` accetta due forme:
- un array (o funzione/promise che lo produce): i singoli preset possono dichiarare `kind`,
  altrimenti valgono come `library`;
- `{ libraryUrl, library, user }`: `libraryUrl` è letto via `fetch` come JSON (sola
  lettura); `library`/`user` sono array, funzioni o promise. **Solo `user` è pensato per
  essere sovrascritto con Save.**

Preset di libreria e preset utente compaiono in **due gruppi distinti** nella `<select>`
(`<optgroup>`). Il documento porta con sé la provenienza in `kind`:
- `kind: 'library'` → **Save resta disabilitato** (il pulsante mostra perché al passaggio
  del mouse), resta solo **Save as**, che trasforma il documento in roba dell'utente
  (`kind` torna a `'user'`).
- `kind: 'user'` → Save disponibile normalmente.

Sia Save sia Save as aprono una barra inline per **rivedere/confermare il commento**
(`description`) prima di chiamare l'azione iniettata; Save as chiede anche il nome.
Selezionare un altro preset dalla `<select>` mentre ci sono modifiche non salvate chiede
conferma ("Discard unsaved changes and load "..."?") prima di sovrascriverle.

## UI

- Overlay modale scuro a schermo quasi pieno, non interagibile il resto dell'app. Header
  con titolo, campo nome (`input`, non solo testo), asterisco `*` per le modifiche non
  salvate, badge di provenienza (`kind`: library/user) e campo commento.
- **Tre editor Monaco a fisarmonica verticale** (`INIT`, `ON CHANGE`, `PROCESS`): quello
  attivo prende lo spazio, gli altri due si riducono a header + hint (`N lines`/`empty`);
  click sull'header o Tab per commutare. Gli header restano sempre visibili.
- Sotto i pannelli, se `params` è stato iniettato: i cursori p1..p8 con etichetta (o il
  nome risolto da `paramNames`), segni di riferimento (`ticks`) e valore corrente.
- Barra inferiore: a sinistra il **selettore preset** (nascosto se non ci sono preset), con
  nome e descrizione del preset selezionato visibili; a destra, in ordine di comparsa
  condizionale: stato (`busy`/messaggio transitorio), `Help` (solo se c'è testo), `Try`,
  poi **`OK`/`Not OK`** (solo con `revert` iniettata, sostituiscono Save/Save as/Close
  durante la conferma) oppure `Save` · `Save as…` · `Close`.
- **Pannello output** in fondo alla modale, per evitare modale-su-modale: scorrevole,
  monospace, si apre in caso di errore mostrando il testo strutturato integrale (con
  script/riga se noti), richiudibile col proprio pulsante. L'esito positivo è un feedback
  transitorio e discreto nello stato a destra.
- **Prompt inline** (barra dentro la stessa modale, mai finestre annidate) per: nome +
  commento di "Save as", commento di "Save", conferma di chiusura con modifiche non
  salvate (se non è iniettata l'azione `close`), conferma di overwrite alla selezione di
  un altro preset.
- **Help on line**: testo html iniettato (anche come funzione/promise); il pulsante
  compare solo se il testo c'è davvero. Il pannello copre tutta la modale, scorre, e si
  chiude col proprio pulsante o con `Esc`. Stile `.paper` (`data/help/help.css`): se
  l'html iniettato non lo porta già, il componente lo incapsula.
- Scorciatoie: `Esc` = Close (o chiude l'help/annulla la conferma Try, se aperti),
  `F1` = Help, `Ctrl+Enter` = Try, `Ctrl+S` = Save.
- Etichette UI in inglese di default, personalizzabili via `labels`.

## Note tecniche

- Monaco è caricato via loader AMD; il caricamento è idempotente e condiviso
  (`monacoPromise` a livello di modulo, non per-istanza), con fallback su `<textarea>` se
  il CDN non risponde.
- Stili in `style.less` con `style.css` tenuto in sync; indentazione a tab, line ending LF.
- Il file porta in testa un commento con un esempio completo di iniezione (preset,
  parametri, `try`/`commit`/`revert`/`paramChange`/`save`/`saveAs`/`close`) - va tenuto
  aggiornato a mano insieme a questo documento quando cambia l'API.
- Verifica con `npm run lint`.
