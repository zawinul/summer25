# Scricchiolii audio su mobile — log di debug e prossimi passi

Nota per sessioni future: questa sessione ha inseguito uno scricchiolio
udibile solo su telefono (non riproducibile via devtools desktop), comparso
dopo l'introduzione di custom-merge/custom-effect. Sono stati corretti
diversi bug reali lungo il percorso, **nessuno dei quali ha risolto il
sintomo**. La sessione si chiude con una strategia diversa (bisect manuale
sulla storia git, con test puntuali sul telefono a ogni passo) da eseguire
in una sessione futura. Questo file è la mappa per ripartire senza dover
ricostruire tutto da capo.

## Sintomo

Scricchiolii/crackle sull'audio in uscita, solo su telefono, assenti (o
comunque non notati) prima di introdurre custom-merge e custom-effect.
Osservazione aggiuntiva dell'utente: passando da un preset all'altro più
volte di seguito il problema **peggiora**, come se qualcosa non venisse
ripulito bene fra un preset e l'altro.

## Cosa e' stato corretto in questa sessione (confermato, ma non risolutivo)

Ognuna di queste e' una correzione reale, verificata (lint, test Node
mirati dove possibile, o lettura attenta del codice), e vale la pena
tenerla indipendentemente dall'esito del bisect. Nessuna pero' ha fatto
sparire lo scricchiolio.

1. **Bug di rientranza nel worker** (`vocoder.js`) — il guard che doveva
   impedire `processAndSendLoop()` sovrapposti controllava la variabile
   sbagliata (`computing`, mai assegnata, invece di `processing`), quindi
   non bloccava mai nulla. Un `new-frame-request` che arrivava mentre un
   loop precedente era ancora attivo apriva un secondo loop concorrente
   sullo stesso stato condiviso (`inparams`, `outparams`, `outBuffer`).
   Unificato in un solo flag, guard sincrono prima di ogni `await`.

2. **Delay stereo mai azzerato cambiando preset** (`model.js`) —
   `restoreBytes()` mandava `{type:'set-status', data:{clearDelay:true}}`
   al **worker**, ma il delay stereo vive nel **worklet**
   (`stereo-delay.js`, usato da `vocoder-osc.worklet.js`), che ascolta su
   un canale diverso e capisce solo `{type:'set', clearDelay:true}`. La
   coda del preset precedente restava quindi a circolare mescolata col
   nuovo preset — probabile causa diretta del "peggiora a ogni cambio
   preset". Aggiunta `clearVocoderDelay()` che manda il messaggio giusto
   al port giusto.

3. **Migliaia di oggetti allocati a ogni frame nel merge custom**
   (`custom-merge.js`) — sia il crossfade di default sia **tutti** i
   preset di merge costruivano `out.push({f,a})` per ~2×nbands (~4096)
   oggetti nuovi ogni frame di analisi, per tutta la sessione (il merge e'
   sempre in onda). Cambiato il contratto: `process` ora chiama `emit(f,
   a)` che scrive in un pool di oggetti riusato, invece di ritornare un
   array nuovo. Confermato via il monitor aggiunto: **`m.max_time_acc`
   passava da ~140ms/s a 0 disattivando il merge con `?nomerge`** — quindi
   il costo era reale, solo che eliminarlo non ha risolto lo scricchiolio
   (vedi sotto, il tempo totale resta comunque ben sotto il budget).

4. **`performance` e `setInterval` non garantiti in
   `AudioWorkletGlobalScope`** (`vocoder-osc.worklet.js`) — non fanno
   parte dello spec del worklet (mancano su alcuni browser/webview
   mobile), causavano crash immediati ("X is not defined") appena
   aggiunta la strumentazione. Sostituiti con `Date.now()` (sempre
   disponibile) e un trigger "una volta al secondo" basato sul conteggio
   campioni invece che su un timer.

5. **Situazione mobile: calcoli/paint sprecati** (`model.js`, `animate.js`)
   — i meter dello spettro (`.meters`, classe `no-fullscreen`,
   `display:none` su mobile) venivano comunque calcolati e disegnati ogni
   frame; il loop `requestAnimationFrame` di `animate.js` mandava
   `req-spectral-data` al worker continuamente, sempre, per un valore
   (`spectralData` in `model.js`) **mai letto da nessuna parte nel
   codice** — lavoro morto anche su desktop. Entrambi disattivati su
   mobile (`window.APP_SITUATION == 'mobile'`).

6. **`custom-effect.js` ristrutturato per blocco invece che per campione**
   — `process()` veniva compilato ed eseguito con un attraversamento del
   confine worklet→custom-effect per ogni singolo campione (decine di
   migliaia di volte al secondo). Ristrutturato perche' il ciclo per
   campione sia generato **dentro** la stessa `new Function` (contratto
   cambiato da `return [left, right]` ad assegnare `left`/`right`), cosi'
   il worklet chiama `customEffect.processBlock()` una volta per render
   quantum (~128 campioni) invece che una volta per campione.

Preset di libreria riscritti di conseguenza: `data/presets/effect-presets.json`
(7 preset), `data/presets/sample-custom.txt` (7 preset di merge), oltre a
help in-app e documenti di default nei rispettivi `*-edit.js`.

## Infrastruttura diagnostica aggiunta (resta nel codice, utile ora)

### Pannello debug (`debug-monitor`, attivabile da UI)

`pad-view.js:debugStatus()` mostra in testa, prima delle righe `i.*`/`o.*`
gia' esistenti:

| campo | cosa misura | budget di riferimento |
|---|---|---|
| `w.time_acc` / `w.max_time_acc` | somma/picco per **secondo** del tempo in `process()` nel worklet | — (vedi sotto perche' non basta) |
| `w.osc_time_acc` | quota di `w.time_acc` nel ciclo overlap-add dell'oscillatore | |
| `w.effect_time_acc` | quota nello scriptlet dell'effetto (o pan cablato con `?noeffect`) | |
| `w.delay_time_acc` | quota nel delay stereo (`doDelay`, gira sempre anche a mix 0) | |
| `w.call_max_ms` | **singola** `process()` piu' lenta vista nel secondo | ~2.7ms a 48kHz / ~2.9ms a 44.1kHz (128 campioni) |
| `m.time_acc` / `m.max_time_acc` | somma/picco per secondo di `customMerge.doIt()` nel worker | — |
| `m.call_max_ms` | singolo `doIt()` piu' lento visto nel secondo | ~21ms a 48kHz / ~23ms a 44.1kHz (hopSize/sampleRate, fftSize 4096 overlap 4) |
| `m.heap_mb` | heap del worker (`performance.memory.usedJSHeapSize`) | `n/d` se il browser non espone `performance.memory` (Chrome/Blink only) |
| `m.gc_drops` | quante volte l'heap e' *calato* fra due letture consecutive | indizio indiretto di GC - non esiste un evento diretto |

**Importante**: `*_time_acc`/`max_time_acc` sono somme/picchi per l'intero
secondo. Un secondo puo' sommare poco ed **contenere comunque una singola
chiamata che ha sforato il budget** e prodotto un click udibile, senza che
l'aggregato lo mostri. `call_max_ms` e' la metrica che risponde davvero
alla domanda "abbiamo sforato?". Ultimo dato misurato con tutti i fix sopra
applicati (senza `?noeffect`/`?nomerge`): `effect≈2ms/s`, `osc≈8ms/s`,
`delay≈9ms/s`, `time_acc≈22ms/s` medio, `max_time_acc≈47ms/s` di picco —
`call_max_ms` non ancora osservato con quest'ultima versione della
strumentazione. Lo scricchiolio persisteva a questi livelli, ben sotto il
budget aggregato: **non e' (solo) un problema di CPU media**, o il
`call_max_ms` sfora anche con numeri aggregati bassi, o la causa e'
altrove (scheduling di sistema, altro processo sul device, thermal
throttling, ecc.).

### Flag diagnostici `?noeffect` / `?nomerge`

Letti una volta in `app-shell.js` (`window.APP_NO_EFFECT`/`APP_NO_MERGE`),
passati a `model.js` che li inoltra nei messaggi `init` a worker/worklet.
Con il flag attivo:
- si salta `customEffectEdit.applyDefault()`/`customEdit.applyDefault()` al
  bootstrap (niente viene mai compilato)
- il worklet/worker **non chiamano proprio** `customEffect.processBlock()`
  / `customMerge.doIt()` nel loro hot path, sostituiti da un pan/crossfade
  cablato a mano
- i messaggi di setup (`custom-effect*`/`custom-merge*`) vengono ignorati
  anche se la UI viene toccata per errore durante il test

Test fatti: `?nomerge` da solo → `m.max_time_acc` crolla a 0 (conferma che
il costo era reale) ma lo scricchiolio resta. `?noeffect` da solo →
`w.effect_time_acc` restava comunque basso anche **senza** il flag (~2ms/s),
quindi il flag non ha mostrato una differenza netta — coerente col fatto
che l'effetto non era il grosso del tempo nemmeno prima.
**Non ancora testato**: `?noeffect&nomerge` insieme.

## Prossima strategia concordata: bisect manuale sul telefono

Instrumentare e ragionare sul codice attuale non ha isolato la causa.
Prossimo passo: risalire la storia git fino a un commit sicuramente pulito
su mobile, poi riapplicare i delta uno alla volta con un test puntuale sul
telefono a ogni passo (non fidarsi del desktop — errore fatto in passato
in questo stesso progetto).

Il branch ha solo **33 commit**, quindi anche un bisect manuale (il test e'
"ascolta sul telefono", non automatizzabile con `git bisect run`) costa al
massimo ~5 checkout per una ricerca binaria completa sull'intera storia.

Due punti di partenza naturali, coerenti col racconto originale ("prima di
custom merge e custom effect non c'era il problema"):

```
9e156cf  "custom-merge"           <- custom-merge.js compare qui per la prima volta
9e156cf^ = 322440d  "recorder"    <- ultimo commit PRIMA di qualunque script custom

30e5870  "save"                   <- custom-effect.js compare qui per la prima volta
30e5870^ = 0ef7bcb  "prima del nuovo code editor"
```

Protocollo suggerito:
1. `git checkout 322440d` (o un commit ancora precedente se si vuole
   allargare la finestra), servire su HTTPS/localhost (vincolo
   AudioWorklet, v. CLAUDE.md), test sul telefono. Se pulito, e' la
   baseline confermata.
2. `git checkout 9e156cf` (merge custom introdotto, effect ancora no):
   testare se lo scricchiolio compare gia' solo col merge.
3. `git checkout 30e5870` (anche l'effetto introdotto): testare se
   compare/peggiora.
4. Se il salto fra (1) e (2)/(3) e' netto, il problema e' li' e si puo'
   guardare il diff esatto invece di ipotizzare. Se invece compare piu'
   avanti nella storia (fra `54c08a0` "spectre proc editor" e HEAD, dove
   c'e' il grosso del refactoring model/view + param-store + mobile
   layout), bisecare quella fascia (18 commit, ~4-5 checkout).
5. Una volta isolato il commit, riapplicare i fix di questa sessione sopra
   elencati sulla baseline buona, uno alla volta, ritestando sul telefono
   ad ogni passo — non tutti insieme come fatto in questa sessione.

Avvertenze pratiche:
- `data/presets/`, `data/waves/`, `ir/`, `old/` sono gitignored ma
  necessari a runtime: **non vengono toccati dal checkout** (sono
  untracked), quindi restano quelli attuali. Attenzione pero' a formati di
  preset piu' recenti (es. `.s25` con `effect`/`merge` incorporati, v.
  `restoreDataV2`) che un commit vecchio potrebbe non capire — per i test
  sui commit vecchi usare un preset semplice o le wave demo, non un
  preset salvato con la versione attuale, per non leggere un falso
  negativo dovuto al formato e non al bug vero.
- La strumentazione attuale (`w.*`/`m.*`, `?noeffect`/`?nomerge`) e'
  scritta per la struttura **attuale** del codice (`custom-effect.js`,
  `vocoder-osc.worklet.js` con `processBlock`, ecc.) e non esiste nei
  commit vecchi. Non ha senso portarla di peso: sui commit vecchi basta
  una versione minima (tempo totale + tempo della singola chiamata piu'
  lenta nel secondo, sul loop caldo che esiste in quella versione) giusto
  per confermare "qui non sforo mai".
- Annotare da qualche parte (anche solo in questo file) modello di
  telefono, browser e versione usati per i test: un problema di questo
  tipo puo' dipendere molto da hardware/thermal throttling specifici, e
  sapere su cosa si e' testato aiuta a capire se un giorno il sintomo
  sparisce "da solo" perche' e' cambiato il device di prova.

## Checklist per la sessione che riprende

- [ ] Testare `?noeffect&nomerge` insieme sulla versione attuale (non ancora
      fatto) — se scricchiola ancora anche cosi', conferma che la causa e'
      fuori da custom-merge/custom-effect anche nella loro interazione.
- [ ] Eseguire il bisect come sopra, annotando risultato di ogni checkout.
- [ ] Una volta isolato il commit "cattivo", guardare il diff esatto prima
      di ipotizzare — probabilmente bastera' quello a spiegare la causa.
- [ ] Riapplicare i 6 fix di questa sessione sulla baseline buona trovata,
      uno alla volta, con test sul telefono ad ogni passo.
