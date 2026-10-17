# Controllo MIDI — specifica

Stato: **prima versione implementata** (`midi-model.js`, `midi-view.js`, v.
sez. 9). I punti che erano **[DA DECIDERE]** sono decisi e segnati
**Deciso**; il riepilogo e cio' che resta fuori sono in sez. 10.

Base già esistente su cui appoggiarsi: `param-store.js` (Fase 1+2 di
`param-architecture-plan.md`). `paramStore.set(nome, valore, {source})`
muove già il controllo `[par]`, fa partire il fan-out verso worker/worklet e
finisce nel preset; `effect.p1..p8` e `merge.p1..p8` sono già proxati da
`custom-effect-edit.js` / `custom-merge-edit.js`. Il MIDI è quindi
"solo" una nuova sorgente `source: 'midi'` più uno stato per gli script.

---

## 1. Ambito

- **Solo MIDI in.** Niente MIDI out (quindi niente feedback a controller
  motorizzati/LED, niente clock in uscita).
- **Spento di default.** `navigator.requestMIDIAccess()` si chiama **solo**
  quando il MIDI serve davvero (§7): così all'avvio non compare nessun prompt
  di permesso del browser.
- **Linea guida: non occupare la porta MIDI se non la stiamo usando.** Su
  Windows una porta aperta da Summer25 è tolta a Reaper o a qualunque altro
  programma (§2.3). La porta si apre quando qualcosa la usa e si rilascia
  appena nessuno la usa più (§7.2).
- **La mappatura non sta nei preset.** Il preset dice solo *se* usa il MIDI
  (`useMidi`); gli abbinamenti controllo → parametro sono della macchina, non
  del suono (§5.6).
- Due casi d'uso da supportare entrambi:
  - hardware: **Akai MPK mini mk3** collegato via USB;
  - DAW: **Reaper** che manda CC/note/automazione al browser.
- Solo messaggi a 7 bit standard nella prima versione, ma il formato dei dati
  (mapping, stato) va pensato già per 14 bit e encoder relativi (§8).

## 2. Vincoli di piattaforma (da leggere prima di tutto)

Sono i punti che più facilmente fanno sembrare "rotta" l'implementazione.

1. **Secure context.** Web MIDI, come `AudioWorklet`, esiste solo su
   `https://` o `localhost` (v. `CLAUDE.md`, "Testing on a phone"). Stesse
   soluzioni.
2. **Browser.** Chrome/Edge: sì, con prompt di permesso. Firefox: sì, ma il
   permesso passa da un "site permission add-on" che Firefox fa installare
   al primo uso — da provare. Safari (anche iOS): **no**. Android Chrome: sì,
   via USB OTG.
3. **Windows e porte condivise.** Con i driver MIDI classici di Windows
   (WinMM) una porta d'ingresso può essere aperta da un solo programma alla
   volta.

   **Verificato con `midi-test.html`** (Windows 11 Pro, Chrome, Akai MPK
   mini): la porta dell'MPK si apre **insieme** in Summer25 e in Reaper, i
   messaggi arrivano a entrambi, e aprendo/chiudendo l'una o l'altra in
   qualunque ordine nessuna disturba l'altra: arrivano dove la porta è
   aperta e non dove è chiusa. Su questa macchina l'esclusività non c'è
   (probabilmente per Windows MIDI Services, lo stack multi-client). Resta
   possibile su macchine o driver più vecchi: la modale deve comunque dirlo
   quando la porta risulta `state: 'connected'` ma `open()` fallisce o
   `connection` non passa a `'open'`.

   Per **guidare Summer25 da Reaper** (automazione, clip MIDI) serve
   comunque una porta virtuale (es. loopMIDI): Reaper la usa come MIDI
   output, Summer25 come input. Questo non dipende dall'esclusività: Reaper
   non espone da solo porte leggibili da altri programmi.

   Nessun rischio di loop MIDI: Summer25 non manda MIDI out. L'unico
   doppione possibile è ricevere lo stesso evento due volte se si
   ascoltassero insieme l'MPK e una porta virtuale su cui Reaper lo ripete;
   il modulo apre una sola porta alla volta, quindi non succede.
4. **Il MIDI arriva solo sul main thread.** Web MIDI non esiste né nei
   worker né nei worklet: ogni messaggio passa da main thread → `postMessage`
   → worker/worklet. Il jitter del main thread (disegno dei canvas, GC) si
   somma alla latenza. Per i parametri è irrilevante; per gli script che
   reagiscono alle note conta (v. §6.4).
5. **Tab in background.** Guidando Summer25 da Reaper il tab del browser sarà
   spesso non in primo piano. `requestAnimationFrame` lì si ferma: **non**
   usarlo per il coalescing dei messaggi MIDI. I timer vanno bene finché il
   tab produce audio (Chrome esenta dal throttling i tab udibili); col
   motore in pausa verrebbero rallentati a ~1/s, ma in pausa non serve.

## 3. Interfaccia

### 3.1 Pannello nella videata principale

Un piccolo pannello/bottone "MIDI" nella UI desktop con:

- stato: `off` / `auto` in attesa (porta chiusa) / porta aperta / porta
  assente o occupata (colore o icona), v. §7.2;
- un **LED di attività** che lampeggia a ogni messaggio ricevuto (utilissimo
  per capire subito se il problema è "non arriva niente" o "arriva ma non è
  mappato");
- click → apre la modale.

Con `?nomidi`, e sempre nella situazione `mobile`, il pannello non c'è
(v. §7.4).

### 3.2 Modale

Costruita con `view.openModal()` come le altre. Contenuto:

| Campo | Note |
|---|---|
| Modo | `off` / `auto` / `on` (v. §7.2) |
| Porta di ingresso | `<select>` con gli `input` di `MIDIAccess`, aggiornata sull'evento `statechange` (hot-plug). Una porta salvata ma assente resta in lista come "(non collegata)" |
| Canale | `Omni` oppure 1..16 (v. §4.2) |
| Monitor | ultime ~10 righe ricevute (`CC 74 ch1 = 63`, `NoteOn 60 v100`…): serve sia per il debug sia per scoprire cosa manda un controller |
| Mappatura | tabella, una riga per abbinamento (v. §5); indicazione "standard" / "modificata" |
| Bottoni | Aggiungi, Learn, Ripristina standard; (fase 2) Esporta / Importa mappatura su file |

## 4. Ricezione

### 4.1 Messaggi gestiti

| Messaggio | Effetto |
|---|---|
| Control Change (0xB0) | stato `cc[n]`; se mappato → parametro |
| Note On (0x90) / Note Off (0x80) | stato `notes[n]`. **Note On con velocity 0 = Note Off** (molti controller e DAW lo usano) |
| Program Change (0xC0) | stato `program` |
| Pitch Bend (0xE0) | stato `pitchBend` (è già a 14 bit); mappabile come sorgente (v. §5) |
| Channel Pressure (0xD0) | stato `pressure` (l'MPK non lo manda, ma è gratis) |
| CC 120 All Sound Off, 123 All Notes Off (e 124..127) | azzerano `notes[]`. Reaper li manda allo stop del trasporto: senza questa gestione restano note "appese" nello stato degli script |
| CC 121 Reset All Controllers | azzera pitchBend/pressure; `cc[]` torna ai default di spec |
| Clock, Active Sensing, Start/Stop, SysEx | **ignorati**. Il clock di Reaper arriva a 24 ppqn: non deve né riempire il monitor né far partire `onChange` |

Il running status lo risolve già il browser: ogni `MIDIMessageEvent.data` è un
messaggio completo.

### 4.2 Canale

**Deciso** (come da proposta):

- un filtro **globale** `Omni | 1..16`, default Omni;
- ogni riga di mappatura ha anche un campo canale opzionale (vuoto = segue il
  filtro globale), già nel formato dati anche se la prima UI non lo mostra.

Motivo: sull'MPK mini, tastiera e pad possono uscire su canali diversi (i pad
di default escono spesso sul 10: verificare col proprio program) e con un
solo canale fisso si perde una delle due metà. Con Omni lo stato `notes[]`
fonde tutti i canali — per la prima versione accettabile.

## 5. Mappatura dei controlli continui

### 5.1 Formato di una riga

```js
{
	source: { type: 'cc', number: 74, channel: null, mode: 'abs7' },
	// type:  'cc' | 'pitchbend' | (futuro) 'nrpn'
	// mode:  'abs7' | (futuro) 'abs14' | 'rel-2c' | 'rel-bin' | 'rel-sign'
	target: 'merge-mix',       // nome nel paramStore
	min: 0, max: 1,            // sottointervallo del range del controllo (default: tutto)
	invert: false,
	pickup: false              // v. §5.4
}
```

La chiave di ricerca è `(type, channel, number)`; **una sorgente può pilotare
più parametri** (un knob che apre il filtro e alza il riverbero), un
parametro può avere più sorgenti (ultima vince).

Conversione: `v = min + (value/127) * (max - min)` con `min`/`max` di default
presi dagli attributi `min`/`max` del controllo `[par]`, e arrotondamento allo
`step`. Per `amp` il range è in dB (-36..36): va bene così, è già la scala
percettiva giusta.

### 5.2 Parametri controllabili

Dalla `view.html` attuale:

- **Pad**: `targetx`, `targety`. Attenzione: sono `input hidden` e il
  preset li applica passando da `mousepad.setTarget()` (`model.js`,
  `restoreDataV2`), non solo dal paramStore. Il MIDI deve fare lo stesso,
  altrimenti il valore cambia ma il pad non si muove. **Deciso**: il MIDI
  muove il **target** (come il mouse), poi traction e motion agiscono
  normalmente; non la posizione diretta (`pad-model.js` `midiTarget`). Come
  col mouse tenuto premuto, nel worker `dragging` resta acceso finche'
  arrivano messaggi e si spegne 2 s dopo l'ultimo, cosi' il motion lineare
  riprende.
- **Slider** (`type=range`): `amp`, `merge-mix`, `traction`, `speedx`,
  `speedy`, `lfofreq`, `lfoxamp`, `lfoyamp`, `lfodeltaph`, `lfostepglide`,
  `transposeX/Y/M`, `pan`, `ldelay`, `rdelay`, `feedback`, `pingpong`,
  `lopass`, `delmix`, `revsend`.
- **Custom**: `effect.p1..p8`, `merge.p1..p8`. In tabella mostrare il nome
  risolto (`init` può rinominarli con `cfg.paramNames`) accanto a `pN`.

Fuori dalla prima versione (proposta): i `select` (`merge-mode`, `lfowave`,
`steps`, `speedmult*`, `revtype`, `effect-preset`) e i booleani `enable-*`.
Si possono aggiungere dopo con un `mode: 'switch'` (CC ≥ 64 = on) o una
quantizzazione del range sulle opzioni; cambiare `merge-mode`/`effect-preset`
da un knob ricompilerebbe gli script a ogni scatto, va pensato a parte.

La lista va **generata** (tutti gli `input[type=range][par]` + i p1..p8), non
scritta a mano, così un nuovo slider è mappabile senza toccare il modulo MIDI.

### 5.3 Mappatura standard

Visto che la mappatura non viaggia coi preset (§5.6), quella standard è
quella che si userà quasi sempre: va scelta con cura. Proposta, mescolando convenzioni GM (utili col DAW) e l'MPK mini mk3
(numeri **da verificare** col monitor sul proprio dispositivo, dipendono dal
program caricato con l'editor Akai):

| Sorgente | Parametro | Perché |
|---|---|---|
| CC 7 (Volume) | `amp` | GM |
| CC 10 (Pan) | `pan` | GM |
| CC 91 (Reverb send) | `revsend` | GM |
| CC 1 (Mod wheel / joystick Y) | `targety` | sull'MPK il joystick è la cosa più simile al pad |
| Pitch Bend (joystick X) | `targetx` | idem; ritorna al centro quando lo si lascia (effetto voluto o no: provare) |
| knob K1..K8 dell'MPK (CC 70..77) | CC 70..73 → `merge.p1..p4`, CC 74..77 → `effect.p1..p4` | **Deciso**: il significato lo decide lo script del preset (v. nota sotto) |

Nota sui p1..p8: con una mappatura globale sono il posto naturale in cui un
preset "personalizza" il controller senza salvare mappature. Il knob manda
sempre `merge.p3`, ma è l'effetto/merge del preset a decidere cosa `p3`
significa (e `init` può rinominarlo). Per questo conviene che la mappatura
standard dedichi i knob ai p1..p8 più che a parametri fissi.

### 5.4 Salti di valore (pickup)

Quando si carica un preset, o si muove uno slider col mouse, il knob fisico
resta dov'era: al primo tocco il parametro **salta**. Due strategie, per riga:

- `pickup: false` (default): salto immediato;
- `pickup: true` ("soft takeover"): il MIDI viene ignorato finché il knob non
  "raggiunge" il valore corrente del parametro, poi lo aggancia.

Con Reaper (automazione che manda valori assoluti) il salto è quello che si
vuole; con l'hardware il pickup è più musicale. Senza MIDI out non si può
riallineare il controller, quindi è l'unico rimedio.

### 5.5 Learn

Flusso proposto:

1. nella riga (o su un bottone "Learn" accanto a un parametro) l'utente
   preme Learn → la riga lampeggia con un conto alla rovescia (~5 s);
2. il **primo CC o pitch bend** ricevuto nel frattempo diventa la sorgente;
   note, clock, program change vengono ignorati (le note non sono controlli
   continui, il clock arriverebbe sempre per primo);
3. Esc o scadenza = annulla.

Rischio: controller "rumorosi" (un knob che trema) o un DAW che manda
automazione di continuo vincono il learn. Mitigazione: richiedere almeno 2–3
messaggi dallo stesso CC in pochi ms, oppure un delta minimo di valore.

**Alternativa migliore per l'uso reale** (stile Ableton/Bitwig): un "learn
mode" globale in cui si clicca **direttamente uno slider della UI
principale** e poi si muove il knob — niente scorrimento di una lista di 40
nomi. Più lavoro (overlay sui controlli `[par]`), ma è ciò che si usa davvero
dal vivo. Proposta: prima versione con learn dalla modale, learn mode dalla UI
come seconda fase.

### 5.6 Dove vive la mappatura

La mappatura **non** si salva nei preset.

- **Standard**: scritta nel codice (§5.3), sempre disponibile, "Ripristina
  standard" ci torna.
- **Corrente**: quella in uso, standard o modificata con learn o a mano.
  **Deciso**: la si tiene nel `localStorage` (chiave `summer25-midi`, insieme
  a modo, porta e canale; la standard si salva come `null`, cosi' un suo
  ritocco nel codice arriva a chi non l'ha modificata), così una
  modifica sopravvive al ricaricamento della pagina senza passare da un file.
  Il `localStorage` è per browser e per origin: Live Server su `:5501`, la
  versione HTTPS e il sito su S3 hanno ciascuno la propria. Per questo serve
  anche il punto successivo.
- **File di mappatura** (fase 2, uso raro): Esporta / Importa in un JSON
  (es. `mpk-mini.s25midi`) con le righe di §5.1 e un campo `version`. Serve
  per avere mappature diverse per l'MPK e per Reaper, o per spostarle fra
  macchine/origin.

Negli stessi dati locali (non nei preset) vanno anche le impostazioni di
dispositivo: modo (§7.2), nome della porta, canale.

## 6. Stato MIDI per gli script custom

### 6.1 Oggetto di stato

Mantenuto sul main thread dal modulo MIDI, aggiornato da **ogni** messaggio
che passa il filtro di canale (anche i CC non mappati):

```js
midi = {
	enabled: true,
	notes: Uint8Array(128),     // velocity della nota attiva, 0 = spenta
	cc: Uint8Array(128),        // ultimo valore di ogni CC
	program: 0,                 // ultimo program change (0..127)
	pitchBend: 0,               // -1..1 (dai 14 bit)
	pressure: 0,                // 0..1
	activeCount: 3,             // note attive (comodo, evita un ciclo)
	lastNote: 60,               // ultima nota premuta, -1 all'inizio
	events: [ ... ]             // v. §6.3
}
```

Scelte: array tipati (si clonano bene con `postMessage` e costano poco);
velocity e CC restano **grezzi 0..127** (lo script può fare `/127`);
`pitchBend` e `pressure` normalizzati perché grezzi sarebbero scomodi.

Negli script è una nuova variabile `midi`, accanto a `p1..p8`, `mix`, `ux`…
In `custom-effect.js` e `custom-merge.js` basta aggiungere `midi` a `cfg`
(gli script destrutturano le chiavi di `cfg` come variabili locali).
Documentarla negli help `data/help/custom-*-help.html`. È una copia: se lo
script la modifica non succede niente fuori.

Utile da subito: `keyToHz(midi.lastNote)` esiste già negli script, quindi
"il merge segue la nota suonata" si scrive in una riga.

### 6.2 Quando parte onChange

Requisito: ogni variazione MIDI richiama gli `onChange` (di effect **e** di
merge). Tre problemi concreti:

1. **Costo.** In `custom-effect.js` ogni `onChange` riesegue anche la factory
   di `process`; un knob girato velocemente manda 50–100 CC/s, uno sweep di
   automazione da Reaper anche di più. Proposta: coalescing sul main thread —
   i messaggi si accumulano e si spedisce **uno** stato aggiornato al worker e
   al worklet al più ogni ~5–10 ms (timer, non rAF: v. §2.5).
2. **Doppio onChange.** Un CC mappato su `effect.p3` fa partire `onChange`
   una volta per il parametro e una per lo stato MIDI. Proposta: stesso
   messaggio verso il worklet con parametri + stato MIDI, un solo `onChange`.
3. **Cosa è cambiato?** Con un solo `onChange` per più messaggi, lo script non
   sa cosa è successo. Da qui `events` (§6.3).

**Deciso**: `midi` in scope + `onChange`, come da requisito. Lo stato va
solo agli script con `useMidi` (sez. 7.1): uno script che non lo dichiara
non paga un `onChange` per ogni CC, e vede lo stato vuoto.

Alternativa scartata per ora: un quarto scriptlet `onMidi` separato
da `onChange`, chiamato con l'elenco degli eventi, lasciando `onChange` ai
parametri. Separa il "parametro cambiato" dal "è arrivata una nota" e non
costringe chi scrive un effetto senza MIDI a pensare al MIDI. Costa un tab in
più negli editor. Proposta: partire con `midi` in scope + `onChange` come da
requisito; aggiungere `onMidi` se gli script cominciano a riempirsi di
`if (midi.events.length)`.

### 6.3 Eventi, non solo stato

Con il solo stato si **perdono** le note brevi: un colpo di pad (on + off
in 20 ms) che cade fra due spedizioni coalescate non si vede mai in
`notes[]`. Per questo lo stato spedito porta anche

```js
events: [ { type: 'noteon', number: 36, value: 110, channel: 10 }, ... ]
```

cioè i messaggi arrivati **dopo l'ultimo onChange**, svuotato a ogni
spedizione (con un tetto, es. 64, per non esplodere durante un flood).

Implementato cosi': `events` vale **solo dentro onChange**. Subito dopo ogni
`onChange` (anche quelli per un cursore o per il mix) viene svuotato, cosi'
l'`onChange` successivo non rivede gli stessi eventi e `process` non li
ripete a ogni campione / frame.

### 6.4 Latenza: effect vs merge

- **effect** (worklet, per campione): lo stato arriva al prossimo render
  quantum dopo il `postMessage`, quindi pochi ms + jitter del main thread.
  Adatto a cose ritmiche (gate, envelope sulle note).
- **merge** (worker, per frame): `process` vede lo stato nuovo, ma il suo
  risultato si sente solo quando quel frame esce dalla coda dei frame
  (v. `AUDIO.md`): la latenza è quella della coda, decine o centinaia di ms.
  Adatto a cose timbriche lente, non a trigger ritmici. Va scritto nell'help.

## 7. Preset e uso della porta

### 7.1 Cosa si salva: solo `useMidi`

Nessuna mappatura, nessun nome di porta, nessun canale nei preset: sono dati
della macchina (§5.6). Si salva solo **se il MIDI serve**, in tre punti:

```yaml
# preset .s25 (YAML), accanto a par/effect/merge
useMidi: true
effect:
  name: note-gate
  description: ...
  useMidi: true         # questo effetto legge `midi` nei suoi script
  scripts: { ... }
merge:
  name: follow-key
  useMidi: false
  scripts: { ... }
```

- `useMidi` **del preset**: il suono è pensato per essere suonato col
  controller anche senza script MIDI (es. X/Y dal joystick, volume dal
  knob), cioè gli servono solo i parametri mappati.
- `useMidi` **dell'effetto / del merge**: i suoi script leggono `midi`.
  Viaggia col documento dello script, quindi anche nei preset di libreria
  (`effect-presets.json`, preset utente degli editor) e nei `.s25` che
  incorporano il codice (`effect`/`merge`, v. `saveBytes`). Nell'editor è
  una checkbox accanto alla descrizione.
- Assente = `false`: tutti i preset e gli script esistenti non usano il MIDI,
  senza bisogno di migrazione. `version` resta 3.

Il bisogno effettivo di MIDI è

```
serveMidi = preset.useMidi || effect.useMidi || merge.useMidi
```

ricalcolato a ogni caricamento di preset **e** a ogni cambio di effetto o
merge dagli editor (scegliere "note-gate" nel select basta a far servire il
MIDI).

Aiuto contro le dimenticanze: se lo script contiene l'identificatore `midi`
(regex `midi`) e la checkbox è spenta, l'editor lo segnala al commit.
**Deciso**: checkbox esplicita, la regex serve solo per l'avviso (non si è
scelto di ricavare `useMidi` dal testo: un commento che nomina "midi"
aprirebbe la porta).

### 7.2 Modo MIDI: off / auto / on

Per rispettare "non occupare la porta se non la usiamo" senza chiedere
conferme di continuo, al posto di un on/off secco propongo un **modo**
globale (nei dati locali, §5.6):

| Modo | Porta aperta quando | Uso tipico |
|---|---|---|
| `off` | mai | nessun controller, o porta lasciata a Reaper |
| `auto` | solo mentre `serveMidi` è vero | uso normale: i preset "MIDI" lo attivano da soli, gli altri lasciano la porta libera |
| `on` | sempre | suonare col controller *qualsiasi* preset (volume, pad, p1..p8 dalla mappatura standard) |

**Default: `auto`** (deciso). Rispetta comunque "di default non usa il
MIDI": finché non si carica un preset, un effetto o un merge con `useMidi`
non apre niente e non fa comparire il prompt di permesso del browser.

Aprire e rilasciare:

- apertura: `requestMIDIAccess()` (solo la prima volta), poi `open()` della
  porta scelta per nome e `onmidimessage`;
- rilascio: `onmidimessage = null` + `input.close()`, e azzeramento dello
  stato di §6.1 (le note tenute non esistono più per gli script);
- **verificato**: `close()` rilascia la porta e la si può riaprire, in
  qualunque ordine rispetto a Reaper (§2.3). Sulla macchina di prova la
  porta è comunque condivisa, quindi la linea guida non serve a lasciarla
  libera per Reaper. Si tiene lo stesso, perché costa poco e vale su
  macchine senza stack multi-client, e perché `auto` evita il prompt di
  permesso finché il MIDI non serve;
- piccolo ritardo (qualche secondo) prima di rilasciare, così passare da un
  preset MIDI a un altro non chiude e riapre la porta in mezzo.

### 7.3 Caricamento di un preset

Con `useMidi` e il modo, il prompt richiesto in origine si riduce a un caso
solo:

| Modo | `serveMidi` | Cosa succede |
|---|---|---|
| `auto` | vero | apre la porta, nessuna domanda (la prima volta: prompt di permesso del browser) |
| `auto` | falso | rilascia la porta |
| `on` | qualsiasi | resta aperta |
| `off` | falso | niente |
| `off` | vero | **avviso non bloccante** nel pannello: "questo preset usa il MIDI — attiva", con un click si passa ad `auto` |

Niente modale bloccante: il suono parte subito e l'utente decide se e quando.
Il caso della porta diversa sparisce, perché la porta non è più nel preset.

Porta scelta **non presente** (controller staccato): il pannello lo
mostra, e quando il controller si ricollega (`statechange`) la porta si
apre da sola se serve.

Con `?nomidi` (e quindi su `mobile`) `useMidi` si ignora del tutto (§7.4).

### 7.4 Parametro URL `?nomidi`

Esclude il MIDI per quella sessione, sullo stesso modello di `?norecord`:

- letto in `app-shell.js` (`boot`) in `window.APP_NO_MIDI`;
- **implicito nella situazione `mobile`**, come `norecord`:
  `window.APP_NO_MIDI = params.has('nomidi') || name == 'mobile'`;
- effetto: modo forzato a `off` senza toccare il modo salvato nei dati
  locali (togliere `?nomidi` riporta al modo di prima); `requestMIDIAccess()`
  non viene mai chiamata, quindi nessun prompt di permesso e nessuna porta
  occupata; pannello e modale nascosti (classe `no-midi` sul `body`, come
  `no-record`); `useMidi` di preset/effetti/merge ignorato senza avviso;
- gli script che leggono `midi` continuano a funzionare: vedono lo stato
  vuoto (`enabled: false`, nessuna nota, CC a zero). `useMidi` resta com'è
  nei preset: risalvarli da una sessione `?nomidi` non lo perde;
- quando lo si implementa, aggiungerlo alla tabella "Parametri URL" di
  `AUDIO.md`.

Oltre al mobile serve per: provare un preset MIDI senza controller,
lasciare la porta a Reaper senza cambiare il modo salvato, isolare il MIDI
quando si cerca un problema di prestazioni (come `?noeffect`/`?nomerge`).

## 8. Futuro: 14 bit, NRPN, encoder relativi

Non nella prima versione, ma il formato di §5.1 ha già il campo `mode`:

- **CC 14 bit**: coppia MSB (CC 0–31) + LSB (CC 32–63). Il LSB arriva dopo
  l'MSB; alcuni controller mandano solo l'MSB se il LSB non cambia. Da
  gestire con attenzione: l'MSB da solo deve già aggiornare, il LSB raffina.
- **NRPN/RPN**: CC 99/98 (o 101/100) + data entry 6/38. Reaper li sa mandare.
- **Encoder relativi** (knob senza fine corsa): tre codifiche comuni, da
  scegliere per riga — complemento a due (1..63 su, 127..65 giù), binary
  offset (65 su, 63 giù), sign-magnitude. Con i relativi il pickup non
  serve: si incrementa il valore corrente. I knob dell'MPK mini mk3 sono
  encoder che l'editor Akai può mettere in modo assoluto (default) o
  relativo.
- Il **pitch bend** è già a 14 bit: sfruttarlo per `targetx` dà già un'idea
  di quanto conti la risoluzione.

## 9. Architettura

| File | Contenuto |
|---|---|
| `midi-model.js` | `requestMIDIAccess`, apertura porta per nome, hot-plug, parsing, filtro di canale, stato §6.1, mapping → `paramStore.set(..., {source:'midi'})` / `mousepad.setTarget`, coalescing e invio dello stato a worker e worklet, learn, calcolo di `serveMidi` e apertura/rilascio della porta secondo il modo (§7.2), dati locali (modo, porta, canale, mappatura corrente); in fase 2 import/export dei file di mappatura |
| `midi-view.js` | pannello, LED, avviso "questo preset usa il MIDI", modale, tabella di mapping, monitor |

Da toccare altrove: `app-shell.js` (`?nomidi`, §7.4), `model.js` (`saveBytes`/`restoreDataV2` per `useMidi` del
preset), `custom-effect-edit.js`/`custom-merge-edit.js` (checkbox `useMidi`
nel documento dello script, avviso della regex, notifica al modulo MIDI quando
cambia lo script in onda).

Stesso pattern IIFE degli altri moduli; caricati da `app-shell.js` dopo
`param-store.js`; da aggiungere al set di file che `eslint.config.mjs` scansiona
per i globali.

Messaggi nuovi:
- worker (`vocoder.js`): `{ type: 'midi', value: stato }` → `customMerge`;
- worklet (`vocoder-osc.worklet.js`): `midi` dentro `custom-effect-params`
  (§6.2 punto 2) o un tipo `custom-effect-midi` separato.

Il `mirrorToDom` del paramStore fa `trigger('input').trigger('change')` a
ogni set: con un flusso di CC è molto lavoro jQuery. Se si rivela pesante,
il coalescing di §6.2 va applicato anche ai parametri (ultimo valore per
parametro, spedito a intervalli).

## 10. Riepilogo

Implementato nella prima versione: tutto quanto sopra tranne la fase 2
(export/import dei file di mappatura, learn mode cliccando gli slider della
UI principale) e sez. 8.

Scelte di dettaglio prese implementando:

- il `<select>` delle porte chiede `requestMIDIAccess` all'apertura della
  modale (e' un gesto esplicito dell'utente), senza aprire porte;
- `useMidi` del preset si spunta nella modale MIDI ("this preset uses MIDI")
  e finisce nel `.s25` solo se vero;
- le librerie di merge in `sample-custom.txt` dichiarano `useMidi` con una
  sezione `#<nome>:useMidi` che contiene `true`; quelle di effetto con
  `"useMidi": true` in `effect-presets.json`;
- l'avviso della regex (`\bmidi\b` negli script con la checkbox spenta)
  compare al Try, nella barra di stato dell'editor, senza bloccare;
- i CC 120..127 (channel mode) non sono mappabili; il learn li ignora.

## 10.1 Punti che erano aperti

Decisi: mappatura fuori dai preset (standard nel codice, file di mappatura
in fase 2); `useMidi` in preset, effetti e merge; niente occupazione della
porta quando non serve; modo di default `auto`; checkbox esplicita per
`useMidi` degli script; `?nomidi`, implicito su mobile (§7.4).

Verificato con `midi-test.html`: la porta dell'MPK è condivisa fra
Summer25 e Reaper, e `close()` la rilascia davvero (§2.3, §7.2).

Decisi il 2026-09-26:

1. Mappatura corrente nel `localStorage` (§5.6).
2. Knob dell'MPK su `merge.p1..p4` / `effect.p1..p4` (§5.3).
3. Filtro canale globale + canale per riga (§4.2).
4. `onChange` unico, niente `onMidi` per ora (§6.2).
5. MIDI → target del pad (§5.2).

Ancora aperto: select e booleani mappabili, quando e come (§5.2). Fuori
dalla prima versione.
