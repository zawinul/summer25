
console.log('audio effect loaded');

function init(sr) {

}

function onChange(config) {
	
}

let phase = 0;
function process(stereoSample) {
	let [left, right] = stereoSample;
	phase++;
	let s = Math.sin(phase * 0.00005);
	s = s*.5+.5;	
	return [
		left*s,
		right*(1-s),
	]
}

export const effect = {
	init,
	onChange,
	process
};

