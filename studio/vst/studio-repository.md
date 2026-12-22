# Summer25 Player — stesso progetto del web o progetto indipendente?

Stato: **studio teorico**, nessuna modifica al progetto web. Data: 2026-12-21.
Riferimento: `studio/vst/spec-vst-player.md`.

---

## 0. Sintesi

Raccomandazione: **progetto indipendente**, con il progetto web agganciato come
**git submodule**. Il commit a cui punta il submodule è la "baseline" del web con
cui il VST è allineato. Un file nel progetto VST elenca i file del web che fanno
parte del **contratto** (§2). Uno script confronta quei file fra la baseline e
l'ultimo commit del web e dice cosa è cambiato, così l'impatto si valuta prima di
spostare la baseline.

Il motivo principale: la dipendenza è **a senso unico** (il VST consuma il
formato, il web non sa che il VST esiste). Il vantaggio principale del progetto
unico, cioè cambiare web e VST nello stesso commit, conta solo se le modifiche del
web si fanno pensando al VST, e in un laboratorio succede di rado. Il progetto
unico ha invece un costo concreto: il deploy del web pubblica tutta la cartella
(§1).

Il meccanismo di rilevamento degli impatti è **lo stesso** in entrambe le
alternative (§3). Cambiano solo dove sta la baseline e quando scatta l'allarme.

---

## 1. Fatti che pesano sulla scelta

- **Toolchain diverse.** Il web è JS vanilla senza build né package manager
  (`package.json` serve solo a ESLint). Il VST è C++ con CMake, MSVC e JUCE 8: build
  di centinaia di MB, cartelle generate, dipendenze scaricate.
- **Il deploy pubblica la cartella intera.** `cmd/aws-sync.bat` fa
  `aws s3 sync .` escludendo solo `.git/`, `old/`, `.vscode/`, `jump/`, `.claude/`
  e `CLAUDE.md`. Un sorgente VST dentro il progetto finirebbe su S3, build compresa,
  a meno di aggiungere un `--exclude`. Lo stesso vale oggi per `studio/`.
- **I dati non sono versionati.** `data/presets/` e `ir/` sono in `.gitignore`. Il
  VST li legge comunque dal filesystem, qualunque sia la scelta. Ma dentro
  `data/presets/` ci sono anche `merge-presets.yaml` ed `effect-presets.yaml`, cioè
  il **sorgente degli script di libreria** che il VST porta in C++. Oggi una loro
  modifica non lascia traccia in git: nessun diff la può rilevare (§4, P2).
- **Questa copia di lavoro non è un repository git** (`C:\prove\phvocoder` non ha
  `.git`). `CLAUDE.md` parla di `master` e del branch `custom-effect`, quindi il
  repository esiste altrove. Il submodule richiede un repository raggiungibile,
  locale o remoto.

---

## 2. Il contratto: cosa nel web può cambiare il significato di un `.s25`

Il formato non è solo l'header e i campioni. Il VST riproduce anche la logica che
dà significato ai valori. Questi sono i file del web da tenere sotto osservazione:

| Area | File web | Cosa conta per il VST | Effetto di una modifica |
|---|---|---|---|
| Contenitore | `model.js` (`saveBytes`, `restoreBytes`, serializzazione dell'header) | magic, header JSON/YAML, `version`, ordine dei campioni | il VST non legge più il file, o lo legge male |
| Migrazioni | `model.js` `restoreDataV2` | `migrateLinSpeed`, default di `gain*`/`eq*`, ripieghi | un preset vecchio suona diverso nel web e nel VST |
| Parametri | `situations/desktop/view.html` (attributi `par`, `min/max/step`) | nomi, range, default; il nome `par` è l'**ID del parametro host** | un rename rompe le automazioni salvate nei progetti DAW |
| Rescale | `model.js` `mixFromSlider`; `pad-model.js` `updateEffectsParams`, `update`, `midiTarget` | curve dei cursori, soglia `revsend`, semantica `dragging` | stesso valore nel preset, suono diverso |
| DSP | `common.js`, `vocoder.js`, `vocoder-osc.worklet.js`, `stereo-delay.js`, `reverb.js`, `fft.js` | analisi/resintesi, motion/LFO, EQ, overlap-add, delay, gain del riverbero | differenza udibile, nessun errore |
| Script | `custom-merge.js`, `custom-effect.js`, `contour-key.js` | contratti `emit`, `process`, `left/right`, `rnd`, `contour` | gli script portati in C++ non sono più equivalenti |
| Script di libreria | `data/presets/merge-presets.yaml`, `data/presets/effect-presets.yaml` | sorgente e hash degli script portati | l'hash non corrisponde, il VST ripiega su `mix`/neutro |
| Riverbero | `rev-ir-lr.json` (root e `ir/`, possono divergere) | nomi degli IR per `revtype` | IR non trovato, wet = 0 |
| Costanti | `fftSize`, `overlap` in `model.js` e copie nei worklet | dimensioni del frame | tutto diverso |

Non ogni modifica di questi file cambia il significato del `.s25`: la maggior parte
sono refactoring. Per questo serve un passo umano di valutazione, e lo strumento
deve solo **restringere** i file da guardare.

---

## 3. Meccanismo di rilevamento degli impatti (uguale per A e B)

Tre pezzi, tutti dalla parte del VST:

1. **`web-contract.txt`**: la lista dei path di §2, uno per riga, con un commento
   sulla funzione che interessa.
2. **Baseline**: il commit del web con cui il VST è allineato.
3. **`check-web`**: uno script che esegue
   `git diff --stat <baseline>..<ultimo commit web> -- <path del contratto>` e
   stampa i file cambiati. Se la lista è vuota, si può spostare la baseline senza
   altro. Se no: si leggono quei diff, si decide se il VST va adattato, poi si
   sposta la baseline e si annota la decisione nel commit.

Più una protezione a runtime, già prevista dalla spec: il VST rifiuta, con un
avviso, un `.s25` con `version` maggiore dell'ultima che conosce.

Lo script si esegue a mano e anche in automatico a ogni configure di CMake, che
stampa un avviso senza bloccare la build. Così ogni build del VST ricorda se il web
è andato avanti.

---

## 4. Le due alternative

### A — Progetto unico (cartella `vst/` nel repository web)

- La baseline è un tag o un file `vst/web-baseline` con un hash dello stesso
  repository.
- **Pro**
  - L'allarme può scattare **nel momento** della modifica del web: un hook
    pre-commit che avvisa quando un commit tocca un file del contratto.
  - Una modifica del formato fatta per il VST (per esempio quelle di §10 della
    spec: `sampleRate`, FLAC, hash degli script) si fa in un solo commit, web e
    VST insieme.
  - Una sessione di Claude Code vede entrambi i lati. Un'istruzione in `CLAUDE.md`
    ("se tocchi un file di `vst/web-contract.txt`, segnala l'impatto sul VST")
    copre anche le modifiche fatte da un agente.
- **Contro**
  - Il deploy pubblica tutto ciò che non è escluso (§1): serve
    `--exclude "vst/*"` in ogni script di sync. Dimenticarlo una volta significa
    pubblicare sorgenti e build.
  - Il `CLAUDE.md` del web dice "nessun build system": va riscritto in due
    sezioni, e ogni sessione sul web carica anche il contesto del VST.
  - `.gitignore`, `eslint.config.mjs` e `.gitattributes` vanno estesi per il C++.
  - Storia e branch mescolati: il lavoro sul web (oggi `custom-effect`) e quello
    sul VST si intrecciano, e un rilascio del VST non coincide con uno stato
    pulito del web.
  - JUCE come submodule o via `FetchContent` dentro il repository web.

### B — Progetto indipendente, web come git submodule (raccomandata)

- La baseline è **il commit del submodule**, che git registra già. Per allineare:
  `git submodule update --remote`, `check-web` fra il commit vecchio e quello
  nuovo, valutazione, commit del submodule spostato insieme agli eventuali
  adattamenti.
- **Pro**
  - Toolchain, `CLAUDE.md`, branch e rilasci separati; il progetto web resta
    com'è, deploy compreso.
  - Il sorgente web alla baseline è sempre disponibile in `web/` per il porting e
    per le registrazioni di riferimento (§8 della spec), senza dipendere da com'è
    la copia di lavoro del web in quel momento.
  - Licenza separata: se un giorno il VST si vende (D4 della spec), il progetto è
    già isolato.
- **Contro**
  - L'allarme scatta solo quando si lavora sul VST: il web può cambiare il
    contratto per mesi senza che nessuno se ne accorga. Il controllo a ogni
    configure di CMake lo limita, ma non lo elimina.
  - Una modifica del formato voluta dal VST richiede due commit in due
    repository, nell'ordine giusto: prima il web, poi il VST che sposta il
    submodule.
  - Il submodule ha i suoi attriti noti: clone con `--recurse-submodules`, stato
    "detached HEAD" dentro `web/`.
  - I dati (`data/presets/`, `ir/`) restano fuori da git: il VST li legge da un
    path configurabile, per esempio la copia di lavoro del web.

### Confronto

| Criterio | A — progetto unico | B — indipendente + submodule |
|---|---|---|
| Quando si scopre un impatto | al commit del web (con hook) | alla build successiva del VST |
| Modifica del formato voluta dal VST | un commit | due commit, in ordine |
| Rischio sul deploy del web | reale, da gestire con un exclude | nessuno |
| Separazione di toolchain e contesto | no | sì |
| Baseline | file o tag da mantenere | commit del submodule, gestito da git |
| Costo di avvio | basso | basso (un `git submodule add`) |

---

## 5. Raccomandazione e condizioni

**B**, a queste condizioni:

1. Il progetto web diventa raggiungibile come repository: quello originale, non
   questa copia senza `.git`.
2. `web-contract.txt` e `check-web` esistono dal primo giorno, con il controllo
   nel configure di CMake.
3. Due proposte dalla parte del web, piccole e utili anche senza VST (da decidere,
   non le applico):
   - **P1** — regola: si incrementa `version` nell'header del `.s25` quando cambia
     il significato di un campo, non solo la sintassi. Dà al VST un controllo a
     runtime che non dipende da git.
   - **P2** — versionare `merge-presets.yaml` ed `effect-presets.yaml`, per esempio
     spostandoli fuori da `data/presets/`, che è in `.gitignore`. Senza questo, la
     parte del contratto più esposta agli impatti, cioè il sorgente degli script
     portati, è invisibile a `check-web`.

**Quando preferire A**: se prevedi di fare presto le modifiche al formato di §10
della spec, o in generale di cambiare il web soprattutto *per* il VST. In quella
fase il commit unico vale più della separazione. Si può anche partire con A e
passare a B dopo, con `git subtree split` per estrarre `vst/` con la sua storia.
Il passaggio inverso, da B ad A, è altrettanto possibile ma meno pulito.
