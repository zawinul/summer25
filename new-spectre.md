Vorrei arricchire e modificare la gestione degli spettri all'interno dell'applicazione.
Ecco un po' di idee alla rinfusa.
Nuovo tab da aggiungere dopo drag e motion e prima di effects e help. Il nuovo tab si chiamera spectral e lo shortcut sarà 's'
Verranno aggiunti al motore audio 3 equalizzatori: uno per l'audio X prime del merge, uno per l'audio Y prima del mergew, uno per il risultante del merge.
Ogni equalizzatore si occuperà solo di moltiplicare le ampiezze degli spettri calcolati per un valore da 0 a 2 (-inf dB +6dB). In questo modo una volta calcolata la curva di risposta l'impatto sul calcolo dovrebbe essere trascurabile.
Pensavo ad un quelizzatore parametrico con 4 o 5 frequenze di taglio gain e resonance, fammi proposte anche pensando all'interfaccia grafica.
Il setting di ogni equalizzatore finisce nei preset. Se un preset legacy non ha i campi eq si assume l'equalizzatore piatto.
Nel tab spectre ci devono essere
- traspose audio X (che ora è erroneamente in effect)
- gain X (nuovo parametro, per piccoli aggiustamenti e bilanciamento)
- equalization audio X: editor grafico con visualizzazione della risposta in ampiezza. La scala y deve essere in dB, quella x in semitoni o ottave

- traspose audio Y
- gain Y
- equalization audio Y

- selettore m merge: copia linkata del selettore sulla pagina principale, con icona matita per lanciare l'editor 
- slider mix: copia linkata dello slider nella pagina principale
- traspose merged (dalla pagina effects)
- equalizzazione in uscita
