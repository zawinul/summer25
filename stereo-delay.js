
console.log('stereo delay loaded');



let sampleRate;
let delSize;
let lbuff;
let rbuff;


let delParams = {
	ldelay: 1,
	rdelay: .5,
	feedback: 0,
	pingpong: 0,
	lopass: .2,
	mix: 0
}
let wcur = 0;
let leftFilteredFeedback = 0, rightFilteredFeedback = 0;

// coppia [outl, outr] riusata fra le chiamate: _delay gira una volta per
// campione audio dentro process() del worklet (migliaia al secondo), va
// letta subito e non conservata fra una chiamata e la successiva.
const delayOut = [0, 0];

function _delay(leftInput, rightInput) {
	let ldelSamples = Math.round(delParams.ldelay * sampleRate);
	let rdelSamples = Math.round(delParams.rdelay * sampleRate);

	let leftDelayOut = lbuff[(wcur - ldelSamples + delSize) % delSize];
	let rightDelayOut = rbuff[(wcur - rdelSamples + delSize) % delSize];
	// lastL += (leftDelayOut - lastL) * delParams.lopass;
	// lastR += (rightDelayOut - lastR) * delParams.lopass;
	// if (Number.isNaN(lastL) || Number.isNaN(lastR)) {
	// 	lastL = 0;
	// 	lastR = 0;
	// }
	let leftDelayIn = 0, rightDelayIn = 0;

	let leftFeedback = leftDelayOut * (1-delParams.pingpong) + rightDelayOut*delParams.pingpong;
	let rightFeedback = rightDelayOut * (1-delParams.pingpong) + leftDelayOut*delParams.pingpong;
	leftFilteredFeedback += (leftFeedback - leftFilteredFeedback) * delParams.lopass;
	rightFilteredFeedback += (rightFeedback - rightFilteredFeedback) * delParams.lopass;
	if (Number.isNaN(leftFilteredFeedback)) leftFilteredFeedback = 0;
	if (Number.isNaN(rightFilteredFeedback)) rightFilteredFeedback = 0;
	leftDelayIn = leftInput + leftFilteredFeedback * delParams.feedback;
	rightDelayIn = rightInput + rightFilteredFeedback * delParams.feedback;

	lbuff[wcur] = leftDelayIn;
	rbuff[wcur] = rightDelayIn;

	wcur = (wcur + 1) % delSize;
	let outl = leftInput * (1 - delParams.mix) + leftDelayOut * delParams.mix;
	let outr = rightInput * (1 - delParams.mix) + rightDelayOut * delParams.mix;
	delayOut[0] = outl;
	delayOut[1] = outr;
	return delayOut;
}

export function initDelay(sr, size) {
	sampleRate = sr;
	delSize = size || 3 * sr;
	lbuff = new Float32Array(delSize);
	rbuff = new Float32Array(delSize);
}

export function clearDelay() {
	lbuff.fill(0);
	rbuff.fill(0);
}

export function setupDelay(data) {
	Object.assign(delParams, data);
}

export function doDelay(leftInput, rightInput) {
	return _delay(leftInput, rightInput);
}



