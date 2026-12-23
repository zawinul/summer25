# Gestione delle sorgenti X e Y — SPEC

Branch `wave-management`. Requisito originale: `starting-prompt.md`. Quanto detto per X vale anche per Y.

## Modello: Left e Right

- Ogni campione ha due soli valori, **Left** e **Right**, in campioni interi (nella UI: secondi dall'inizio del campione). Default: `0` e `len`, cioè campione intero.
- `Left > 0` / `Right < len`: taglio. `Left < 0` / `Right > len`: silenzio in testa / in coda.
- L'effetto è identico ad aver caricato un file che contiene solo quella sezione, silenzi compresi: posizione 0..1, velocità, loop e wrap ai bordi lavorano sulla lunghezza `Right - Left`. Il campione in memoria non viene toccato.
- Su uno stesso lato c'è un taglio *oppure* un silenzio. Per averli entrambi: prima freeze, poi add silence.
- Lunghezza minima della sezione: 50 ms (o l'intero campione, se più corto), sempre con almeno altrettanto campione vero all'interno.
- Nessun crossfade ai bordi del loop, come per un file.
- Con sorgente audio in i locatori non esistono e i relativi comandi sono disabilitati.

## Pannello Source

Un solo pannello nella colonna di sinistra, due righe: bottone `X` + nome, bottone `Y` + nome. Il bottone apre la modale. Ogni riga accetta il drop di un file. Restano le barre di drop del pad, `Shift+X/Y` (modale) e `Alt+X/Y` (campione a caso).

## Modale

Resta aperta dopo ogni azione, drop compreso, e si aggiorna. Ogni azione ha effetto immediato.

- **Forma d'onda** con i locatori L e R trascinabili. Il suono segue il drag; pad e scala della vista si aggiornano al rilascio. Vicino all'inizio o alla fine del campione il locatore si aggancia al bordo.
- **Campi numerici** Left e Right in secondi. Niente zoom, per ora.
- **listen** (toggle): suona la sezione fra Left e Right in loop alla velocità originale, senza vocoder né effetti. Un cursore arancione sulla forma d'onda segue il punto che si sente; un click dentro la sezione sposta lì l'ascolto (vicino a un locatore, invece, si afferra il locatore). Funziona anche in pausa e poi la ripristina; intanto la posizione sul pad resta ferma. Segue il volume, ma mai sopra 0 dB. Non entra nella registrazione. Riparte dall'inizio quando cambiano sorgente o locatori (al rilascio del drag). Si spegne chiudendo la modale, con play/pausa o passando ad audio in.
- **reset**: Left e Right ai default.
- **freeze**: applica fisicamente tagli e silenzi al campione in memoria, poi azzera i locatori. Attivo solo se sono stati modificati. Senza undo.
- **add silence**: secondi + testa / coda / entrambe. Si somma al silenzio già presente. Disabilitato sui lati tagliati.
- **Load…**: da disco, da URL, random, audio in realtime, audio in buffered (60 s proposti, canale left / right / mix), oppure un campione della libreria.
- **Y → X**, **X → Y**, **swap**: copiano la sola sorgente (campione, nome, Left e Right), non gain, EQ, transpose o velocità. Con audio in si copia la configurazione e il buffer riparte vuoto.
- **rec → X** (nella modale di Y: **rec → Y**): registrazione in mono. Disabilitato se è vuota o in corso.

Le operazioni che rimpiazzano il campione riportano Left e Right ai default; copia e swap li portano con sé.

## Mono

Un file con più canali diventa la **media dei canali**. Prima si usava solo il primo: i file stereo caricati d'ora in poi suonano diversi. I preset no, contengono già il campione mono.

## Preset

Campi opzionali `xrange` / `yrange`: `{ left, right }` in campioni, scritti solo se diversi dal default. Il campione è salvato per intero, anche le parti tagliate. Preset senza questi campi: campione intero. Su mobile nessuna UI nuova, ma i preset con locatori suonano correttamente.

## Verifica

1. Frame di analisi con Left/Right identici a quelli dello stesso campione dopo il freeze, a varie posizioni, ai bordi e con LFO fuori da 0..1.
2. Salvataggio e ricaricamento di un preset con locatori; caricamento di un preset vecchio.
3. Azioni della modale provate nel browser.
4. `npm run lint`.
