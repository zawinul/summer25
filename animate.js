animate = (function () {
	function init() {
		requestAnimationFrame(doit);

	}

	function doit(time) {
		//...

		// situazione mobile: nessuno spectre-controls visibile (.subpanel e'
		// display:none), niente da mostrare - risparmia al worker il lavoro
		// sincrono dentro fillNextFrame (copie di banda + postMessage) ad ogni
		// frame video
		if (window.APP_SITUATION != 'mobile') {
			vocoderWorker.postMessage({
				type: 'req-spectral-data',
				transform: true
			});
		}
		requestAnimationFrame(doit);
	}

	return {
		init
	}
})();