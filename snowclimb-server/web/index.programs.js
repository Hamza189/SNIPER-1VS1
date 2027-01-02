// Compiles the game's shader programs while the game is downloading. Godot makes
// them one by one and waits for each: on a browser's first visit that was some
// 130 stops, 26 seconds of them on a PC. Here the browser gets them all together
// on the game's own canvas, works on several at once, and when Godot links one
// it is handed the one that is already made. The list comes from
// tools/web_shaders.mjs; a program that is not in it, or has changed since, is
// compiled by the game as always. In a browser where the game writes its shaders
// in another way, it notices at once and stops.
// The menu uses less than a third of them, and making them all kept it waiting
// for 20 s. First go those of the menu (m), as fast as they can. Once it moves it
// asks for the rest (scMore), a few at a time so that it does not stutter. A
// loading screen asks for the ones it needs (scNeed: A, B, C… worlds 1,
// 2, 3…, h island, i endless run), as fast as they can; while
// somebody plays, none is made.
(function () {
	'use strict';
	var began = performance.now();
	var state = window.scPrograms = { total: 0, made: 0, used: 0, missed: 0, strange: 0, first: 0, ms: 0 };
	window.scBusy = 1;  // ShaderWarmer waits for this to be 0
	function end() { window.scBusy = 0; list = []; going = []; state.ms = Math.round(performance.now() - began); }
	var list = [], going = [], menu = 0, more = false, hurry = 'm';
	window.scMore = function () {};
	window.scNeed = function () { return 0; };

	// The same attributes as the engine, which will get this same context.
	var canvas = document.getElementById('canvas');
	var gl = window.scGl = canvas && canvas.getContext('webgl2', { alpha: false, depth: true, stencil: false, antialias: false, premultipliedAlpha: true,
		preserveDrawingBuffer: true, powerPreference: 'default', failIfMajorPerformanceCaveat: false });
	var par = gl && gl.getExtension('KHR_parallel_shader_compile');
	if (!par) return end();
	gl.getSupportedExtensions().forEach(function (e) { if (!/lose_context|debug/.test(e)) gl.getExtension(e); });

	var real = {};
	['createProgram', 'createShader', 'shaderSource', 'compileShader', 'attachShader', 'linkProgram', 'deleteProgram', 'getShaderParameter', 'getShaderInfoLog', 'getProgramParameter',
		'transformFeedbackVaryings'].forEach(function (k) { real[k] = gl[k].bind(gl); });
	var known = new Map();   // text of a shader -> its number
	var waiting = new Map(); // what a program is made of -> {vert, frag, tf, prog}
	var keys = new Set();
	function key(v, f, tf) { return v + ' ' + f + ' ' + (tf ? JSON.stringify(tf) : ''); }

	// What the game sees. Its program keeps being its own object, which stands
	// for ours (`.scReal`) in every call that takes one.
	function shader(type, text) {
		var s = real.createShader(type);
		real.shaderSource(s, text);
		real.compileShader(s);
		return s;
	}
	function make(w) {
		var p = w.prog = real.createProgram(), v = shader(gl.VERTEX_SHADER, w.vert), f = shader(gl.FRAGMENT_SHADER, w.frag);
		real.attachShader(p, v);
		real.attachShader(p, f);
		if (w.tf) real.transformFeedbackVaryings(p, w.tf[0], w.tf[1]);
		real.linkProgram(p);
		gl.deleteShader(v);
		gl.deleteShader(f);
	}
	gl.createShader = function (type) { var s = real.createShader(type); if (s) s.scType = type; return s; };
	gl.shaderSource = function (s, text) { s.scText = text; s.scId = known.get(text); real.shaderSource(s, text); };
	gl.compileShader = function (s) { if (s.scId === undefined) real.compileShader(s); else s.scLater = true; };
	gl.getShaderParameter = function (s, what) { return s.scLater && what === gl.COMPILE_STATUS ? true : real.getShaderParameter(s, what); };
	gl.getShaderInfoLog = function (s) { return s.scLater ? '' : real.getShaderInfoLog(s); };
	gl.attachShader = function (p, s) { p[s.scType === gl.VERTEX_SHADER ? 'scVert' : 'scFrag'] = s; real.attachShader(p, s); };
	gl.transformFeedbackVaryings = function (p, names, mode) { p.scTf = [names, mode]; real.transformFeedbackVaryings(p, names, mode); };
	gl.linkProgram = function (p) {
		var v = p.scVert, f = p.scFrag, k = v && f ? key(v.scId, f.scId, p.scTf) : '', w = waiting.get(k);
		p.scVert = p.scFrag = null;
		if (w && w.prog) {
			waiting.delete(k);
			p.scReal = w.prog;
			state.used++;
			return;
		}
		waiting.delete(k);  // its turn had not come, or it is not ours: the game makes it
		state.missed++;
		if (state.total && !keys.has(k) && ++state.strange > 12 + state.used) {
			list = [];
			waiting.forEach(function (o) { if (o.prog) real.deleteProgram(o.prog); });
			waiting.clear();
		}
		[v, f].forEach(function (s) { if (s && s.scLater) { s.scLater = false; real.compileShader(s); } });
		real.linkProgram(p);
	};
	gl.deleteProgram = function (p) { if (p && p.scReal) { real.deleteProgram(p.scReal); p.scReal = null; } real.deleteProgram(p); };
	['useProgram', 'getProgramParameter', 'getProgramInfoLog', 'getUniformLocation', 'getUniformBlockIndex', 'uniformBlockBinding', 'getAttribLocation', 'getActiveUniform', 'getActiveUniforms',
		'getActiveAttrib', 'getActiveUniformBlockName', 'getActiveUniformBlockParameter', 'getUniform', 'getUniformIndices', 'getFragDataLocation', 'getTransformFeedbackVarying', 'validateProgram'].forEach(function (k) {
		var f = gl[k];
		gl[k] = function (p, a, b, c) { return f.call(gl, p && p.scReal || p, a, b, c); };
	});

	function ask() { return fetch('index.programs.json').then(function (r) { return r.ok ? r.json() : null; }); }
	ask().catch(ask).then(function (d) {
		if (!d) return end();
		var texts = d.texts.map(function (runs, n) {
			var t = [];
			for (var i = 0; i < runs.length; i += 2) for (var k = 0; k < runs[i + 1]; k++) t.push(d.lines[runs[i] + k]);
			t = t.join('\n');
			known.set(t, n);
			return t;
		});
		list = d.programs.map(function (p) {
			var w = { k: key(p.s[0], p.s[1], p.v), vert: texts[p.s[0]], frag: texts[p.s[1]], tf: p.v, prog: null, in: p.in || '' };
			if (w.in.indexOf('m') >= 0) menu++;
			waiting.set(w.k, w);
			keys.add(w.k);
			return w;
		});
		state.total = list.length;
		function wanted(w) { for (var i = 0; i < hurry.length; i++) if (w.in.indexOf(hurry[i]) >= 0) return true; return false; }
		// How many of those a screen needs are still to be made.
		window.scNeed = function (where) {
			if (hurry !== where) {
				hurry = where;
				more = false;
				list.sort(function (a, b) { return wanted(b) - wanted(a); });
			}
			return list.concat(going).filter(function (w) { return wanted(w) && waiting.get(w.k) === w; }).length;
		};
		window.scMore = function () { if (!more) { more = true; hurry = 'm'; } };
		// Whatever goes wrong here, the game makes its own shaders: it must not wait for these.
		function step() { try { work(); } catch (e) { console.warn('shaders', e); end(); } }
		step();
		function work() {
			if (gl.isContextLost()) return end();
			going = going.filter(function (w) {
				if (waiting.get(w.k) === w && !real.getProgramParameter(w.prog, par.COMPLETION_STATUS_KHR)) return true;
				state.made++;
				return false;
			});
			if (!state.first && state.made >= menu) state.first = Math.round(performance.now() - began);
			while (list.length && (wanted(list[0]) ? going.length < 16 : more && going.length < 2)) {
				var w = list.shift();
				if (waiting.get(w.k) !== w) { state.made++; continue; }  // the game was first
				make(w);
				going.push(w);
			}
			if (going.length || list.length) setTimeout(step, going.length > 2 ? 6 : 30); else end();
		}
	}).catch(end);
})();
