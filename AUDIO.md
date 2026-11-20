# Audio: stato dell'arte

Stato del percorso audio e degli strumenti per diagnosticarlo. Non è un diario:
descrive come stanno le cose adesso.

## Da dove vengono i glitch

Il vincolo è **il buffer di uscita del dispositivo**, non il costo del DSP.

Di default il browser apre l'AudioContext sul percorso a bassa latenza: su
Android sono buffer da ~3 ms, che il sistema deve riempire senza mai mancare un
colpo. Ogni colpo mancato è un click. Il fenomeno non riguarda il vocoder: si
sente anche su una sinusoide nuda generata da un AudioWorklet
(v. `test-tone.html`).

Per questo su mobile l'AudioContext chiede **100 ms** di buffer
(`latencyHint: .1` in `initAudio`, `model.js`). È il valore trovato
all'ascolto: `'playback'` toglie i click ma chiede un buffer così grande che il
pad diventa inservibile.

**Il pavimento**: su Android il thread del worklet inciampa comunque ogni tanto,
anche con un `process()` che scrive solo una sinusoide. L'app non può suonare
meglio di così, e il metro di paragone per giudicarla è il caso 2 di
`test-tone.html`, non il silenzio assoluto.

Per il costo di calcolo, invece, c'è margine: sul desktop un frame costa ~3 ms
su 21 di budget, su un telefono di fascia media 7-14 ms con picchi a 20.

## Come viaggiano i frame

Un frame è `fftSize` campioni (4096) di audio risintetizzato. Il giro, per ogni
frame:

1. **worklet** (`vocoder-osc.worklet.js`): uno dei suoi `overlap` (4) buffer di
   overlap-add arriva a fine e chiede un frame nuovo (`askForANewFrame`). Con
   `fftSize` 4096 e `overlap` 4 succede ogni hop, cioè ogni 1024 campioni:
   ~47 volte al secondo a 48 kHz.
2. **main thread** (`model.js`, `onOscillatorMessage`): rimbalza la richiesta al
   worker.
3. **worker** (`vocoder.js`): analizza le due wave nel punto corrente, fa il
   merge, risintetizza e rispedisce il frame. Le richieste sono contate
   (`pending`, tetto `MAX_PENDING` = 6): un rallentamento si recupera invece di
   restare un debito permanente.
4. **main thread**: rimbalza il frame al worklet, e a rimorchio chiede al worker
   i dati dei meter (solo sulla situazione desktop: su mobile i canvas dei meter
   sono `display:none`).
5. **worklet**: il frame entra in coda.

**La coda** (`frameQueue`) è un jitter buffer: a ogni wrap si consuma la testa e
si chiede un frame nuovo. Tiene `frameQueueTarget` frame di scorta (3, ~64 ms a
48 kHz), con tetto `target + workerMaxPending` = 9 — deve poter contenere un
grappolo intero di frame nel caso il worker ne consegni diversi di fila.

Se al wrap la coda è vuota, il worklet **ripete l'ultimo frame**. Questo è il
guasto da riconoscere, e ha due firme sonore diverse:

- succede **a tratti** → click (discontinuità fra un frame e il successivo);
- succede **sempre** → suono con lo spettro immobile, e nessun rumore: ripetere
  lo stesso frame è liscio. Un suono fermo che non "glitcha" non vuol dire che
  tutto vada bene.

`workerMaxPending` nel worklet duplica `MAX_PENDING` del worker: è una delle
costanti condivise fra contesti che non possono importarsi. Se cambia una, va
cambiata l'altra.

## Dispositivi di ingresso e uscita

Il bottone **Audio** (`audio-devices.js`, solo desktop) sceglie ingresso e
uscita della pagina. Ogni scheda tiene la sua scelta in `sessionStorage`; la
stessa scelta va in `localStorage` (`summer25-audio-devices`), da cui parte una
scheda nuova. Non finisce nei preset: gli id valgono per macchina, browser e
origin.

- **Ingresso**: `audio-in.js` lo apre con `deviceId: { exact }`. Con `ideal` il
  browser si teneva il default. Se il dispositivo non c'e' piu' apre il default.
  Il cambio a sorgente aperta chiude e riapre lo stream: il buffer del worker
  resta, l'orologio si riallinea.
- **Uscita**: `audioContext.setSinkId()`, all'avvio e a ogni cambio. Firefox non
  ce l'ha e la riga non compare. Dispositivo sparito: resta il default.
- I nomi e l'elenco delle uscite arrivano solo col permesso del microfono: la
  modale lo chiede all'apertura.

Il buffer di uscita cambia col dispositivo, quindi dopo un cambio i valori del
pannello debug vanno riletti. Ingresso e uscita su schede diverse hanno clock
separati: se `in_resync` cresce in una sessione lunga, guardare prima li'.

## Il pannello debug

Si apre con `?debug`, si aggiorna una volta al secondo (sul messaggio `monitor`
del worklet) e anche a dito staccato dal pad. Prefissi: `o.` oscillatore,
`i.` ingressi del worker, `w.` worklet, `m.` worker, `a.` uscita audio.

| riga | cosa dice |
|---|---|
| `o.pos`, `o.lfo` | posizione dell'oscillatore e contributo dell'LFO. `o.lfo` a `NaN` avvelena l'analisi: finisce in una `Int32Array` dove `NaN` diventa 0, e il suono resta spettralmente fermo senza errori in console |
| `i.target`, `i.dragging` | bersaglio e stato di drag come li vede il worker: se il dito si muove e questi no, il problema è a monte del worker |
| `w.wraps_s` | frame che l'oscillatore consuma in un secondo (~47 a 48 kHz). È il metro di tutti gli altri |
| `w.received_s` | frame arrivati al worklet in un secondo. Deve stare a `wraps_s` |
| `w.starved_s` | wrap in cui la coda era vuota. Zero è l'unico valore sano |
| `w.dropped_s` | frame buttati perché la coda era piena. Se sale, il tetto è troppo basso per il grappolo che arriva |
| `w.queued` | riempimento attuale della coda, ~`frameQueueTarget` |
| `w.ms_s`, `w.call_max_ms` | tempo in `process()` nell'ultimo secondo e chiamata più lenta. Sopra il render quantum (~2,7 ms) è un click |
| `w.burst` | render quantum consecutivi nello stesso millisecondo: alto = il thread audio renderizza a scatti |
| `m.delivered_s` | frame consegnati dal worker in un secondo. Deve stare a `wraps_s` |
| `m.frame_ms_s` | ms di lavoro del worker nell'ultimo secondo (su 1000 disponibili) |
| `m.frame_max_ms` vs `m.budget_ms` | costo del frame peggiore contro il tempo disponibile (un hop). Vicini = il worker è al limite |
| `m.waves` | lunghezza delle due wave caricate. `0 0` = il worker produce zeri, cioè silenzio a costo quasi nullo |
| `m.in_resync` | per x e y, riallineamenti dell'orologio di lettura di un ingresso audio (buffered o realtime) da inizio sessione (`-` se quella sorgente non lo è). L'orologio avanza di un hop esatto a frame, non con l'arrivo dei blocchi d'ingresso; salta solo se supera i dati arrivati o resta troppo indietro. Qualche salto all'avvio e dopo una pausa è normale (un click ciascuno); se cresce di continuo i frame non vanno a ritmo con l'ingresso |
| `m.merge_max_ms` | la chiamata a `customMerge.doIt()` più lenta del secondo |
| `a.base_ms`, `a.output_ms` | buffer interno del contesto e latenza di uscita |
| `a.frames_per_buffer` | frame del vocoder che stanno in un buffer di uscita |
| `a.underruns`, `a.underrun_s` | underrun contati **dal dispositivo** (`playbackStats`). Se crescono, il vuoto si crea sotto l'applicazione |

**I due bypass** del pannello, da usare prima di qualunque ipotesi:

- **`audio off`** — il worklet emette due sinusoidi (220 e 330 Hz, una per
  canale) e salta overlap-add, effetto e delay. Se i click restano, non vengono
  dalla nostra pipeline.
- **`new frames off`** — il worker non viene più interpellato e l'overlap-add
  continua sull'ultimo frame. Isola il percorso dei frame da quello audio.

## `test-tone.html`

Pagina indipendente: nessun worker, nessun frame, nessun canvas, solo un tono
continuo. Quattro combinazioni — sinusoide da AudioWorklet o da `OscillatorNode`
nativo, con buffer di default o grande (`latencyHint: 'playback'`) — più
`baseLatency`, gli underrun del dispositivo e la pausa massima fra due
`process()`.

Come si legge:

- nativo pulito, worklet sporco → è il percorso AudioWorklet del browser;
- entrambi sporchi col buffer piccolo e puliti con quello grande → è il buffer;
- sporchi anche col buffer grande → è il sistema audio del dispositivo (cuffie
  bluetooth, risparmio energetico, altre app sul percorso a bassa latenza).

## Parametri URL

Letti in `app-shell.js` (`boot`) tranne dove indicato.

| parametro | effetto |
|---|---|
| `view=desktop\|mobile` | forza la situazione invece di indovinarla da `pointer: coarse` e dalla larghezza del viewport |
| `preset=<nome>` | carica un preset all'avvio (`view.js`). È il campo `name` di `data/presets/list.json`, **non** il nome del file: un nome sbagliato ora lo dice in console |
| `autoplay` | fa partire l'audio dopo il caricamento del preset (`view.js`); richiede `preset` |
| `debug` | mostra il pannello debug (`view.js`) |
| `latency=<secondi>\|playback\|interactive` | `latencyHint` dell'AudioContext. Il default dell'app è 100 ms su mobile e quello del dispositivo su desktop. `interactive` torna al percorso a bassa latenza (click su mobile), `playback` chiede il buffer più grande possibile (niente click, pad inservibile) |
| `queue=<n>` | frame di scorta nella coda del worklet (default 3, limitato a 2-12). Ogni frame è un hop di latenza in più fra pad e suono (~21 ms) e un frame in più di tolleranza sui ritardi del worker |
| `fftsize=<n>` | dimensione della FFT per esperimenti (default 8192; potenza di 2 fra 256 e 32768, altrimenti ignorato). Vale per tutta la sessione: per cambiarla si ricarica la pagina. La finestra di analisi aggiunge `fftSize` campioni di latenza (186 ms a 8192 e 44,1 kHz) e ogni hop è `fftSize/4` |
| `noeffect` | esclude del tutto `customEffect`: niente scriptlet compilati sul thread audio, pan cablato al suo posto |
| `nomerge` | esclude del tutto `customMerge.doIt()`: crossfade cablato al suo posto |
| `norecord` | disattiva il modulo di registrazione e il suo worklet. Implicito nella situazione mobile |
| `nomidi` | esclude il MIDI per la sessione: niente `requestMIDIAccess` (quindi niente prompt di permesso ne' porta occupata), bottone MIDI nascosto, `useMidi` dei preset ignorato; il modo salvato non cambia. Gli script vedono `midi` vuoto. Implicito nella situazione mobile (v. `MIDI.md`) |

`noeffect` e `nomerge` servono a isolare il costo degli scriptlet utente, che
girano rispettivamente sul thread audio (a ogni blocco) e nel worker (a ogni
frame): sono i due punti dove il codice dell'utente può sforare il budget.
