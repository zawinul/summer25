# Summer25 Player — studio di un plugin che suona i preset `.s25`

Stato: **studio teorico**, nessuna modifica al progetto web. Data: 2026-12-21.
Fonte dei requisiti: `studio/vst/starting-prompt`, più le decisioni raccolte in §11.

---

## 0. Sintesi

- Il plugin è un **player in sola lettura**: carica un `.s25` e lo esegue così com'è.
  Campioni X/Y, merge ed effect vengono dal preset e non si cambiano; si muovono solo
  i parametri runtime.
- **Perimetro v1**: VST3 instrument per Windows, senza ingresso audio, preset con
  campioni a 48 kHz, uso personale o distribuzione gratuita.
- **Tecnologia**: C++ + JUCE 8. Il core DSP è una libreria C++ senza dipendenze da
  JUCE; JUCE fa da wrapper del plugin e da UI.
- **Script**: i 10 merge e i 7 effect di libreria si portano a mano in C++. Un
  compilatore automatico JS→C++ non conviene. I merge utente (presenti come
  sorgente nei preset v3) e gli effect utente si potranno eseguire in futuro con
  un interprete JS embedded, entrambi sul thread dei frame (§2 R4).
- **UI**: nativa JUCE, tre elementi: scelta del preset, pad XY con bande a un asse,
  lista dei parametri. Il resto passa da MIDI e automazioni del DAW (§4.6).
- **Obiettivo di fedeltà: equivalenza all'ascolto** rispetto al web, non identità
  numerica. I punti in cui una differenza si *sente* sono pochi e noti (§7).

---

## 1. Cosa fa oggi il motore (riferimento per il porting)

Catena del segnale, ricostruita dal codice:

```
            ┌──────────────── worker (vocoder.js) ─ una volta per hop ────────────────┐
sample X ─► analisi in un punto (2 FFT a 1 hop di distanza → mag + phaseDeviation)    │
sample Y ─► idem                                                                      │
            posizione = motion(target, traction, speed, loop/inv) + LFO(forma, fase,  │
                        steps, glide, speedmult)                                      │
            transpose X/Y → EQ×gain X/Y → MERGE (script) → transpose M → EQ×gain M    │
            → resintesi (fasi accumulate + phase inheritance, 1 IFFT, finestra)       │
            └────────────────────────── frame di fftSize campioni ────────────────────┘
                                         │  (coda di frame, 3..9)
            ┌──────────── worklet (vocoder-osc.worklet.js) ─ a campione ──────────────┐
            overlap-add di 4 buffer → EFFECT (script, mono→stereo, pan) → delay      │
            stereo (feedback, ping-pong, lopass)                                      │
            └─────────────────────────────────────────────────────────────────────────┘
                                         │
            Web Audio: ConvolverNode L/R (IR 48k) dry/wet → master gain (amp dB)
```

Costanti: `fftSize = 8192`, `overlap = 4`, `hop = 2048` (42,7 ms a 48 kHz), finestra
Hamming in analisi e in sintesi. Costo per hop: 4 FFT reali in analisi + 1 IFFT,
cioè poco in C++ (≈ 0,2–0,5 ms). Il costo vero è nel merge script, per esempio
"timbro e pitch" con la correlazione e il trasporto.

Logica che **non** sta nel DSP ma sul main thread, e va portata anche lei:

| Dove | Cosa |
|---|---|
| `model.js` `mixFromSlider` | curva del cursore `merge-mix` (lo slider tiene la posizione, il worker il mix vero) |
| `pad-model.js` `updateEffectsParams` | `delayLengthRescale`, `revsend` in dB con soglia −35,5 = off, `enable-delay`/`enable-reverb` che azzerano il mix |
| `pad-model.js` `update`/`midiTarget` | semantica `dragging`: con traction attiva solo mentre si trascina; senza drag riparte il motion lineare (MIDI: spegnimento 2 s dopo l'ultimo messaggio) |
| `model.js` `restoreDataV2` | migrazioni (`migrateLinSpeed`), default di `gain*`/`eq*` mancanti, ripiego su merge/effect neutri |
| `reverb.js` | `setTargetAtTime(…, 0.01)` sui gain, IR per nome `ir/48k-lr/<nome>, 48K L/R.wav` |

### 1.1 Formato `.s25`

```
%S25P\n  <header JSON (v2) o YAML (v3)>  ###\n  <float32 mono X × xlength>  <float32 mono Y × ylength>
```

Header: `version`, `xlength/xname`, `ylength/yname`, `par` (≈33 parametri),
dalla v3 anche `effect`/`merge` (documento con il **sorgente** degli script, i
nomi e p1..p8) e `xinput`/`yinput` (configurazione dell'ingresso audio, senza
campioni).

Rilievi sui 9 preset attuali:

- sono tutti **v2**, merge `mix`, nessun effect, nessun audio in: il caso più
  semplice possibile;
- pesano da 5,6 a **75 MB** ("1 simply drag": X dura 337 s), sono float32 non compressi;
- il sample rate non è salvato nel file; **si assume 48 kHz** (D3).

---

## 2. Analisi critica dei requisiti

### R1 — «plugin VST che suona i preset s25, sola lettura»
Il tipo naturale per un player è un **instrument (VSTi)**: genera suono e riceve
MIDI. Deciso: instrument puro, senza ingresso audio. I preset con sorgente
"audio in" (`xinput`/`yinput`) non sono supportati in v1, e nessuno dei 9 attuali
ne usa.

### R2 — «tutti i parametri runtime oggi controllabili via MIDI»
In un plugin "MIDI-controllabile" significa **parametri automatizzabili dall'host**.
Il MIDI learn interno diventa secondario: VST3 non passa i CC al plugin come
eventi, ma li converte in parametri tramite `IMidiMapping`. Conseguenze:

- serve una lista **fissa** di parametri con ID stabili (il DAW salva l'automazione
  per ID). Va congelata dalla v1;
- `effect.p1..p8` e `merge.p1..p8` diventano 16 parametri generici, il cui nome
  dipende dal preset caricato (`paramNames`). VST3 permette di rinominare i
  parametri a runtime, ma alcuni host aggiornano male le etichette: è un rischio
  noto, accettabile;
- `targetx/targety` più la semantica `dragging` non si traducono 1:1 in
  automazione. Con un'automazione continua di `targetx`, il motion lineare non
  riparte mai. Deciso (D10): un parametro booleano esplicito `hold`. Il dragging
  effettivo è `hold` **oppure** "target cambiato negli ultimi 2 s", cioè la regola
  MIDI attuale, che copre un CC mappato su `targetx` senza `hold`. I 2 s si
  contano in campioni, così il bounce offline è ripetibile;
- il *force* del web (salto immediato della posizione al target) diventa i
  parametri di stato `forcex`/`forcey` (D10, §4.4);
- i `select` (`lfowave`, `steps`, `speedmult*`, `revtype`) e i booleani `enable-*`
  in un plugin sono parametri *choice*/*bool* a costo zero: conviene esporli, anche
  se oggi il MIDI non li mappa. `merge-mode`/`effect-preset` **no**: appartengono al
  preset (coerente con "sola lettura").

Gli script con `useMidi` leggono note/CC/pitch bend: in un VSTi le note arrivano
dall'host, quindi lo stato `midi` si alimenta direttamente.

### R3 — «custom effect / merge di libreria compilati»
Fattibile e circoscritto: 10 merge e 7 effect, scritti in JS "numerico" (cicli,
Float32Array, Math). Il porting a mano in C++ richiede una o due settimane.
Precisazioni:

- il preset v3 identifica lo script per **nome** e porta il **sorgente**. Se l'utente
  ha modificato un preset di libreria senza rinominarlo, il nome non basta: serve
  confrontare un **hash del sorgente normalizzato** con quello della versione portata;
- `contour()` (`contour-key.js`), `emit()` con l'accumulo per banda e `rnd(x)`
  (hash murmur3 sui bit del double) vanno replicati fedelmente: da loro dipende il
  carattere del suono;
- `t` negli script merge oggi è tempo di orologio (`Date.now()`): nel plugin va
  sostituito con il tempo in campioni, altrimenti il bounce offline non è
  ripetibile.

### R4 — «rinunciare a user preset e user merge»
L'ipotesi è più pessimista del necessario. Un interprete JS embedded (QuickJS,
~1 MB, licenza MIT, senza JIT) può eseguire sia i merge sia gli effect utente, a
condizione di farli girare entrambi **sul thread dei frame**, mai sul thread audio.

- **Merge utente**: gira una volta per frame (~23/s), già oggi fuori dal thread
  audio, e ha come contratto solo `emit(f, a)`. QuickJS è più lento di V8 di
  20–50 volte: un merge leggero ci sta comodo nel budget di 42 ms, "timbro e
  pitch" va misurato.
- **Effect utente**: oggi `setup()` in `custom-effect.js` immerge lo scriptlet
  `process` in un ciclo generato e compila il tutto come una funzione chiamata una
  volta per render quantum (128 campioni). Nel plugin si fa lo stesso. In QuickJS
  questo elimina il costo di una chiamata per campione, ma il corpo resta
  interpretato campione per campione: un fattore costante, non un cambio di ordine
  di grandezza. Stima da misurare: 30–80 operazioni bytecode per campione, cioè
  pochi punti percentuali di un core per istanza a 48 kHz.
  - **Allocazioni**: su 64 bit QuickJS tiene i `double` dentro il `JSValue` e
    libera con reference counting, quindi l'aritmetica pura non alloca. I 7
    effect di libreria allocano (`new Float32Array`) solo in `init`. Restano da
    gestire la chiusura che la factory di `process` ricrea a ogni
    `onChange`/`setMotion` (allocator a pool via `JS_NewRuntime2`, GC automatico
    disattivato) e gli scriptlet che creano oggetti o stringhe in `process`
    (dichiarati fuori contratto).
  - **Dove gira**: sul thread dei frame, non sul thread audio. L'output
    dell'overlap-add di ogni hop (2048 campioni) è determinato appena il frame è
    pronto, quindi il thread dei frame fa overlap-add + effect a blocchi di 2048 e
    mette nella coda audio già finito. Il thread audio applica solo delay,
    convolver e gain. Così QuickJS non tocca mai il realtime, la chiamata è una
    per hop e il render offline resta deterministico. Il contratto JS non cambia
    (`t` assoluto, `left`/`right` assegnati).
  - **Costo**: `pan`, `p1..p8` e lo stato `midi` dell'effect arrivano con il
    ritardo della coda dei frame (2–4 hop, 85–170 ms), come oggi la posizione del
    pad. Il `pan` non si può tenere sul thread audio: gli script lo leggono come
    variabile (`pan`, `wleft`/`wright` in `custom-effect.js`) e lo applicano dentro
    `process`, tutti e 7 quelli di libreria compreso il bypass.

v1: solo libreria compilata in C++, più semplice e più veloce. Anche gli effect di
libreria girano sul thread dei frame (D8), così la v1 ha già l'architettura che
servirà a QuickJS e la latenza dei parametri non cambia quando arriveranno gli
script utente. QuickJS, condiviso da merge ed effect utente, resta un'opzione
futura (§9, fase 5). Senza QuickJS, un effect non trovato fra quelli compilati
ripiega su effect neutro (solo pan) con avviso.

### R5 — sorgenti X/Y
**Chiarito**: i campioni stanno nel preset e restano quelli; il plugin non li
sostituisce. L'idea originaria, cioè poter sostituire a runtime un campione con
l'audio in, è **congelata**. Il plugin quindi non ha né caricamento di file audio
né gestione di override nello state.

---

## 3. Tecnologia: C++17/20 + JUCE 8

- **Core DSP**: libreria C++ senza dipendenze da JUCE (lettore `.s25`, analisi,
  resintesi, motion/LFO, EQ, transpose, script di libreria, delay). Si prova da
  una CLI che rende un preset in WAV, senza plugin (fase 1).
- **Plugin wrapper**: JUCE `AudioProcessor`, **VST3 per Windows**. Licenza: JUCE 8
  **Starter**, gratuita fino a 20.000 $ di fatturato annuo e senza splash screen
  obbligatorio, quindi adeguata all'uso personale o gratuito (D4).
- **FFT**: `pffft` (BSD, veloce, SIMD), oppure `juce::dsp::FFT`. La convenzione di
  scala dell'IFFT di `fft.js` va verificata, perché determina il livello d'uscita.
- **Convoluzione**: `juce::dsp::Convolution` (partizionata, ricampiona da sé l'IR al
  rate dell'host).
- **Thread dei frame**: un thread a priorità alta calcola in anticipo frame,
  overlap-add ed effect, e passa hop audio già finiti in una coda SPSC lock-free
  al thread audio (D8). È l'architettura di oggi (worker → worklet) senza main
  thread in mezzo, con l'effect spostato dal lato del worker.

---

## 4. Specifica funzionale del plugin

### 4.1 Tipo e I/O
- VST3 instrument per Windows, stereo out, nessun ingresso audio.
- Input MIDI: note per gli script `useMidi`, CC tramite i parametri host.

### 4.2 Caricamento preset
- Formati accettati: `.s25` v2 e v3 (header JSON o YAML), campioni a 48 kHz.
- Preset con `xinput`/`yinput`: rifiutati con un messaggio chiaro.
- Parsing e caricamento **fuori dal thread audio**; lo swap del preset avviene
  atomicamente sul thread dei frame fra due hop, con un fade (≈ 20 ms) per evitare
  il click. Il nuovo preset si sente dopo la latenza di controllo (§6).
- Migrazioni come `restoreDataV2` (`migrateLinSpeed`, default di gain/EQ,
  `merge-mix` salvato come mix vero).
- Merge/effect: si cerca per nome + hash del sorgente fra quelli compilati. Se non
  c'è: merge → `mix`, effect → neutro, con un avviso visibile nella UI.
- Riverbero: IR per nome da una **cartella IR locale** configurabile; se manca,
  wet = 0 e avviso. Gli IR (Bricasti M7 di Samplicity) **non sono inclusi nel
  plugin**, li scarica chi lo usa (D4).

### 4.3 Sample rate
Il motore dipende dal sample rate in tre modi: la risoluzione in frequenza (5,86 Hz
per bin a 48 kHz, 5,38 a 44,1), la durata di un hop e il rate dei campioni.
Con l'equivalenza all'ascolto come obiettivo (D5) basta la strada più semplice:

- il motore gira **al rate dell'host**, con `fftSize`/`overlap` invariati;
- i campioni del preset (48 kHz) vengono **ricampionati al caricamento**, una volta
  sola e fuori dal thread audio, se l'host non è a 48 kHz;
- gli IR li ricampiona `juce::dsp::Convolution`.

A 48 kHz il risultato coincide con il web. A 44,1 kHz un hop dura il 9% in più: LFO
e velocità restano corretti (sono espressi in Hz o in giri del campione), mentre
`traction`, che agisce per frame, diventa un po' più lenta. Se all'ascolto la
differenza si nota, si compensa la traction col rapporto dei rate. Il ripiego più
costoso, cioè motore fisso a 48 kHz con un resampler realtime sull'uscita, serve
solo se l'ascolto lo richiede.

### 4.4 Parametri host (lista v1, ID stabili)
Pad/motion: `targetx`, `targety`, `hold`, `forcex`, `forcey`, `traction`, `enable-linear`, `speedx`,
`speedy`, `speedxloop`, `speedyloop`, `speedxinv`, `speedyinv`.
LFO: `enable-cyclic`, `lfofreq`, `lfoxamp`, `lfoyamp`, `lfowave`, `lfodeltaph`,
`lfostepglide`, `steps`, `speedmultx`, `speedmulty`.
Spectral: `enable-transpose`, `transposeX/Y/M`, `gainX/Y/M`.
Merge: `merge-mix`, `merge.p1..p8`. Effect: `pan`, `effect.p1..p8`.
Delay: `enable-delay`, `delay-mode`, `ldelay`, `rdelay`, `feedback`, `pingpong`,
`lopass`, `delmix`. Reverb: `enable-reverb`, `revsend`, `revtype` (choice).
Output: `amp`.

I parametri sono raggruppati con un solo livello di gruppi (`AudioProcessorParameterGroup`,
che in VST3 diventano *units*): Pad/motion, LFO, Spectral, Merge, Effect, Delay,
Reverb, Output, nell'ordine sopra. È la "lista quasi piatta" che il DAW mostra nel
suo pannello dei parametri e nelle corsie di automazione, e che la UI del plugin
riusa (§4.6). Nomi brevi e leggibili nel DAW (`Target X`, non `targetx`); l'ID
è il nome `par` del web. `hold`, `forcex` e `forcey` non esistono nel web: sono
nuovi, non stanno nei preset e al caricamento di un preset tornano a off.

**`forcex`/`forcey`** (bool, uno per asse come nel worker). Nel web il force è un
comando istantaneo: `set-status` copia il target nella posizione e cancella il
flag (`vocoder.js:827-834`), e arriva solo al mousedown con Ctrl o al click su
una banda. Un comando così non si automatizza, quindi nel plugin diventa uno
**stato**: finché `forcex` è acceso, a ogni hop la posizione base X è uguale a
`targetx` (niente traction né motion lineare su quell'asse; l'LFO si somma come
oggi). Spento, la posizione riparte da lì con traction. Stessa cosa per Y. Così un
gesto registrato come automazione si riascolta identico. Il `forcePosition` al
caricamento del preset resta interno e non passa da questi parametri.

Differenza dal web: con Ctrl+drag il web salta al click e poi trascina con
traction; il plugin tiene la posizione incollata al target per tutto il gesto.
Il force è un parametro come gli altri, quindi si può anche mappare a un pulsante
MIDI dal DAW.

Range, default e curve si **ricavano da `view.html`** (attributi `min/max/step`), non
si riscrivono a mano. EQ (`eqX/Y/M`, JSON) solo da preset, non automatizzabile
in v1. Al caricamento di un preset scelto dall'utente, tutti i parametri prendono
i valori del preset.

### 4.5 State del plugin (progetto DAW)
Path e hash del preset, più i valori correnti dei parametri. Niente audio nello
state: il `.s25` viene riletto all'apertura del progetto, e dopo il caricamento i
parametri prendono i valori dello state, non quelli del preset. Se manca, si apre in
silenzio con un avviso, e i parametri restano conservati.

### 4.6 UI (v1 minimale, nativa JUCE)
Il tuning del suono sta nel preset; nel plugin si sceglie il preset, si suona il
pad e si ritoccano singoli parametri. La modifica fine passa da MIDI
(`IMidiMapping` del DAW), automazioni o dalla UI del DAW (pannello dei parametri
generico, corsie di automazione). Niente
WebView: il codice di `pad-view.js` non è riusabile così com'è (dipende da jQuery,
`[par]` e globali di `model.js`) e la UI che serve è piccola.

Tre elementi, più una riga di avvisi:

1. **Scelta del preset**: nome del preset corrente e lista dei `.s25` di una
   cartella scelta una volta (`FileChooser` + `ListBox`). Caricamento asincrono sul
   loader thread con indicatore di avanzamento (fino a 75 MB per file).
2. **Pad XY** con le due bande:
   - *drag nel quadrato*: muove `targetx`/`targety` con `hold` acceso; al rilascio
     `hold` si spegne e il motion lineare riprende, come nel web. Con Ctrl,
     `forcex` e `forcey` restano accesi per tutto il gesto;
   - *click e drag sulla banda superiore*: dragging del solo asse X (`targetx` e
     `hold`; `targety` resta com'è). Banda sinistra: lo stesso per Y. Con Ctrl,
     resta acceso per tutto il gesto il force del solo asse della banda;
   - visualizzazione: target, posizione corrente, traiettoria di motion/LFO
     (porting di `designLFOShape`/`designLinShape`/`drawArrow`), waveform di X in
     alto e di Y a sinistra (envelope min/max calcolati al caricamento, disegnati in
     una `Image` in cache, rifatti solo al resize);
   - ogni gesto è un gesto host (`beginChangeGesture` / `setValueNotifyingHost` /
     `endChangeGesture`), quindi il DAW lo registra come automazione.
3. **Lista dei parametri**: il `GenericAudioProcessorEditor` di JUCE in un pannello
   a scomparsa accanto al pad. Mostra i gruppi di §4.4 come sezioni con uno slider
   o un menu per parametro: zero codice di UI, ed è la stessa vista che serve già in
   fase 2. I nomi di `merge.p1..p8`/`effect.p1..p8` seguono `paramNames` dello
   script del preset.

Avvisi: script non trovato fra quelli compilati, IR mancante, preset non trovato,
starvation dei frame.

Regola: l'editor non ha stato e non contiene logica che cambia il suono (il DAW lo
può chiudere e riaprire in qualunque momento). Traduce il mouse in valori di
parametro e legge per la visualizzazione uno snapshot atomico che il thread dei
frame pubblica a ogni hop (`cx`/`cy`, target, fase LFO, contatori di starvation);
ridisegna il pad con un `VBlankAttachment`. Colori da `tokens.css` riportati in un
`LookAndFeel_V4`. Finestra ridimensionabile a proporzioni fisse.

**Differenza voluta dal web**: nel web il click su una banda è un salto (force) e
non un drag; nel plugin la banda è un dragging su un asse e il salto richiede Ctrl,
come sul pad.

Niente pagine o tab di parametri, editor di script, EQ grafico, modalità
spectral/eq/effects del pad web.

### 4.7 Fuori scopo v1
Editing e salvataggio di preset, editor di script, EQ editabile, sostituzione dei
campioni, sorgenti audio in, merge ed effect utente, tempo sync (§9, fase 5), registrazione,
macOS e formati diversi da VST3.

---

## 5. Script: porting e contratti

Ogni script di libreria diventa una classe C++ con lo stesso contratto del JS:

```cpp
struct MergeScript {          // una volta per frame, thread dei frame
    virtual void init(Ctx&) = 0;                       // paramNames, mem
    virtual void onChange(Ctx&) = 0;                   // mix, p1..p8, midi
    virtual void process(Ctx&, const Band* sx, const Band* sy, const Band* sm,
                         Emitter& emit) = 0;
};
struct EffectScript {         // a sotto-blocchi di un hop, thread dei frame
    virtual void init(Ctx&) = 0;
    virtual void onChange(Ctx&) = 0;
    virtual void processBlock(const float* in, float* L, float* R, int n, int64_t t0) = 0;
};
```

Regole: `mem` diventa membri della classe, preallocati in `init`; `emit` scrive in
un pool a capacità fissa (ad esempio 4 × nbands) con un contatore di overflow;
i calcoli in `double` dove il JS accumula (fasi, somme del trasporto), `float`
altrove.

L'effect riceve l'output dell'overlap-add di un hop (2048 campioni) diviso in 16
sotto-blocchi da 128, la stessa granularità del render quantum del web. Fra un
sotto-blocco e il successivo `pan` e `p1..p8` vengono interpolati linearmente dal
valore dello snapshot k−1 a quello dello snapshot k, e `onChange` si chiama solo
se un valore è cambiato. Senza questo, un knob mosso in continuo cambierebbe a
gradini di 43 ms e produrrebbe zipper noise. Nel web non c'è smoothing: i valori
cambiano a gradini di 128 campioni, e l'interpolazione per sotto-blocco ne è
l'equivalente all'ascolto.

---

## 6. Architettura del plugin

```
 ┌ message/UI thread ─┐   ┌ loader thread ──────────────┐
 │ UI, lista preset   │──►│ parse .s25, resample a host │──┐ (swap atomico di un
 └────────────────────┘   │ rate, hash, build Engine    │  │  "PresetInstance")
                          └─────────────────────────────┘  ▼
 ┌ frame thread (alta priorità) ──────────────────────────────────────────┐
 │ per ogni hop k: snapshot dei parametri a (k−N)·hop → motion/LFO        │
 │ → analisi X/Y → spectral → merge → resintesi → overlap-add → effect    │
 │ → hop k (2048 campioni stereo) nella coda SPSC                         │
 └────────────────────────────────────────────────────────────────────────┘
                                   ▼
 ┌ audio thread ──────────────────────────────────────────────────────────┐
 │ hop dalla coda → delay → convolver → gain → out                        │
 │ parametri smoothed                                                     │
 └────────────────────────────────────────────────────────────────────────┘
```

Decisioni:

- **Determinismo**: il thread audio, quando la sua posizione arriva al campione
  (k−N)·hop, pubblica lo snapshot dei parametri per l'hop k; l'hop k dipende solo
  da quello snapshot e dallo stato all'hop k−1, non dal momento in cui il thread
  dei frame gira. N è la profondità della coda: latenza di controllo = N·hop,
  default N = 3 (128 ms a 48 kHz), regolabile fra 2 e 4.
- **Mai "ripetere l'ultimo frame"** (oggi è il fallback in caso di starvation).
  In **render offline** (`isNonRealtime()`), il thread audio *aspetta* il frame;
  in realtime, una starvation viene contata e segnalata, non nascosta.
- I parametri automatizzati arrivano al thread dei frame come snapshot per hop,
  compresi `pan`, `p1..p8` e lo stato `midi` dell'effect (interpolati per
  sotto-blocco, §5). Delay, mix del riverbero e amp restano sul thread audio con
  smoothing, quindi restano immediati.
- **Conseguenza**: pan e parametri dell'effect rispondono con la latenza di
  controllo (N·hop, 85–170 ms), come la posizione del pad. Nel web rispondono a
  un render quantum. È l'unico punto in cui il plugin è volutamente meno reattivo
  del web (§7).
- Memoria per istanza: X+Y fino a centinaia di MB con i preset attuali. Le istanze
  che usano lo stesso preset condividono i campioni (cache con reference count, in
  sola lettura).
- **Latenza riportata all'host**: 0. Senza ingresso audio non c'è nulla da
  allineare; la latenza di controllo (pad → suono) non riguarda la compensazione
  del DAW.

---

## 7. Dove una differenza si sente

Con l'obiettivo dell'equivalenza all'ascolto, queste sono le cose da replicare con
cura, perché un errore qui si sente:

1. **Livello del riverbero**: Web Audio con `normalize = true` (il default, che
   `reverb.js` non cambia) scala l'IR in base alla sua potenza. L'algoritmo è nella
   spec Web Audio ("calculateNormalizationScale"). Senza replicarlo, il wet nel
   plugin ha un livello diverso, anche di parecchi dB.
2. **Livello d'uscita**: scala dell'IFFT di `fft.js` e somma dell'overlap-add senza
   normalizzazione della finestra.
3. **Rescale dei parametri** sparsi fra `common.js`, `model.js` e `pad-model.js`
   (§1): vanno raccolti in **una** tabella nel core. Un rescale sbagliato cambia il
   comportamento del pad, non solo il suono.
4. **Smoothing**: `setTargetAtTime(τ = 10 ms)` su amp e dry/wet; senza, i movimenti
   producono zipper noise.
5. **Phase inheritance e continuità di fase** in resintesi (`phaseSourceBand`):
   senza, nei glissando del merge compaiono buchi fino a −15 dB.
6. **Stato iniziale**: posizione e fase LFO al caricamento (`forcePosition`), sennò
   il preset parte da un punto diverso.
7. **Latenza di pan ed effect** (scelta, non errore): nel plugin arrivano con il
   ritardo della coda dei frame (§6). A pad fermo e con parametri fissi non si
   sente; muovendo i knob dell'effect sì.

Dettagli numerici fini (arrotondamenti, double contro float, `%` sui negativi)
contano solo dove possono produrre un salto o un NaN, per esempio la posizione nel
campione: lì va rispettato il comportamento del JS.

---

## 8. Verifica (come si dichiara "fatto")

1. **Riferimento**: per ogni preset, una registrazione dal web con il recorder
   esistente (`record.js`, uscita stereo finale), pad fermo sul target del preset
   e motion/LFO del preset, a 48 kHz.
2. **Fase 1**: la CLI del core rende lo stesso preset per la stessa durata. Il
   confronto è all'ascolto A/B, più due controlli oggettivi a basso costo: livello
   RMS entro ±1 dB e spettrogramma confrontato a occhio.
3. **Riverbero**: livello del wet a parità di `revsend` confrontato col web su un
   IR, entro ±1 dB.
4. **Plugin**: `pluginval` (livello 5+), bounce offline e realtime che suonano
   uguale, cambio di preset durante il playback senza click né crash, 8 istanze
   senza starvation sulla macchina di riferimento.
5. **Uso**: A/B all'ascolto dei 9 preset fra web e plugin, anche muovendo il pad.

Il null test e un harness offline sul codice JS non servono più. Restano un
ripiego per il debug, se l'ascolto rivelasse una differenza che non si riesce a
localizzare.

---

## 9. Strategia di realizzazione (fasi)

| Fase | Contenuto | Esito verificabile |
|---|---|---|
| **1. Core C++ (senza JUCE)** | lettore `.s25` v2/v3, analisi/resintesi, motion/LFO, EQ, transpose, merge `mix`, overlap-add ed effect neutro (solo pan) a sotto-blocchi nello stesso passo del frame, delay; CLI che rende un preset in WAV | A/B con registrazioni dal web dei 9 preset fatte con `revsend` al minimo (§8.1–8.2) |
| **2. Plugin minimo** | wrapper JUCE VST3, thread dei frame + coda SPSC di hop audio, parametri host, resample al caricamento, convolver con normalizzazione Web Audio e cartella IR, UI = `GenericAudioProcessorEditor` | livello del riverbero (§8.3), pluginval, bounce = realtime, A/B all'ascolto |
| **3. Script di libreria** | porting dei 10 merge e dei 7 effect, hash del sorgente, stato `midi` dalle note dell'host | A/B per script con un preset di prova ciascuno |
| **4. UI** | scelta del preset (cartella + lista), pad XY con drag e bande a un asse, visualizzazione di motion/LFO e waveform, lista dei parametri a scomparsa, avvisi (§4.6) | uso dal vivo; gesti del pad registrati come automazione e riprodotti uguali |
| **5. Futuro** | **tempo sync** di LFO e delay (interessa, fuori dalla v1); **QuickJS** per merge ed effect utente, sul thread dei frame (§2 R4); sorgenti audio in (bus sidechain, latenza PDC per preset) | per gli script utente: misura del tempo per hop dei merge e degli effect più pesanti, A/B con gli stessi script compilati in C++ |

Stima indicativa (una persona, esperta di C++/JUCE): fasi 1–2 in 3–4 settimane,
fase 3 in 1–2, fase 4 in 1–2.

Nota sul tempo sync (fase 5): l'host fornisce BPM e posizione (`AudioPlayHead`). Il
lavoro sta nel decidere *cosa* si sincronizza: la frequenza dell'LFO a divisioni di
battuta, i tempi del delay, e forse la fase dell'LFO agganciata alla posizione del
transport. Conviene progettare i parametri `lfofreq`/`ldelay`/`rdelay` sapendo che
un giorno avranno una variante "sync", ma senza implementarla.

Nota sugli script utente (fase 5): l'effect gira già sul thread dei frame (D8),
quindi QuickJS non cambia l'architettura di §6. Si aggiunge un'implementazione di
`EffectScript` che chiama la funzione compilata da QuickJS, con lo stesso ciclo
generato di `setup()` in `custom-effect.js`, una volta per sotto-blocco.

---

## 10. Miglioramenti proposti al formato (solo come proposta, non ora)

Per un player conviene un `.s25` "di pubblicazione" generato dal laboratorio:

- campo `sampleRate` (oggi manca: un preset salvato a 44,1 kHz suonerebbe nel
  plugin ~1,5 semitoni più alto e più veloce, senza nessun errore visibile);
- audio **FLAC** invece di float32 grezzo (i 75 MB scendono a ~25–35 MB);
- hash del sorgente di merge/effect;
- `fftSize`/`overlap` espliciti (oggi sono costanti del codice, e `?fftsize=` li
  può cambiare in sessione senza che il preset lo registri).

Il plugin deve comunque leggere i v2/v3 esistenti, assumendo 48 kHz.

---

## 11. Decisioni

Decise il 2026-12-21:

- **D1** v1 instrument puro, senza ingresso audio; i preset con audio in non sono
  supportati.
- **D2** Solo VST3, solo Windows.
- **D3** Campioni dei preset a 48 kHz.
- **D4** Solo uso personale o distribuzione gratuita. Di conseguenza:
  - JUCE 8 Starter (gratuita, nessun obbligo di logo); un'eventuale vendita
    va rivalutata (soglia di 20.000 $ di fatturato, poi Indie/Pro);
  - gli IR sono il Bricasti M7 di Samplicity, "free" ma senza un testo di licenza
    reperibile. Le fonti di seconda mano riportano il vincolo di non includerli in
    prodotti commerciali. Per l'uso personale non c'è problema; per la
    distribuzione gratuita non li si ridistribuisce: il plugin li legge da una
    cartella locale scaricata dall'utente (§4.2). Se un giorno il plugin si vende,
    serve un permesso scritto di Samplicity/Bricasti, oppure altri IR.
- **D5** Fedeltà: equivalenza all'ascolto, non null test (§7, §8).
- **D6** Niente tempo sync in v1; interessante in futuro (§9, fase 5).
- **D7** I campioni sono quelli del preset e non si sostituiscono; la sostituzione
  di un campione con l'audio in è congelata.
- **D8** Overlap-add ed effect (di libreria e, in futuro, utente) girano sul thread
  dei frame; il thread audio riceve hop audio già finiti. Pan e parametri
  dell'effect hanno quindi la latenza di controllo del pad (§6, §7).
- **D9** UI nativa JUCE: scelta del preset, pad XY con bande a un asse, lista dei
  parametri (`GenericAudioProcessorEditor`). Niente WebView, niente pagine (§4.6).
- **D10** Parametri nuovi rispetto al web: `hold` (dragging esplicito, con la regola
  dei 2 s come ripiego) e `forcex`/`forcey` come stati, non comandi (§2 R2, §4.4).

Nessuna domanda aperta. Restano da verificare durante la fase 1: la scala dell'IFFT
di `fft.js` e la normalizzazione del `ConvolverNode` (§7).
