Vorrei generare un diagramma (ad esempio in SVG ma non necessariamente) che mostri il flusso audio dell'applicazione.
Questo diagramma potrebbe andare a finire in una videata dell'applicazione o ad esempio in un help online o in un powerpoint.
Il flusso descritto graficamente potrebbe essere:
- due box "sample X" e "sample Y" con all'interno due forme d'onda stilizzate
- due frecce cursor X e cursor Y che indicano un punto all'interno del campione X/Y
- due box "spectrum X" e "spectrum Y" con all'interno due spettri stilizzati
- tra i sample e gli spettri un percorso con all'interno un pallino (operatore) e la dicitura "ph vocoder analisys"
- all'uscita di spectrum X un box contenente "gain X", "transpose X", "equ X" (o tre box separati, dipende dall'estetica). Idem per Y
- i due risultanti convergono in un pallino (operatore) "merge" che porta ad un box "merged spectrum" con all'interno uno spettro stilizzato.
- all'uscita di merged spectrum X un box contenente "gain M", "transpose M", "equ M" (o tre box separati, come sopra). 
- all'uscita un pallino (operatore) con la dicitura "ph vocoder resynthesis" che porta ad un box "merged audio" contenente una forma d'onda stilizzata
- in uscita un box "custom effect" da cui escono left e right
- left e right di custom effect vanno in "stereo delay" che esce con left e right
- left e right di stereo delay vanno in "reverb" che esce con left e right
- left e right di stereo delay vanno in "output" e in "record"

Non so bene come tutto questo possa rientrare in uno schema capibile e gradevole all'occhio. Fammi delle proposte. 

