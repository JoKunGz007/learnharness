/**
 * Claude Code binary lookup (src/agent/claude-code/binary.ts).
 *
 * The packaged desktop app often starts with a minimal PATH, so lookup falls
 * back to the standard install locations. A fake isExecutable set stands in
 * for the filesystem.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { resolveClaudeBinaries, resolveClaudeBinary } from "../src/agent/claude-code/binary.ts";

const HOME = "/home/u";

function resolveWith(executables: string[], env: Record<string, string> = {}, platform: NodeJS.Platform = "linux", homeDir = HOME) {
	const found = new Set(executables);
	return resolveClaudeBinary({ env, platform, homeDir, isExecutable: (p) => found.has(p) });
}

test("prefers PATH hit", () => {
	const binary = resolveWith(["/usr/bin/claude", `${HOME}/.local/bin/claude`], { PATH: "/opt/x:/usr/bin" });
	assert.equal(binary, "/usr/bin/claude");
});

test("falls back to ~/.local/bin when PATH misses", () => {
	const binary = resolveWith([`${HOME}/.local/bin/claude`, "/usr/local/bin/claude"], { PATH: "/usr/bin" });
	assert.equal(binary, `${HOME}/.local/bin/claude`);
});

test("checks ~/.claude/local, npm global bin, /opt/homebrew/bin, /usr/local/bin in that order", () => {
	const all = [`${HOME}/.claude/local/claude`, `${HOME}/.npm-global/bin/claude`, "/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
	for (let i = 0; i < all.length; i++) {
		assert.equal(resolveWith(all.slice(i), { PATH: "" }), all[i]);
	}
});

test("checks Nix profile dirs after the other known dirs, in per-user, ~/.nix-profile, system order", () => {
	const all = ["/usr/local/bin/claude", "/etc/profiles/per-user/u/bin/claude", `${HOME}/.nix-profile/bin/claude`, "/run/current-system/sw/bin/claude"];
	for (let i = 0; i < all.length; i++) {
		assert.equal(resolveWith(all.slice(i), { PATH: "", USER: "u" }), all[i]);
	}
});

test("skips the per-user Nix profile when USER is unset", () => {
	assert.equal(resolveWith(["/etc/profiles/per-user/u/bin/claude"], { PATH: "" }), null);
});

test("npm global bin follows npm_config_prefix when set", () => {
	const binary = resolveWith(["/opt/npm/bin/claude", `${HOME}/.npm-global/bin/claude`], { npm_config_prefix: "/opt/npm" });
	assert.equal(binary, "/opt/npm/bin/claude");
});

test("windows finds native claude.exe and does not advertise unsupported .cmd-only installs", () => {
	const winHome = "C:\\Users\\u";
	const env = { PATH: "C:\\tools;C:\\bin", APPDATA: `${winHome}\\AppData\\Roaming` };
	assert.equal(resolveWith(["C:\\bin\\claude.cmd"], env, "win32", winHome), null);
	assert.equal(resolveWith(["C:\\bin\\claude.exe"], env, "win32", winHome), "C:\\bin\\claude.exe");
	assert.equal(resolveWith([`${winHome}\\.local\\bin\\claude.exe`], env, "win32", winHome), `${winHome}\\.local\\bin\\claude.exe`);
	assert.equal(
		resolveWith([`${winHome}\\AppData\\Roaming\\npm\\claude.cmd`], env, "win32", winHome),
		null,
	);
	assert.equal(resolveWith(["C:\\bin\\claude"], env, "win32", winHome), null);
});

test("windows finds the native claude.exe inside a global npm install, behind its .cmd shim", () => {
	const winHome = "C:\\Users\\u";
	const npmPrefix = `${winHome}\\AppData\\Roaming\\npm`;
	const packaged = `${npmPrefix}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`;
	const env = { PATH: "C:\\bin", APPDATA: `${winHome}\\AppData\\Roaming` };
	assert.equal(resolveWith([`${npmPrefix}\\claude.cmd`, packaged], env, "win32", winHome), packaged);
	assert.equal(resolveWith([packaged], { PATH: env.PATH }, "win32", winHome), packaged);
	// A custom npm prefix moves the package with it.
	const custom = "D:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
	assert.equal(resolveWith([packaged, custom], { ...env, npm_config_prefix: "D:\\npm" }, "win32", winHome), custom);
	// A claude.exe directly on PATH or in an existing known dir still wins.
	assert.equal(resolveWith([packaged, "C:\\bin\\claude.exe"], env, "win32", winHome), "C:\\bin\\claude.exe");
	assert.equal(resolveWith([packaged, `${winHome}\\.local\\bin\\claude.exe`], env, "win32", winHome), `${winHome}\\.local\\bin\\claude.exe`);
	assert.equal(resolveWith([packaged, `${npmPrefix}\\claude.exe`], env, "win32", winHome), `${npmPrefix}\\claude.exe`);
});

test("windows prefers claude.exe anywhere over claude.cmd, which Node cannot spawn without a shell", () => {
	const winHome = "C:\\Users\\u";
	const env = { PATH: "C:\\bin", APPDATA: `${winHome}\\AppData\\Roaming` };
	const executables = ["C:\\bin\\claude.cmd", `${winHome}\\.local\\bin\\claude.exe`];
	assert.equal(resolveWith(executables, env, "win32", winHome), `${winHome}\\.local\\bin\\claude.exe`);
});

test("relative Windows PATH entries are fixed to an absolute discovery identity", () => {
	assert.equal(resolveClaudeBinary({ env: { PATH: ".\\bin" }, platform: "win32", homeDir: "C:\\Users\\u", cwd: "C:\\server",
		isExecutable: (candidate) => candidate === "C:\\server\\bin\\claude.exe",
	}), "C:\\server\\bin\\claude.exe");
});

test("returns null when every location misses", () => {
	assert.equal(resolveWith([], { PATH: "/usr/bin:/bin" }), null);
});

// Fork: LH_CLAUDE_BIN override and the npm-installed native claude.exe on Windows.
test("LH_CLAUDE_BIN wins over PATH when it is executable, and is ignored when it is not", () => {
	assert.equal(resolveWith(["/x/mine", "/usr/bin/claude"], { PATH: "/usr/bin", LH_CLAUDE_BIN: "/x/mine" }), "/x/mine");
	assert.equal(resolveWith(["/usr/bin/claude"], { PATH: "/usr/bin", LH_CLAUDE_BIN: "/x/missing" }), "/usr/bin/claude");
});

test("Windows finds the native claude.exe inside an npm install of Claude Code", () => {
	const win = (...parts: string[]) => parts.join(String.fromCharCode(92));
	const home = win("C:", "Users", "u"), appData = win(home, "AppData", "Roaming");
	const exe = win(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
	assert.equal(resolveWith([exe], { PATH: "C:", APPDATA: appData }, "win32", home), exe);
});

// Fork: a relative LH_CLAUDE_BIN is resolved against cwd before the check and the return.
test("relative LH_CLAUDE_BIN resolves against cwd", () => {
	assert.equal(resolveClaudeBinary({ env: { LH_CLAUDE_BIN: "bin/claude" }, platform: "linux", homeDir: HOME, cwd: "/srv/app", isExecutable: (p) => p === "/srv/app/bin/claude" }), "/srv/app/bin/claude");
	assert.equal(resolveClaudeBinary({ env: { LH_CLAUDE_BIN: ".\\bin\\claude.exe" }, platform: "win32", homeDir: "C:\\Users\\u", cwd: "C:\\server", isExecutable: (p) => p === "C:\\server\\bin\\claude.exe" }), "C:\\server\\bin\\claude.exe");
});

// Fork: a custom npm prefix holds the native claude.exe too (Windows globals live in <prefix>\node_modules).
test("Windows native claude.exe follows npm_config_prefix", () => {
	const win = (...parts: string[]) => parts.join(String.fromCharCode(92));
	const home = win("C:", "Users", "u"), prefix = win("D:", "npm");
	const exe = win(prefix, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
	assert.equal(resolveWith([exe], { APPDATA: win(home, "AppData", "Roaming"), npm_config_prefix: prefix, PATH: prefix }, "win32", home), exe);
});

// Fork: an unusable override is reported once, not silently ignored.
test("an unusable LH_CLAUDE_BIN warns once per value", (t) => {
	const warn = t.mock.method(console, "warn", () => {});
	resolveWith(["/usr/bin/claude"], { PATH: "/usr/bin", LH_CLAUDE_BIN: "/x/warn-once" });
	resolveWith(["/usr/bin/claude"], { PATH: "/usr/bin", LH_CLAUDE_BIN: "/x/warn-once" });
	assert.equal(warn.mock.callCount(), 1);
	assert.match(String(warn.mock.calls[0]!.arguments[0]), /LH_CLAUDE_BIN=\/x\/warn-once is not an executable/);
});

test("POSIX returns all hits in order, preserving case and removing duplicates", () => {
	const expected = ["/Tools/claude", "/tools/claude", `${HOME}/.local/bin/claude`, "/usr/local/bin/claude"];
	assert.deepEqual(resolveClaudeBinaries({
		env: { PATH: `/Tools:/tools:/Tools:${HOME}/.local/bin` },
		platform: "linux", homeDir: HOME, isExecutable: (p) => expected.includes(p),
	}), expected);
});

test("Windows Path fallback deduplicates case-insensitively and preserves precedence", () => {
	const homeDir = "C:\\Users\\u";
	const expected = [
		"C:\\Tools\\claude.exe",
		`${homeDir}\\.local\\bin\\claude.exe`,
		`${homeDir}\\.claude\\local\\claude.exe`,
		"D:\\Local\\Microsoft\\WinGet\\Links\\claude.exe",
		"D:\\Scoop\\shims\\claude.exe",
		"D:\\npm\\claude.exe",
		"D:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe",
	];
	const env = { Path: "C:\\Tools;c:\\tools", LOCALAPPDATA: "D:\\Local", SCOOP: "D:\\Scoop", npm_config_prefix: "D:\\npm" };
	const lookup = { env, platform: "win32" as const, homeDir,
		isExecutable: (p: string) => expected.some((hit) => hit.toLowerCase() === p.toLowerCase()) };
	assert.deepEqual(resolveClaudeBinaries(lookup), expected);
	assert.deepEqual(resolveClaudeBinaries({ ...lookup, env: { ...env, PATH: "" } }), expected.slice(1));
});

test("Windows discovers default WinGet Links and Scoop shims off PATH", () => {
	const homeDir = "C:\\Users\\u";
	const winGet = `${homeDir}\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe`;
	const scoop = `${homeDir}\\scoop\\shims\\claude.exe`;
	assert.equal(resolveWith([winGet, scoop], {}, "win32", homeDir), winGet);
	assert.equal(resolveWith([scoop], {}, "win32", homeDir), scoop);
});

test("Windows install roots fall back to home when unset, empty or not fully qualified", () => {
	const homeDir = "C:\\Users\\u";
	const expected = [
		`${homeDir}\\AppData\\Local\\Microsoft\\WinGet\\Links\\claude.exe`,
		`${homeDir}\\scoop\\shims\\claude.exe`,
	];
	for (const root of [undefined, "", "relative", "D:relative", "\\root-relative"]) {
		const checked: string[] = [];
		assert.deepEqual(resolveClaudeBinaries({
			env: { LOCALAPPDATA: root, SCOOP: root }, platform: "win32", homeDir, cwd: "D:\\server",
			isExecutable: (candidate) => { checked.push(candidate); return expected.includes(candidate); },
		}), expected);
		assert.deepEqual(checked.filter((candidate) => candidate.includes("WinGet") || candidate.endsWith("\\shims\\claude.exe")), expected);
	}
});

test("single-binary lookup stops checking directories at the first hit", () => {
	const checked: string[] = [];
	const binary = "/local/bin/claude";
	assert.equal(resolveClaudeBinary({
		env: { PATH: "/missing:/local/bin:/trailing" },
		platform: "linux", homeDir: HOME,
		isExecutable: (candidate) => {
			checked.push(candidate);
			return candidate === binary;
		},
	}), binary);
	assert.deepEqual(checked, ["/missing/claude", binary]);
});
