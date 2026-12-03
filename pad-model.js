// pad-model — stato e logica d'interazione del pad XY: drag/target, e il
// fan-out dei parametri motion/effects verso il worker/worklet e la reverb.
// Il disegno sui canvas e il wiring di DOM/tastiera/puntatore sono in
// pad-view.js (esposto come "mousepad", nome pubblico invariato). I due
// file si scambiano le poche chiamate necessarie tramite le rispettive API
// pubbliche (padModel.xxx / mousepad.xxx); lo stato toccato da entrambi
// (curstatus, dragging, padStatus, la geometria del pad) resta una variabile
// globale condivisa, come gia' oggi per waveX/isSuspended fra model.js e
// view.js.

// Snapshot of the current pointer and keyboard state
let curstatus = {
	x: 0,
	y: 0,
	left: false,     // left mouse button held
	right: false,    // right mouse button held
	center: false,   // center mouse button held
	where: 'out',    // 'in' | 'left' | 'top' | 'out'
	shift: false,
	control: false,
	alt: false,
	meta: false,
	inputType: 'mouse'
}

// True while the user is actively dragging the cursor
let dragging = false;

// Public pad state exposed via getStatus/setStatus
const padStatus = {
	mode: 'drag',
	lum: .5,
	cont: 4,
	xrange: [0, 1],
	yrange: [0, 1],
	mousex: undefined, mousey: undefined,
	mx: 0,
	my: 0,
	speedx: 0,
	speedy: 0,
	amp: 0, //dB
	mix: .5,
}

// Rectangular regions for the top ruler, left ruler, and main pad area
// (computed by pad-view's reposition(), read here to translate pointer
// position into a normalised 0-1 target).
let topband;
let leftband;
let space;

padModel = (function () {

	// Copy curstatus into oldstatus so the next event can detect changes
	const savestatus = () => Object.assign(oldstatus, curstatus);
	// Previous status snapshot, used to detect what actually changed
	let oldstatus = {};

	// Compare curstatus against oldstatus and call update() only when something changed.
	function checkStatusChange() {
		let needsUpdate = false;
		for (var k in curstatus) {
			if (curstatus[k] != oldstatus[k]) {
				needsUpdate = true;
				break;
			}
		}
		if (needsUpdate) {
			update();
			savestatus();
			mousepad.debugStatus();
		}
	}

	// Read all motion-control [par] inputs and send them to the audio worker.
	function updateMotionParams() {
		let params = $('.motion-controls [par]').toArray().map(x => $(x).attr('par'));
		let data = {};
		for (let par of params) {
			data[par] = paramStore.get(par);
		}
		vocoderWorker.postMessage({ type: 'set-status', data })
	}

	// Programmatically move the cursor to a normalised (0-1) XY position.
	function setTarget(targetX, targetY) {
		curstatus.x = space.left + targetX * space.width;
		curstatus.y = space.bottom - targetY * space.height;
		forcePosition();
	}

	// Target del pad mosso dal MIDI (v. midi-model.js): come un drag col mouse,
	// sposta il target e lascia che traction e motion facciano il resto - non
	// la posizione diretta. x o y null = asse non toccato (joystick X e Y sono
	// due messaggi separati). dragging nel worker resta acceso finche' arrivano
	// messaggi e si spegne MIDI_DRAG_HOLD ms dopo l'ultimo, cosi' il motion
	// lineare riprende come quando si lascia il mouse. Il dragging del mouse
	// (globale condiviso con pad-view.js) non si tocca.
	const MIDI_DRAG_HOLD = 2000;
	let midiDragTimer = 0;

	function midiTarget(x, y) {
		let targetx = x === null ? paramStore.get('targetx') : x;
		let targety = y === null ? paramStore.get('targety') : y;
		if (x !== null)
			paramStore.set('targetx', targetx, { source: 'midi' });
		if (y !== null)
			paramStore.set('targety', targety, { source: 'midi' });
		vocoderWorker.postMessage({ type: 'set-status', data: { targetx, targety, dragging: true } });
		clearTimeout(midiDragTimer);
		midiDragTimer = setTimeout(() => {
			midiDragTimer = 0;
			if (!dragging)
				vocoderWorker.postMessage({ type: 'set-status', data: { dragging: false } });
		}, MIDI_DRAG_HOLD);
	}

	// Main interaction handler: interprets the current curstatus and decides
	// what to send to the audio worker (drag target, force-move, etc.).
	function update(force) {
		let mode = curstatus.mode;

		if (dragging) {
			let targetx = (curstatus.x - space.left) / space.width;
			let targety = -(curstatus.y - space.bottom) / space.height;
			$par('targetx').val(targetx);
			$par('targety').val(targety);
			paramStore.set('targetx', targetx, { source: 'ui' });
			paramStore.set('targety', targety, { source: 'ui' });
			if (!curstatus.left)
				dragging = false;
			vocoderWorker.postMessage({ type: 'set-status', data: { targetx, targety, dragging } });
			return;
		}

		if (curstatus.where == 'in') {
			if (mode == 'drag') {
				if (curstatus.shift) {
					mousepad.setMode('motion_temp');
				}
				let act = curstatus.left || (curstatus.inputType == 'touch');
				if (act && !curstatus.shift) {
					dragging = true;
					let targetx = (curstatus.x - space.left) / space.width;
					let targety = -(curstatus.y - space.bottom) / space.height;
					$par('targetx').val(targetx);
					$par('targety').val(targety);
					paramStore.set('targetx', targetx, { source: 'ui' });
					paramStore.set('targety', targety, { source: 'ui' });
					let data = { targetx, targety, dragging };
					if (curstatus.control) {
						data.forcex = true;
						data.forcey = true;
					}
					vocoderWorker.postMessage({ type: 'set-status', data })
				}
				else {
					dragging = false;
					vocoderWorker.postMessage({ type: 'set-status', data: { dragging } })
				}
			}
		}

		if (curstatus.where == 'left' && curstatus.left && !oldstatus.left) {
			let targety = -(curstatus.y - space.bottom) / space.height;
			vocoderWorker.postMessage({ type: 'set-status', data: { targety, forcey: true } })
			console.log('just clicked on left');
		}


		if (curstatus.where == 'top' && curstatus.left && !oldstatus.left) {
			let targetx = (curstatus.x - space.left) / space.width;
			vocoderWorker.postMessage({ type: 'set-status', data: { targetx, forcex: true } })
			console.log('just clicked on top ' + targetx);
		}
		if (mode == 'motion_temp') {
			if (!curstatus.shift) {
				mousepad.setMode('drag');
			}
		}
	}

	// Instantly snap the oscillator to the position stored in the targetx/targety params.
	function forcePosition() {
		let targetx = $parval('targetx');
		let targety = $parval('targety');
		vocoderWorker.postMessage({ type: 'set-status', data: { targetx, targety, dragging: false, forcex: true, forcey: true } });
	}

	// Read all effects controls and apply their values to the reverb and delay nodes,
	// then inform the audio worker of transpose settings.
	function updateEffectsParams() {

		const revDryWet = paramStore.get("revsend") - 0;
		let balance = revDryWet <= -35.5 ? 0 : dbToAmplitude(revDryWet);
		if (!paramStore.get('enable-reverb'))
			balance = 0;
		reverb.setDryWet(balance);
		$('#reverb-value').text(revDryWet <= -35.5 ? '-' : revDryWet.toFixed(0) + ' dB');

		let revTypeName = paramStore.get('revtype');
		if (revTypeName != updateEffectsParams.revTypeName) {
			updateEffectsParams.revTypeName = revTypeName;
			reverb.loadIR(revTypeName);
		}



		let ldelay = delayLengthRescale(paramStore.get("ldelay"));
		let rdelay = delayLengthRescale(paramStore.get("rdelay"));
		let feedback = paramStore.get("feedback");
		let pingpong = paramStore.get("pingpong");
		let lopass = paramStore.get("lopass");
		let mix = paramStore.get("delmix");
		let pan = paramStore.get("pan");
		if (!paramStore.get("enable-delay"))
			mix = 0;

		$('#left-delay-value').text(ldelay.toFixed(3) + ' ms');
		$('#right-delay-value').text(rdelay.toFixed(3) + ' ms');
		$('#delay-feedback-value').text(feedback.toFixed(3) + ' %');
		$('#delay-pingpong-value').text(pingpong.toFixed(3) + ' %');
		$('#delay-lopass-value').text(alphaToCutoff(lopass).toFixed(1) + ' Hz');
		$('#delay-mix-value').text(mix.toFixed(3) + ' %');

		$('#pan-value').text(`L ${Math.round((1 - pan) * 100)}% / R ${Math.round(pan * 100)}%`);
		vocoderOscillatorNode.port.postMessage({
			type: 'set-delay', value: {
				ldelay,
				rdelay,
				feedback,
				lopass,
				pingpong,
				mix,
			}
		});

		vocoderOscillatorNode.port.postMessage({
			type: 'set', value: {
				altro: .123
			}
		});

		updateSpectralParams();
	}

	// transpose, gain ed EQ delle tre sezioni del tab spectral -> worker. Gira
	// a ogni input dei controlli del tab (v. pad-view.js) e da
	// updateEffectsParams (sendAllParameters, preset)
	function updateSpectralParams() {
		const data = {};
		for (const s of ['X', 'Y', 'M']) {
			data['transpose' + s] = paramStore.get('transpose' + s);
			data['gain' + s] = paramStore.get('gain' + s);
			data['eq' + s] = paramStore.get('eq' + s);
		}
		vocoderWorker.postMessage({ type: 'set-status', data });
	}

	return {
		update,
		checkStatusChange,
		savestatus,
		setTarget,
		midiTarget,
		forcePosition,
		updateMotionParams,
		updateEffectsParams,
		updateSpectralParams,
		getStatus: () => padStatus,
		setStatus: x => Object.assign(padStatus, x),
	}

})();
