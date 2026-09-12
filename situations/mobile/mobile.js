// situations/mobile/mobile.js
//
// Script "view" specifico della situazione mobile. Il DOM e model.js/view.js/
// pad-model.js/pad-view.js sono condivisi con la situazione desktop (lo
// style della situazione li riduce a un header compatto + drag pad
// quadrato); questo file aggiunge solo cio' che manca per il mobile: la
// schermata iniziale di scelta preset, e il bottone per tornarci dal player.
//
// Se in query string c'e' gia' un preset (?preset=...), model.js lo carica
// da solo: qui aggiungiamo solo il bottone indietro, non la lista.

(function () {

	function log() {
		let pars = ['mobile'];
		for (let i = 0; i < arguments.length; i++) pars.push(arguments[i]);
		console.log(...pars);
	}

	async function showPresetList() {
		let presetlist = await fetch('data/presets/list.json').then(r => r.json());
		let overlay = $('<div class="mobile-preset-list"></div>').appendTo('body');
		$('<h3></h3>').text('Summer25 preset list').appendTo(overlay);
		let ul = $('<ul></ul>').appendTo(overlay);

		for (let p of presetlist) {
			let a = $('<a href="#"></a>').text(p.name);
			a.on('click', function (evt) {
				evt.preventDefault();
				const url = new URL(window.location.href);
				url.searchParams.set('view', 'mobile');
				url.searchParams.set('preset', p.name);
				window.location.href = url.toString();
			});
			$('<li></li>').append(a).appendTo(ul);
		}
	}

	// Bottone per tornare alla lista preset dal player ridotto: stessa
	// navigazione via reload usata per scegliere un preset.
	function addBackButton() {
		let btn = $('<button class="mobile-back-button" title="preset list">‹</button>');
		btn.on('click', function () {
			const url = new URL(window.location.href);
			url.searchParams.set('view', 'mobile');
			url.searchParams.delete('preset');
			url.searchParams.delete('autoplay');
			window.location.href = url.toString();
		});
		$('.left-panel').prepend(btn);
	}

	if (!urlParams.preset) {
		log('nessun preset in query string, mostro la lista');
		showPresetList();
	}
	else {
		addBackButton();
	}

})();
