Voglio provare una modifica molto impattante per cui per prima cosa committa tutto, poi prima di procedere dimmi cosa ne pensi.
Vorrei introdurre l'input audio.
Ognuno dei due canali X e Y può avere come sorgente un campione (com'è ora) o un ingresso audio.
L'ingresso audio prende i setting dell'audio del browser. Al canale X e/o Y potranno andare l'audio in left, il right o il mix dei due.
L'ingresso audio può essere fatto in due modalità: buffered o realtime.
Immaginiamo che l'utente selezioni l'input buffered sull'asse X.
In questo caso si crea un buffer ampio per contenere N secondi di audio mono (N parametrizzabile, ad esempio 60), questo buffer viene gestito come buffer circolare e puntato dalla posizione X del cursore. Quando X è a destra ogni volta che serve un frame viene preso quello più recente, quando X è a sinistra viene preso quello più vecchio.
Se invece l'utente sceglie la modalità runtime viene creato un buffer circolare delle dimensioni di uno o due frame e quando occorre un frame vengono presi i dati più freschi ma sempre allineati al frame (non deve essere troppo condizionato dal momento in cui avviene la richiesta).
Le porte audio in devono essere aperte solo se X o Y sfruttano l'audio in e devono essere rilasciate quando non c'è più necessità. 
Non ho ancora pensato a cosa disegnare nel pannelo centrale e in alto e a sinistra nel caso in cui una o entraimbi i campioni siano sostituiti da audio in, immaggino che bisognerà accettare alcuni compromessi per non appesantire troppo le performance.
Come si selezionano i sorgenti X e Y:
- i due pannelli .ile-input.x e .file-input.y andranno riscritti. Conterranno solamente la label "X Source" (o Y), il nome della sorgente (filename o "in [left|right|mix] [buffered|realtime]" e un tasto che invita ad aprire una modale. Il pannello continuerà a funzionare come area di arrivo di drag&drop di file campioni.
- La modale sarà completamente nuova. Permetterà di:
	- selezionare tra campioni e audio in
		- in caso di audio in di selezionare left, right o mix
		- in caso di audio in di selezionare anche buffered o realtime.
		- in caso di audio in buffered di selezionare la lunghezza del buffer in secondi.
	- in caso di campioni permetterà
		- prendere un campione random tra i campioni demo in libreria
		- selezionarne uno tra i campioni demo in libreria
		- selezionare un campione caricandolo da disco
		- selezionare un campione caricandolo da URL
		- selezionare un campione tramite drag&drop
- la modale deve essere autoesplicativa e in inglese
- deve essere possibile uscire dalla modale senza aver fatto nessuna operazione
