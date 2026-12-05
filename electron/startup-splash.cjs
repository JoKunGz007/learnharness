"use strict";
/** Fork: "starting window". The first launch after an install takes ~35-40 s
 * (Windows Defender scans the server files), with nothing on screen. If the
 * main window has not shown within SPLASH_DELAY_MS, a small frameless window
 * with an estimated progress bar appears; it closes when the main window
 * fires ready-to-show. The estimate comes from startup-timing.json in userData
 * ({ installId, coldMs, warmMs }). Pure helpers are exported for the unit test. */
const fs = require("node:fs");
const path = require("node:path");

const SPLASH_DELAY_MS = 1000;
const DEFAULT_COLD_MS = 35000;
const DEFAULT_WARM_MS = 3000;
const BAR_CAP = 0.95;
const TITLE = "Starting LearnHarness…";
const TIMING_FILE = "startup-timing.json";

/** A reinstall of the same version changes the exe's mtime, so it counts as new. */
function installIdFor(version, mtimeMs) { return `${version}:${mtimeMs}`; }

function readTiming(dir) {
	try {
		const t = JSON.parse(fs.readFileSync(path.join(dir, TIMING_FILE), "utf8"));
		const num = v => typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
		return { installId: typeof t?.installId === "string" ? t.installId : undefined, coldMs: num(t?.coldMs), warmMs: num(t?.warmMs) };
	} catch { return {}; }
}

/** Write temp + rename; throws on failure (the caller logs it). */
function writeTiming(dir, record) {
	const file = path.join(dir, TIMING_FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(tmp, JSON.stringify(record));
	fs.renameSync(tmp, file);
}

function isFirstLaunch(record, installId) { return record?.installId !== installId; }

function expectedDuration(record, first) {
	return first ? (record?.coldMs ?? DEFAULT_COLD_MS) : (record?.warmMs ?? DEFAULT_WARM_MS);
}

/** Next timing record after a launch that took totalMs. */
function nextTiming(record, installId, first, totalMs) {
	const ms = Math.round(totalMs);
	return first ? { installId, coldMs: ms, warmMs: record?.warmMs } : { installId, coldMs: record?.coldMs, warmMs: ms };
}

function barFraction(elapsedMs, expectedMs) {
	if (!(expectedMs > 0) || !(elapsedMs > 0)) return 0;
	return Math.min(BAR_CAP, elapsedMs / expectedMs);
}

function reasonText(platform) {
	return platform === "win32"
		? "First start after installing: Windows Defender is scanning the app's files. This happens once and takes about 30 seconds; later starts take a few seconds."
		: "First start after installing takes longer while the system checks the app's files. Later starts are quick.";
}

const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Self-contained page: no network, one inline script for the bar and the seconds. */
function buildHtml({ title = TITLE, colors, startOffsetMs, expectedMs, reason }) {
	const fg = colors.symbolColor;
	return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<style>
html,body{margin:0;height:100%;overflow:hidden;background:${esc(colors.color)};color:${esc(fg)};font:14px system-ui,"Segoe UI",sans-serif;-webkit-user-select:none;user-select:none}
body{box-sizing:border-box;padding:28px 32px;display:flex;flex-direction:column;justify-content:center;gap:14px;-webkit-app-region:drag}
h1{margin:0;font-size:17px;font-weight:600}
.track{height:6px;border-radius:3px;background:${esc(fg)}26;overflow:hidden}
#bar{height:100%;width:0;background:${esc(fg)}}
#sec,#why{margin:0;opacity:.7;font-size:12px;line-height:1.4}
</style></head><body>
<h1>${esc(title)}</h1>
<div class="track"><div id="bar"></div></div>
<p id="sec">0 s</p>${reason ? `\n<p id="why">${esc(reason)}</p>` : ""}
<script>
(function(){var start=${JSON.stringify(Number(startOffsetMs) || 0)},exp=${JSON.stringify(Number(expectedMs) || 1)},cap=${BAR_CAP},t0=performance.now();
var bar=document.getElementById("bar"),sec=document.getElementById("sec");
function tick(){var e=start+(performance.now()-t0);bar.style.width=Math.min(cap,e/exp)*100+"%";sec.textContent=Math.floor(e/1000)+" s";requestAnimationFrame(tick)}
tick()})();
</script></body></html>`;
}

/** Starts the clock now. Returns { markReady(), cancel() }.
 * markReady: main window fired ready-to-show - record the timing, close the splash.
 * cancel: startup failed - close the splash without recording. */
function startSplash({ BrowserWindow, app, appearance, chromeColors, userDataDir, isPackaged, platform, execPath = process.execPath, delayMs = SPLASH_DELAY_MS, now = Date.now, log = () => {} }) {
	const clock = now();
	let finished = false, splash = null, closing = false, timer = null;
	let record = {}, first = false, installId = "";
	if (isPackaged) {
		try {
			installId = installIdFor(app.getVersion(), fs.statSync(execPath).mtimeMs);
			record = readTiming(userDataDir);
			first = isFirstLaunch(record, installId);
		} catch (err) { log(`startup-splash: install detection failed: ${err?.message ?? err}`); }
	}
	const expectedMs = expectedDuration(record, first);

	const close = () => {
		if (timer) { clearTimeout(timer); timer = null; }
		finished = true;
		if (splash && !splash.isDestroyed()) { closing = true; splash.close(); }
		splash = null;
	};

	const show = () => {
		timer = null;
		if (finished) return;
		try {
			const colors = chromeColors(appearance);
			splash = new BrowserWindow({
				width: 420, height: 200, frame: false, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
				center: true, show: false, title: TITLE, backgroundColor: colors.color,
				webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
			});
			splash.setMenuBarVisibility(false);
			splash.webContents.on("will-navigate", e => e.preventDefault());
			splash.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
			splash.once("ready-to-show", () => { if (splash && !splash.isDestroyed()) splash.show(); });
			// The user closing the splash quits the app, like closing the main window.
			splash.once("closed", () => { if (!closing) { finished = true; splash = null; app.quit(); } });
			const html = buildHtml({
				colors, startOffsetMs: now() - clock, expectedMs,
				reason: isPackaged && first ? reasonText(platform) : undefined,
			});
			void splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
		} catch (err) { log(`startup-splash: could not show: ${err?.message ?? err}`); }
	};
	timer = setTimeout(show, delayMs);

	return {
		markReady() {
			if (finished && !splash) return;
			const total = now() - clock;
			close();
			if (!isPackaged) return;
			try { writeTiming(userDataDir, nextTiming(record, installId, first, total)); log(`startup-splash: ${first ? "cold" : "warm"} start ${Math.round(total)} ms`); }
			catch (err) { log(`startup-splash: could not write timing: ${err?.message ?? err}`); }
		},
		cancel: close,
	};
}

module.exports = { SPLASH_DELAY_MS, DEFAULT_COLD_MS, DEFAULT_WARM_MS, BAR_CAP, TITLE, TIMING_FILE, installIdFor, readTiming, writeTiming, isFirstLaunch, expectedDuration, nextTiming, barFraction, reasonText, buildHtml, startSplash };
