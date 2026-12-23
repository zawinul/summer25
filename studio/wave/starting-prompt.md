Vorrei provare ad ampliare le funzionalità e comtemporaneamente semplificare la UI.
Le modifiche riguardano la gestione delle sorgenti X e Y, se in questa richiesta parlerò per semplicità della sola sorgente X si intende che la stessa cosa va fatta anche per Y.
Creiamo un nuovo branch "wave-management".
Nella barra sinistra i due pannelli "X source" e "Y source" diventano un unico pannell "Source", all'interno ci sono due righe, nella prima riga un bottone "X" e il nome del campione X attuale, nella seconda idem per Y. Premendo il bottone si apre la modale.
Nella modale, che potrebbe essere anche un po' più grande se serve, vorrei visualizzare la forma d'onda corrente.
In oltre vorrei introdurre il concetto di locatori Left e Right.
Quando Left=0 e Right=1 (condizioni iniziali) il campione viene usato per intero, quando hanno valori tra 0 e 1 si intende che solo una sezione del file verrà utilizzata. In pratica sarà come aver aperto un file che contiene solo la sezione (con tutte le conseguenze sul looping e sui calcoli) ma senza modificare i campioni in memoria.  Inoltre mi piacerebbe poter introdurre degli spazi vuoti all'inizio e alla fine del campione, questo si potrebbe fare ammettendo Left<0 e Right>1. Anche in questo caso l'effetto dovrebbe essere lo stesso che caricare un file con i silenzi in testa e in coda ma senza modificare il campione in memoria.

Questo vuol dire cambiare l'algoritmo di lettura dei frame.
Vorrei che il posizionamento dei locatori Left e Right fosse possibile interattivamente sulla forma d'onda visualizzata.
Tutto questo sarà disabilitato se la sorgente è audio in.

Per quantoriguarda le interazioni avevo pensato ad un menù Action o qualcosa di simile.
Le action per X sarebbero:
- load from disk
- load from url
- random sample from lib
- realtime audio in
- buffered audio in (viene chiesta la lunghezza del buffer proponendo 60 secondi)
- Y -> X (copia il contenuto di Y in X, compresi locator e silenzi in testa e in coda)
- X -> Y (idem da X A Y)
- swap X Y (scambia X e Y, idem)
- record -> X (il file record convertito in mono viene copiato in X)
- add silence (viene chiesto se in testa o in coda o in entrambe e viene chiesto il numero di secondi)

Ogni operazione ha effetto immediato e causa i redraw necessari.
Le operazioni che rimpiazzano il campione resettano i locator ed eliminano i silenzi.
I drag & drop rimangono comunque attivi ed equivalgono a lettura da disco.
Nei file preset vengono salvati anche locator e silenzi.

Nel caso in cui i locator siano stati modificati o ci sono dei silenzi deve comparire anche un azione che consiste nel congelare questi setting, cioè modificare il campione in memoria per effettuare fisicamente tagli ed aggiunte. Dopo questa azione i locator e i silenzi vengono resettati.

Fammi un analisi critica di questo requisito, chiedi cosa non è chiaro.