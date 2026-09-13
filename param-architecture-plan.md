# Verso un parameter store: MIDI e controllo cross-app

Nota per sessioni future: descrive lo stato raggiunto dal riordino UI (shell,
situazioni, split model/view) e una direzione concreta per disaccoppiare i
parametri dal DOM, in modo che aggiungere controllo MIDI o interazione con
altre app nello stesso browser diventi un'aggiunta, non una riscrittura.
**Non è stato implementato nulla di questo piano** — è solo la mappa per
partire quando si deciderà di farlo.

## Contesto: cosa esiste oggi

Riordino fatto in sessioni precedenti (vedi `CLAUDE.md`, sezione "UI shell
and situations", per i dettagli):

- `index.html` è una shell vuota; `app-shell.js` sceglie la "situazione"
  (`desktop` / `mobile`) e carica contenuti/stile/script di conseguenza.
- `main.js` è stato separato in `model.js` (motore audio, stato, preset) e
  `view.js` (DOM, modali, tastiera, meter).
- `mousepad.js` è stato separato allo stesso modo in `pad-model.js`
  (interazione/drag/target, fan-out motion/effects) e `pad-view.js` (canvas,
  disegno, wiring), esposto ancora come `mousepad` per compatibilità.
- `situations/mobile/` ha un vero layout (header + pad quadrato).

In tutti e tre gli split è stato **deliberatamente lasciato invariato** un
vincolo: i parametri vivono nei controlli DOM `[par="nome"]`, letti/scritti
con `$par`/`$parval` (`view.js:11`/`view.js:16`). Ogni volta che uno "split
model/view" ha toccato codice che tocca i parametri, ha continuato a farlo
via query jQuery sul DOM — è la ragione per cui quello fatto finora è
un MVC parziale, non un vero model indipendente dalla vista (vedi anche la
discussione nella conversazione che ha prodotto questo file).

## Perché oggi è difficile aggiungere MIDI o controllo cross-app

Non esiste un solo punto in cui "il valore attuale dei parametri" vive e può
essere letto/scritto in modo uniforme. Esistono invece **tre meccanismi
paralleli**:

1. **I controlli `[par]`** (la maggioranza dei parametri: ampiezza, target
   XY, motion, effects, delay, reverb, transpose...). Il valore vive
   nell'elemento DOM stesso. Non c'è un evento generico "il parametro X è
   cambiato" — ogni consumatore fa il proprio fan-out ad-hoc:
   - `pad-model.js:76` `updateMotionParams()` — legge tutti i `.motion-controls [par]` e li posta al worker in blocco.
   - `pad-model.js:164` `updateEffectsParams()` — legge singolarmente `$parval(...)`, applica a reverb/delay via nodi audio, posta al worklet/worker, e scrive qualche etichetta di testo.
   - `model.js` `onMergeMixChange()` — un parametro alla volta.
   - `pad-model.js:95` `update()` / `pad-model.js:156` `forcePosition()` — `targetx`/`targety` letti/scritti come controlli `[par]` nascosti.
   - Il preset (`model.js:351` `restoreBytes` → `model.js:392` `restoreDataV2`, e `model.js:459` `saveBytes`) itera genericamente **tutti** i `[par]`, quindi funziona per qualunque parametro nuovo — ma sempre leggendo/scrivendo il DOM.
2. **`custom-merge-edit.js`/`custom-effect-edit.js`**: ciascuno ha il proprio
   spazio di 8 parametri (`p1..p8`, `PARAM_NAMES`/`PARAM_SPEC`), un proprio
   `runningParams`, un proprio canale di messaggi verso worker/worklet
   (`onWorkletMessage`, `sendMotion`). Non passano per `[par]`/`$parval` e
   non sono coperti dal giro generico di `restoreDataV2`/`saveBytes`.
3. **Il worker** (`vocoder.js:32` `inparams`) ha già, di fatto, uno **schema
   tipato** dei parametri lato worker: un default per nome con un tipo
   implicito, usato da `set-status` per coercire ogni valore in arrivo
   (vedi `/add-param` skill). È l'unico posto oggi che assomiglia a un vero
   "modello" dei parametri — ma vive nel worker, non è raggiungibile dal
   thread principale, e copre solo i parametri che arrivano a `vocoder.js`
   (non quelli diretti al worklet, es. delay/pan/transpose via
   `vocoderOscillatorNode.port.postMessage`).

MIDI e controllo cross-app hanno lo stesso bisogno di fondo: un modo per
**scrivere** un parametro da fuori (senza sapere se dietro c'è un
`<input par="...">`, un cursore p1..p8, o altro) e per **osservarne** i
cambi (per riflettere lo stato su un controller MIDI motorizzato, o su
un'altra app che mostra gli stessi parametri). Oggi questo richiederebbe
sapere per ciascun parametro quale dei tre meccanismi usare — fragile e da
riscrivere ad ogni nuovo parametro.

## Obiettivo

Un **parameter store** unico, indipendente dal DOM, con un'API minima:

```js
paramStore.get(name)
paramStore.set(name, value, meta)   // meta.source: 'ui' | 'preset' | 'midi' | 'remote' | ...
paramStore.subscribe(fn)            // fn(name, value, meta) ad ogni set
paramStore.getAll()
```

I controlli `[par]` diventano **view** che pubblicano su `paramStore` al
proprio `input`/`change` e si aggiornano quando `paramStore` cambia per un
motivo diverso da `'ui'` (per non entrare in loop). MIDI e cross-app
diventano due sorgenti/consumatori in più dello stesso bus, non due
integrazioni speciali.

## Piano incrementale proposto

**Fase 1 — specchio, additivo, a rischio quasi nullo.**
Nuovo file (es. `param-store.js`, caricato dopo `view.js`): mantiene una
mappa `name → value` popolata leggendo tutti i `[par]` esistenti all'avvio.
Wiring bidirezionale:
- `[par]` → store: un handler `input`/`change` delegato (`$(document).on('input change', '[par]', ...)`) chiama `paramStore.set(name, $parval(name), {source:'ui'})`.
- store → `[par]`: `paramStore.subscribe((name, value, meta) => { if (meta.source !== 'ui') $par(name).val(value).trigger('input').trigger('change'); })`.

In questa fase **nessun codice esistente cambia**: `$par`/`$parval`,
`updateMotionParams`, `updateEffectsParams`, `restoreDataV2`/`saveBytes`
restano tali e quali. Il guadagno è che da subito qualcosa di esterno
(MIDI, un'altra app) può chiamare `paramStore.set(...)` e vedere l'effetto
reale (il controllo si muove, il worker riceve il valore) senza dover
toccare il resto del codice. Questo è probabilmente il punto in cui
conviene fermarsi per una prima versione utile.

**Fase 2 — capovolgere la fonte di verità (più grossa, da fare solo se
serve davvero).** Migrare i punti di lettura/scrittura elencati sopra da
`$parval`/`.val()` a `paramStore.get`/`.set`, uno alla volta:
- `restoreDataV2`/`saveBytes` diventano più semplici (iterano
  `paramStore.getAll()` invece di interrogare il DOM).
- `updateMotionParams`/`updateEffectsParams`/`onMergeMixChange` leggono da
  `paramStore` invece che da `$parval`.
- Uno **schema esplicito** (nome → tipo/default) sostituisce l'inferenza
  da attributo `isString`/`isBoolean` sul controllo: probabilmente il posto
  più naturale è generarlo *dall'* `inparams` di `vocoder.js:32`, che è già
  lo schema tipato lato worker — evita di mantenerne due copie.

**Fase 3 — integrazioni, additive una volta fatta la Fase 1.**
- **MIDI**: nuovo modulo (`midi-map.js`), `navigator.requestMIDIAccess()`,
  una tabella di mapping `"cc:<canale>:<numero>" → nome parametro` (con
  eventuale rescale del range 0-127), ad ogni messaggio
  `paramStore.set(nome, valore, {source:'midi'})`. Richiede **secure
  context** come `AudioWorklet` (vedi `CLAUDE.md`, "Testing on a phone") —
  stesso vincolo, stessa soluzione (HTTPS/localhost).
  Un "MIDI learn" (seleziona un parametro, muovi un controllo fisico, la
  mappatura si registra da sola) è comodo ma non necessario per una prima
  versione: si può partire da una tabella scritta a mano.
- **Cross-app nello stesso browser**: dipende da cosa si intende per
  "stesso browser":
  - se le app sono sullo **stesso origin** (altre pagine di Summer25, o
    comunque servite dallo stesso host/porta), `BroadcastChannel` basta:
    ogni tab può fare `new BroadcastChannel('summer25-params').postMessage({name, value})`
    e ricevere gli altrui cambi allo stesso modo — pochissimo codice.
  - se sono **origin diversi** (un'altra app vera e propria, non solo
    un'altra scheda di questo stesso sito), serve un canale esplicito:
    `window.postMessage` con una lista di origin consentiti e un handshake
    (tipicamente l'altra app apre Summer25 in un iframe/popup e si scambiano
    un riferimento a `window`), oppure un relay (WebSocket/server) se non
    c'è nemmeno un riferimento diretto alla finestra. Questa distinzione
    **va decisa** quando si arriva a questo punto, cambia parecchio il
    disegno.

## Cosa NON è coperto da questo piano

- `custom-merge-edit.js`/`custom-effect-edit.js` (p1..p8) restano fuori dal
  giro principale: la strada più semplice è trattarli come una seconda
  "sorgente" che il `paramStore` può proxare (es. `paramStore.set('merge.p3', v)`
  chiama internamente l'API già esistente di `customEdit`), senza unificarne
  lo storage — toccare quei due moduli è un lavoro a sé (vedi la nota su
  "altri moduli non separati" in `CLAUDE.md`).
- Il vero split model/view di `mousepad.js`/`main.js` tratta già i
  parametri come "DOM" per costruzione (vedi sopra); questo piano non
  richiede di rifare quello split, solo di costruire il `paramStore` sopra
  a quanto già esiste.
- Nessuna decisione qui su UI di mapping MIDI, persistenza dei mapping,
  o autenticazione/sicurezza per il canale cross-app — da affrontare
  quando si sceglie di procedere.
