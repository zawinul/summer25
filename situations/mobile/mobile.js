// situations/mobile/mobile.js
//
// Script "view" specifico della situazione mobile. Il DOM e main.js/
// mousepad.js sono condivisi con la situazione desktop (li riduce lo style
// della situazione a drag pad + pausa + volume); questo file aggiunge solo
// cio' che manca per il mobile: la schermata iniziale di scelta preset.
//
// Se in query string c'e' gia' un preset (?preset=...), main.js lo carica
// da solo: qui non facciamo nulla e si vede subito il player ridotto.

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

	if (!urlParams.preset) {
		log('nessun preset in query string, mostro la lista');
		showPresetList();
	}

})();
