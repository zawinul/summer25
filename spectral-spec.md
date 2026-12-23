# Tab "spectral" — specifica

Origine: `new-spectre.md` (appunti). Questo file raccoglie le decisioni prese.

## 1. Obiettivo

Un nuovo tab **spectral** raccoglie tutto ciò che lavora sugli spettri prima e
dopo il merge: transpose, gain ed equalizzatore per X, per Y e per l'uscita del
merge (Out), più copie collegate del selettore di merge, dello slider mix e dei
parametri p1..p8 del merge.

## 2. Catena nel worker

In `fillNextFrame` (`vocoder.js`), per ogni frame:

```
X: analisi → transpose X → EQ X × gain X ─┐
                                           ├→ merge → transpose Out → EQ Out × gain Out → resintesi
Y: analisi → transpose Y → EQ Y × gain Y ─┘
```

- **L'EQ viene dopo il transpose**: la curva si riferisce alle frequenze che si
  sentono, non a quelle della sorgente.
- EQ e gain sono **una sola moltiplicazione per bin** di `magnitudes`:
  `curva[bin] * 10^(gain/20)`, precalcolata in una `Float32Array` di
  `fftSize/2 + 1` elementi. La fase non viene toccata, quindi l'EQ è a fase zero.
- La curva viene ricalcolata **solo quando cambia** il parametro dell'EQ o il
  gain, mai frame per frame.
- Con una sola sorgente il merge non gira: `mergedFrame` è il frame di X (o di
  Y), già equalizzato, e su questo si applicano anche transpose, EQ e gain di Out.
- Il merge custom riceve i frame già equalizzati.
- **I meter X/Y/M mostrano lo spettro dopo l'EQ**: `drawData` viene preso dopo
  l'applicazione dell'EQ.

## 3. Equalizzatore

### 3.1 Bande (5 per EQ)

| # | Tipo | Parametri | Default |
|---|---|---|---|
| 1 | commutabile: **low cut** / **low shelf** | freq, gain (shelf), slope 12/24/48 dB/oct (cut), Q | low shelf, 80 Hz, 0 dB, Q 0.7 |
| 2 | peak | freq, gain, Q | 250 Hz, 0 dB, Q 1 |
| 3 | peak | freq, gain, Q | 1 kHz, 0 dB, Q 1 |
| 4 | peak | freq, gain, Q | 4 kHz, 0 dB, Q 1 |
| 5 | commutabile: **high shelf** / **high cut** | come la banda 1 | high shelf, 10 kHz, 0 dB, Q 0.7 |

- Ogni banda ha `on/off`, e ogni EQ ha un `bypass` generale.
- Range: freq 20 Hz – 20 kHz; gain ±18 dB per banda; Q 0.3 – 12. Nel cut il Q
  conta solo a 12 dB/oct (risonanza); a 24 e 48 è Butterworth.
- Le risposte sono le ampiezze dei biquad RBJ (cookbook), valutate alla
  frequenza di ogni bin. I cut a 24/48 dB/oct si ottengono elevando la risposta
  a potenza (sezioni in cascata).
- **La curva totale** è il prodotto delle bande attive, limitato a **+12 dB**.
  Il gain di sezione (§4) si applica dopo il limite.
- EQ piatto = tutte le bande a 0 dB e i cut spenti, cioè la curva vale 1
  ovunque. Quando l'EQ è piatto, o in bypass, il worker salta la moltiplicazione.

### 3.1b EQ free

Alternativo alle 5 bande, scelto col selettore `5 bands | Free` (unico per X, Y
e Out). La curva è fatta di segmenti fra punti `{freq, gain}`, dritti in
log(f) / dB, e resta costante oltre il primo e l'ultimo punto.

- Gain da −60 a +12 dB. **−60 vale −∞**: il gain del bin è 0 esatto.
- Due punti alla stessa frequenza fanno un taglio verticale.
- Default: due punti a 0 dB, a 20 Hz e a 20 kHz (piatto).
- Bande e punti sono indipendenti: cambiare tipo non li tocca, e il preset li
  salva entrambi. Un preset senza `type`/`points` usa le 5 bande, con free piatto.

### 3.2 Calcolo condiviso

La funzione `params → curva` sta in **`common.js`** (niente DOM), così il main
thread la usa per disegnare e il worker per applicarla, e la curva disegnata è
per costruzione quella che si sente. Prende i parametri dell'EQ, `fftSize` e
`sampleRate`, e restituisce le ampiezze per bin. Una seconda forma valuta la
curva su frequenze arbitrarie, per i pixel del canvas.

### 3.3 Limite noto

Moltiplicare lo spettro frame per frame equivale a una convoluzione circolare:
curve molto ripide o strette (Q alto in basso, dove un bin vale circa 5,4 Hz)
possono "sbavare" un po' nel tempo. Con overlap 4× e finestra Hann l'effetto è
minore. Lo accettiamo, senza zero padding.

## 4. Parametri

| `par` | Tipo | Range / formato | Default | Note |
|---|---|---|---|---|
| `transposeX` `transposeY` `transposeM` | range | −12..+12 st, step 0.05 | 0 | esistenti: si spostano da effects a spectral, **stessi nomi** |
| `gainX` `gainY` `gainM` | range | −12..+12 dB, step 0.1 | 0 | nuovi; doppio clic → 0 |
| `eqX` `eqY` `eqM` | hidden, `isString` | JSON (sotto) | EQ piatto | nuovi |

- Tutti vanno dichiarati in `inparams` (`vocoder.js`) con il tipo giusto:
  `gainX: 0`, `eqX: '<json piatto>'`, ecc.
- I preset li raccolgono da soli, perché sono `[par]`. **Un preset legacy senza
  questi campi** tiene il default HTML (EQ piatto, gain 0) e logga solo il
  parametro mancante.
- Il checkbox `enable-transpose` (e il suo hidden `par`), che oggi non è
  collegato a nulla, viene **eliminato**.
- **MIDI**: `gainX/Y/M` e `transposeX/Y/M` sono slider `input[type=range][par]`,
  quindi diventano mappabili da soli. I parametri delle bande (dentro il JSON)
  per ora non sono mappabili.

Formato JSON (`eqX` ecc.):

```json
{
  "type": "bands",
  "bypass": false,
  "bands": [
    { "on": true, "type": "lowshelf",  "freq": 80,    "gain": 0, "q": 0.7, "slope": 12 },
    { "on": true, "type": "peak",      "freq": 250,   "gain": 0, "q": 1 },
    { "on": true, "type": "peak",      "freq": 1000,  "gain": 0, "q": 1 },
    { "on": true, "type": "peak",      "freq": 4000,  "gain": 0, "q": 1 },
    { "on": true, "type": "highshelf", "freq": 10000, "gain": 0, "q": 0.7, "slope": 12 }
  ],
  "points": [{ "freq": 20, "gain": 0 }, { "freq": 20000, "gain": 0 }]
}
```

Il `type` dell'EQ è `bands | free`; quello di una banda ∈ `lowcut | lowshelf | peak | highshelf | highcut` (lowcut/lowshelf
solo per la banda 1, highshelf/highcut solo per la 5). Un JSON malformato o
incompleto viene completato con i default, con un log.

## 5. Interfaccia

### 5.1 Tab

- Nuovo bottone `<kbd>S</kbd> spectral` in `.panel-controls`, **dopo motion e
  prima di effects**. Scorciatoia **`s`**.
- Ciclo del Tab: drag → motion → **spectral** → effects → help → drag.
- Subpanel `.spectral-controls` dentro `.canvas-container`, come motion ed
  effects. `mousepad.setMode('spectral')`.
- Dal tab effects si tolgono la sezione Transpose e il suo checkbox.

### 5.2 Layout

Due tab. **spectral** (`S`): riquadri Gain e Transpose (una riga ciascuno
con X, Y e Out) e Merge. **eq** (`Q`): il riquadro EQ con le tre sezioni a
fisarmonica. Le targhette X, Y e Out sono tutte `--accent`, come il bordo
sinistro dei canvas dell'EQ. Le altezze dei canvas seguono quella del tab: due
visualizzatori e un editor lo riempiono senza scroll. Lo
spettro dal vivo si chiede al worker solo mentre il tab eq e' visibile:

```
gain       X [--|--] ±0.0 dB   Y [--|--] ±0.0 dB   Out [--|--] ±0.0 dB
transpose  X [--|--] ±0.00 st  Y [--|--] ±0.00 st  Out [--|--] ±0.00 st
+- MERGE -------------------------------------------------------------+
| [mode ▾] ✎  mix X [-------|-------] Y                                |
| <lbl1>[--|--] <lbl2>[--|--] <lbl3>[--|--] <lbl4>[--|--]              |
| <lbl5>[--|--] <lbl6>[--|--] <lbl7>[--|--] <lbl8>[--|--]  (4 col, 2 se stretto)
+- EQ ----------------------------------------------------------------+
| X   |▁▂▃▅▃▂▁~~~~ spettro + curva ~~~~|         ← compatta            |
| Y   +-----------------------------------+                            |
|     |   ①      ②.-.      ③       ④   ⑤ |     ← espansa: editor      |
|     |---'----'    '---.___...---------- |                            |
|     +-----------------------------------+                            |
|     ① LowShelf 80Hz +2.0dB Q0.7  ② Peak ...  ← valori numerici       |
| Out |▁▂▃▅▃▂▁~~~~~~~~~~~~~~~~~~~~~~~~~~~~|                            |
+---------------------------------------------------------------------+
```

- **L'intestazione** di ogni sezione dell'EQ (il nome) è sempre visibile. Il
  bypass generale dell'EQ non ha un controllo: resta solo come campo del JSON.
- **La riga compatta** mostra lo spettro dal vivo della sezione con la
  curva dell'EQ sopra, come linea sottile; in bypass la curva è tratteggiata o
  grigia.
- **Un clic sulla riga compatta** la espande e mostra l'editor completo,
  chiudendo l'eventuale altra sezione aperta. **Un clic sull'intestazione della
  sezione aperta** la richiude: **possono restare tutte chiuse**.
- Dentro la sezione espansa i clic sul canvas servono all'editor: non chiudono
  la sezione.
- Quali sezioni sono aperte è uno stato della vista e non va nei preset.

### 5.3 Editor EQ (sezione espansa)

- **Asse x** logaritmico, 20 Hz – 20 kHz, allineato all'asse in semitoni dei
  meter. Griglia a ottave etichettata in Hz e nota (C1, C2, …).
- **Asse y** in dB, da −24 a +18, con lo 0 marcato.
- **Sfondo**: lo spettro dal vivo della sezione, dopo l'EQ (gli stessi dati dei
  meter, §2).
- **Curva**: la risposta totale, più la risposta delle singole bande in
  trasparenza.
- **Nodi** ①–⑤:
  - trascinamento: x = freq, y = gain (per i cut, y non conta);
  - rotella: Q;
  - doppio clic: la banda torna al default;
  - Alt+clic: banda on/off;
  - clic destro (o menu sulla riga dei valori): tipo della banda (solo 1 e 5)
    e slope.
- **EQ free**: asse y da +12 a −∞ (−60). Clic: aggiunge un punto; trascinamento:
  lo sposta, senza scavalcare i vicini; doppio clic: lo elimina. Niente riga dei
  valori.
- **Riga dei valori** sotto il canvas: tipo, freq, gain, Q di ogni banda,
  modificabili anche da tastiera.
- Ogni modifica scrive il JSON nell'hidden `par` e lancia `input`/`change`,
  così passa per `paramStore` e arriva al worker come ogni altro parametro.

### 5.4 Copie collegate di merge e mix

- In fondo al tab ci sono una **copia del selettore di merge** (con ✎, che apre
  lo stesso editor di `custom-merge-edit.js`) e una **copia dello slider mix**.
- Le copie **non hanno l'attributo `par`**: altrimenti `$par()`, la raccolta dei
  preset e la lista dei parametri MIDI le vedrebbero due volte. Hanno invece
  `par-link="merge-mode"` / `par-link="merge-mix"`.
- Sincronizzazione nei due sensi tramite `paramStore`:
  - un `subscribe` aggiorna la copia quando cambia il parametro (che sia stato
    cambiato da UI, preset, motion o MIDI);
  - l'input sulla copia scrive il controllo originale (`$par(...).val(v)` +
    `input`/`change`).
- Il select copia deve ricevere le stesse `<option>` dell'originale, anche
  quando `customEdit` ripopola la lista (libreria + preset utente).

### 5.5 Parametri p1..p8 del merge

Sotto lo slider mix ci sono gli **8 cursori p1..p8** del merge in onda, con le
label decise dal codice del merge.

**Come funzionano oggi** (in `custom-merge-edit.js`):
- I valori stanno in `paramStore` come `merge.p1`..`merge.p8`, range 0..1,
  default 0.5, step 0.01, tacche a 0 / .25 / .5 / .75 / 1 (`PARAM_SPEC`). Non
  sono `[par]`.
- Entrano già nei preset `.s25` (tramite `paramStore.getAll()`) e sono già
  mappabili dal MIDI. Per questi cursori non serve nessun parametro nuovo.
- Le label le assegna `init` dello script (`cfg.paramNames.pN`). Il worker le
  risolve in `_resolveParamNames` (`custom-merge.js`) e le restituisce in
  `res.paramNames` a ogni messa in onda andata a buon fine: selezione dal menu,
  Try, OK, revert, ripristino da preset. Oggi però solo la modale le usa.

**Cosa aggiungiamo:**
- I cursori del tab **non hanno `par`**, e nemmeno `par-link`. Si sincronizzano
  con `paramStore` come le altre copie (§5.4):
  - un `subscribe` sui nomi `merge.pN` aggiorna il cursore;
  - un gesto sul cursore chiama `customEdit.setParam('pN', v)`, cioè lo stesso
    percorso del MIDI e della console, che manda il valore al worker e lo
    rispecchia nello store.
- **Le label**: `customEdit` tiene i `paramNames` del merge in onda e li
  espone in sola lettura, con `getParamNames()` e
  `onParamNamesChange(fn)`. Avvisa a ogni `res.ok` di `_apply`, e quando si
  torna al merge di default o il merge custom si spegne per un errore a runtime
  (in quel caso le label tornano `p1..p8`). Le label **non vanno in
  `paramStore`**, che finisce nel preset.
- La label mostra il nome dato dallo script; il tooltip dice sempre `pN`, perché
  è il nome della variabile negli script e del mapping MIDI. Accanto c'è il
  valore numerico.
- Si mostrano **sempre tutti e 8 i cursori**: uno script può usare `p3` senza
  rinominarlo, quindi un nome non assegnato non vuol dire un parametro
  inutilizzato.
- **Disposizione**: una griglia CSS con
  `grid-template-columns: repeat(auto-fill, minmax(<min>, 1fr))`. Le colonne
  diventano 4 quando il pannello è abbastanza largo e scendono a 2 quando è
  stretto, sempre in ordine di lettura (p1 p2 p3 p4 / p5 p6 p7 p8). In ogni cella
  la label sta sopra il cursore e il valore a destra. Una label lunga viene
  troncata con l'ellissi, e il nome intero si legge nel tooltip.
- Mentre la modale dell'editor è aperta il tab non è raggiungibile. Alla
  chiusura (OK o Not OK) i valori e le label del tab si riallineano tramite i
  `_publishParams()` e le notifiche dei `paramNames` che già avvengono.

### 5.6 Dati per gli spettri

Gli spettri delle tre righe vengono dagli stessi `drawData` dei meter. Se l'asse
o la risoluzione del canvas spectral sono diversi da quelli dei meter, si fa una
richiesta `graph-data-request` dedicata, con la propria dimensione, solo mentre
il tab è visibile.

## 6. Fuori dallo scope

- Situazione mobile: niente tab spectral. Gli EQ salvati nel preset vengono
  comunque applicati, perché la DOM caricata è la stessa.
- Mapping MIDI dei singoli parametri delle bande.
- Zero padding o altre correzioni della convoluzione circolare (§3.3).

## 7. File toccati (previsione)

- `common.js`: calcolo della curva EQ.
- `vocoder.js`: `inparams`, ricalcolo della curva su `set-status`,
  applicazione in `fillNextFrame`, `drawData` dopo l'EQ.
- `situations/desktop/view.html`: bottone del tab, subpanel spectral,
  rimozione di Transpose da effects.
- `view.js`: scorciatoia `s`, ciclo del Tab.
- `pad-view.js`: modalità `spectral`.
- Nuovi `spectral-view.js` (fisarmonica, editor, copie collegate) caricati da
  `app-shell.js`.
- `custom-merge-edit.js`: `getParamNames()` / `onParamNamesChange(fn)` per le label di p1..p8.
- `situations/desktop/style.less` + `.css`: stili del tab, con i colori dai
  token.
- `data/help/`: sezione di help sul tab, se ce n'è una per tab.
- `CLAUDE.md`: menzione del tab e dei nuovi parametri.
