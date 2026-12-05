import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { after, it } from "node:test";

const require = createRequire(import.meta.url);
const S = require("../electron/startup-splash.cjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-splash-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

it("install id, first-launch detection and expected duration", () => {
	const id = S.installIdFor("0.8.0", 123.5);
	assert.equal(id, "0.8.0:123.5");
	assert.equal(S.isFirstLaunch({}, id), true);
	assert.equal(S.isFirstLaunch({ installId: id }, id), false);
	assert.equal(S.isFirstLaunch({ installId: S.installIdFor("0.8.0", 999) }, id), true);
	assert.equal(S.expectedDuration({}, true), 35000);
	assert.equal(S.expectedDuration({}, false), 3000);
	assert.equal(S.expectedDuration({ coldMs: 41000, warmMs: 2600 }, true), 41000);
	assert.equal(S.expectedDuration({ coldMs: 41000, warmMs: 2600 }, false), 2600);
});

it("timing file round-trips, tolerates garbage, keeps the other field", () => {
	assert.deepEqual(S.readTiming(dir), {});
	fs.writeFileSync(path.join(dir, S.TIMING_FILE), "{nope");
	assert.deepEqual(S.readTiming(dir), {});
	S.writeTiming(dir, S.nextTiming({}, "a", true, 36000.4));
	assert.deepEqual(S.readTiming(dir), { installId: "a", coldMs: 36000, warmMs: undefined });
	S.writeTiming(dir, S.nextTiming(S.readTiming(dir), "a", false, 2600));
	assert.deepEqual(S.readTiming(dir), { installId: "a", coldMs: 36000, warmMs: 2600 });
	assert.deepEqual(fs.readdirSync(dir), [S.TIMING_FILE]);
	fs.writeFileSync(path.join(dir, S.TIMING_FILE), JSON.stringify({ installId: "a", coldMs: -5, warmMs: "x" }));
	assert.deepEqual(S.readTiming(dir), { installId: "a", coldMs: undefined, warmMs: undefined });
});

it("bar fraction starts at the offset and never passes 95%", () => {
	assert.equal(S.barFraction(1000, 35000), 1000 / 35000);
	assert.equal(S.barFraction(60000, 35000), 0.95);
	assert.equal(S.barFraction(-1, 35000), 0);
	assert.equal(S.barFraction(1000, 0), 0);
});

it("reason text per platform and html", () => {
	assert.match(S.reasonText("win32"), /Windows Defender.*about 30 seconds/);
	assert.doesNotMatch(S.reasonText("linux"), /Defender/);
	const colors = { color: "#141414", symbolColor: "#e5e5e5" };
	const html = S.buildHtml({ colors, startOffsetMs: 1000, expectedMs: 35000, reason: "a <b> & c" });
	assert.match(html, /Starting LearnHarness/);
	assert.match(html, /background:#141414/);
	assert.match(html, /a &lt;b&gt; &amp; c/);
	assert.match(html, /var start=1000,exp=35000/);
	assert.doesNotMatch(S.buildHtml({ colors, startOffsetMs: 1000, expectedMs: 3000 }), /id="why"/);
});

function fakes() {
	const created: any[] = [];
	class BW {
		closed = false; handlers: Record<string, () => void> = {};
		webContents = { on() {}, setWindowOpenHandler() {} };
		constructor(public opts: any) { created.push(this); }
		setMenuBarVisibility() {}
		once(ev: string, fn: () => void) { this.handlers[ev] = fn; }
		isDestroyed() { return this.closed; }
		show() {}
		async loadURL(u: string) { (this as any).url = u; }
		close() { this.closed = true; this.handlers.closed?.(); }
	}
	let quit = 0;
	return { created, BW, app: { getVersion: () => "1.0.0", quit: () => { quit++; } }, quits: () => quit };
}
const base = (f: any, extra: any = {}) => ({
	BrowserWindow: f.BW, app: f.app, appearance: {}, chromeColors: () => ({ color: "#111111", symbolColor: "#eeeeee" }),
	userDataDir: dir, isPackaged: true, platform: "win32", execPath: process.execPath, ...extra,
});

it("no splash when the window shows before the delay; timing recorded", async () => {
	fs.rmSync(path.join(dir, S.TIMING_FILE), { force: true });
	const f = fakes();
	const s = S.startSplash(base(f, { delayMs: 30 }));
	await new Promise(r => setTimeout(r, 5));
	s.markReady();
	await new Promise(r => setTimeout(r, 60));
	assert.equal(f.created.length, 0);
	assert.equal(f.quits(), 0);
	const t = S.readTiming(dir);
	assert.ok(t.coldMs !== undefined && t.warmMs === undefined);
	// second launch with the same install id is warm
	const w = S.startSplash(base(f, { delayMs: 30 }));
	await new Promise(r => setTimeout(r, 5));
	w.markReady();
	assert.ok(S.readTiming(dir).warmMs !== undefined);
});

it("splash shows after the delay, closes without quitting; user close quits; cancel records nothing", async () => {
	fs.rmSync(path.join(dir, S.TIMING_FILE), { force: true });
	const f = fakes();
	const s = S.startSplash(base(f, { delayMs: 10 }));
	await new Promise(r => setTimeout(r, 40));
	assert.equal(f.created.length, 1);
	const o = f.created[0].opts;
	assert.deepEqual([o.width, o.height, o.frame, o.resizable], [420, 200, false, false]);
	assert.deepEqual(o.webPreferences, { nodeIntegration: false, contextIsolation: true, sandbox: true });
	assert.match(decodeURIComponent(f.created[0].url), /Windows Defender/);
	s.markReady();
	assert.equal(f.created[0].closed, true);
	assert.equal(f.quits(), 0);
	assert.ok(S.readTiming(dir).coldMs !== undefined);

	const g = fakes();
	S.startSplash(base(g, { delayMs: 10 }));
	await new Promise(r => setTimeout(r, 40));
	g.created[0].close();
	assert.equal(g.quits(), 1);

	fs.rmSync(path.join(dir, S.TIMING_FILE), { force: true });
	const h = fakes();
	const c = S.startSplash(base(h, { delayMs: 10 }));
	c.cancel();
	await new Promise(r => setTimeout(r, 40));
	assert.equal(h.created.length, 0);
	assert.equal(fs.existsSync(path.join(dir, S.TIMING_FILE)), false);
});

it("dev mode: splash allowed, no reason text, no timing file", async () => {
	fs.rmSync(path.join(dir, S.TIMING_FILE), { force: true });
	const f = fakes();
	const s = S.startSplash(base(f, { delayMs: 10, isPackaged: false }));
	await new Promise(r => setTimeout(r, 40));
	assert.equal(f.created.length, 1);
	assert.doesNotMatch(decodeURIComponent(f.created[0].url), /Defender/);
	s.markReady();
	assert.equal(fs.existsSync(path.join(dir, S.TIMING_FILE)), false);
});
