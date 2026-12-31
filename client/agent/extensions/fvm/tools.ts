/** Pi's own tools for files and commands, but working in a VM. */

import { readFile as readLocalFile, stat } from "node:fs/promises";
import path from "node:path";
import {
	type BashOperations,
	createBashTool,
	createEditTool,
	createFindTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	DEFAULT_MAX_BYTES,
	type FindOperations,
	formatSize,
	type GrepToolDetails,
	type GrepToolInput,
	type LsOperations,
	type ReadOperations,
	truncateHead,
	truncateLine,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { Vm } from "./vm.ts";

const MISSING = 44; // exit status of our scripts
const DEFAULT_GREP_LIMIT = 100;
const MAX_FULL_OUTPUT_BYTES = 100_000_000;
const IMAGE_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

async function checkAccess(vm: Vm, file: string, test: string): Promise<void> {
	const { code } = await vm.run(["sh", "-c", `[ -e "$1" ] || exit ${MISSING}; ${test}`, "sh", file]);
	if (code === MISSING) throw Object.assign(new Error(`no such file: ${file}`), { code: "ENOENT" });
	if (code !== 0) throw new Error(`cannot access ${file}`);
}

const exists = async (vm: Vm, file: string) => (await vm.run(["test", "-e", file])).code === 0;

const readFile = (vm: Vm, file: string) => vm.script('cat -- "$1"', [file]);

function readOperations(vm: Vm): ReadOperations {
	return {
		readFile: (file) => readFile(vm, file),
		access: (file) => checkAccess(vm, file, '[ -r "$1" ]'),
		detectImageMimeType: async (file) => IMAGE_TYPES[path.extname(file).toLowerCase()],
	};
}

function writeOperations(vm: Vm): WriteOperations {
	return {
		writeFile: async (file, content) => void (await vm.script('cat >"$1"', [file], content)),
		mkdir: async (directory) => void (await vm.script('mkdir -p -- "$1"', [directory])),
	};
}

function lsOperations(vm: Vm): LsOperations {
	const known = new Map<string, boolean>(); // whether it is a directory. Pi asks for each entry
	return {
		exists: (file) => exists(vm, file),
		stat: async (file) => {
			const isDirectory = known.get(file) ?? (await vm.run(["test", "-d", file])).code === 0;
			return { isDirectory: () => isDirectory };
		},
		readdir: async (directory) => {
			const listed = await vm.script(`find "$1/" -mindepth 1 -maxdepth 1 -printf '%Y%f\\0'`, [directory]);
			return listed
				.toString()
				.split("\0")
				.filter(Boolean)
				.map((entry) => {
					known.set(path.join(directory, entry.slice(1)), entry[0] === "d");
					return entry.slice(1);
				});
		},
	};
}

/** Like in Pi: a pattern without a slash matches file names at any depth. */
function matches(file: string, pattern: string): boolean {
	const cleaned = pattern.replace(/^(?:\.\/)+/, "");
	return path.posix.matchesGlob(cleaned.includes("/") ? file : path.posix.basename(file), cleaned);
}

function findOperations(vm: Vm): FindOperations {
	return {
		exists: (file) => exists(vm, file),
		glob: async (pattern, directory, { limit }) => {
			// Outside of the project, git cannot say what is ignored
			const list = `cd "$1"; git ls-files -co --exclude-standard -z 2>/dev/null ||
				find . -name .git -prune -o -name node_modules -prune -o -type f -printf '%P\\0'`;
			const files = (await vm.script(list, [directory])).toString().split("\0").filter(Boolean);
			const found = [...new Set(files)].filter((file) => matches(file, pattern));
			return found.slice(0, limit).map((file) => path.join(directory, file));
		},
	};
}

export function bashOperations(vm: Vm): BashOperations {
	return {
		exec: (command, cwd, { onData, signal, timeout }) =>
			new Promise((resolve, reject) => {
				if (signal?.aborted) return reject(new Error("aborted"));
				const child = vm.spawn(["bash", "-c", command], cwd);
				let reason: string | undefined;
				const end = (why: string) => {
					reason = why;
					child.kill(); // the agent in the VM then ends the command
				};
				const onAbort = () => end("aborted");
				signal?.addEventListener("abort", onAbort, { once: true });
				const timer = timeout ? setTimeout(() => end(`timeout:${timeout}`), timeout * 1000) : undefined;
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				child.on("error", reject);
				child.on("close", (code) => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					if (reason) reject(new Error(reason));
					else resolve({ exitCode: code });
				});
			}),
	};
}

/**
 * Pi's bash. It saves long output in a file on this computer and tells the model to look there, so the VM gets a copy at
 * the same path. The path has to be from Pi's details: the text is from the VM, and could name any file of the user.
 */
function bashIn(vm: Vm, cwd: string) {
	const bash = createBashTool(cwd, { operations: bashOperations(vm) });
	const execute: typeof bash.execute = async (id, params, signal, onUpdate, ...rest) => {
		let file: string | undefined;
		try {
			return await bash.execute(id, params, signal, (update) => {
				file = update.details?.fullOutputPath ?? file;
				onUpdate?.(update);
			}, ...rest);
		} finally {
			// Also after a timeout. Without the copy, the model still has the end of the output
			if (file) await copyOutput(vm, file).catch(() => {});
		}
	};
	return { ...bash, execute };
}

async function copyOutput(vm: Vm, file: string): Promise<void> {
	if ((await stat(file)).size > MAX_FULL_OUTPUT_BYTES) return;
	await vm.script('mkdir -p -- "$(dirname -- "$1")"; cat >"$1"', [file], await readLocalFile(file));
}

function grepCommand(params: GrepToolInput, isDirectory: boolean): string[] {
	const command = ["git", "grep", "--no-index", "-nIz", "--column", "--no-color", params.literal ? "-F" : "-P"];
	if (isDirectory) command.push("--exclude-standard");
	if (params.ignoreCase) command.push("-i");
	if (params.context && params.context > 0) command.push(`-C${Math.floor(params.context)}`);
	command.push("-e", params.pattern, "--");
	const glob = params.glob?.replace(/^(!?)(?:\.\/)+/, "$1");
	if (!glob) return command;
	const [, not, pattern] = /^(!?)(.*)$/s.exec(glob) ?? [];
	const anywhere = pattern.includes("/") ? pattern : `**/${pattern}`;
	return [...command, not ? `:(exclude,glob)${anywhere}` : `:(glob)${anywhere}`];
}

/** Pi's grep always runs on this computer, so this is one of our own with the same output. */
async function grep(vm: Vm, cwd: string, params: GrepToolInput) {
	const target = path.resolve(cwd, params.path ?? ".");
	if (!(await exists(vm, target))) throw new Error(`Path not found: ${target}`);
	const isDirectory = (await vm.run(["test", "-d", target])).code === 0;
	const command = grepCommand(isDirectory ? params : { ...params, glob: undefined }, isDirectory);
	if (!isDirectory) command.push(`:(literal)${path.basename(target)}`);
	const { code, stdout, stderr } = await vm.run(command, undefined, isDirectory ? target : path.dirname(target));
	if (code !== 0 && code !== 1) throw new Error(stderr.trim() || `git grep failed with exit status ${code}`);

	const limit = Math.max(1, params.limit ?? DEFAULT_GREP_LIMIT);
	const lines: string[] = [];
	const details: GrepToolDetails = {};
	let count = 0;
	for (const line of stdout.toString().split("\n")) {
		// file, line and text; a line that matches also has a column
		const parts = line.split("\0");
		if (parts.length < 3) continue;
		const isMatch = parts.length > 3;
		if (isMatch && ++count > limit) {
			details.matchLimitReached = limit;
			break;
		}
		const { text, wasTruncated } = truncateLine((parts.at(-1) ?? "").replace(/\r$/, ""));
		details.linesTruncated ||= wasTruncated || undefined;
		const mark = isMatch ? ":" : "-";
		lines.push(`${parts[0]}${mark}${parts[1]}${mark} ${text}`);
	}
	if (count === 0) return { content: [{ type: "text" as const, text: "No matches found" }], details: undefined };

	const truncation = truncateHead(lines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
	const notices: string[] = [];
	if (details.matchLimitReached) notices.push(`${limit} matches limit reached. Use limit=${limit * 2} for more, or refine pattern`);
	if (truncation.truncated) {
		details.truncation = truncation;
		notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
	}
	if (details.linesTruncated) notices.push("Some lines truncated. Use read tool to see full lines");
	const text = truncation.content + (notices.length ? `\n\n[${notices.join(". ")}]` : "");
	return { content: [{ type: "text" as const, text }], details };
}

/** The tools of Pi for this directory in the VM, by name. */
export function toolsIn(vm: Vm, cwd: string): Record<string, { execute: (...args: any[]) => Promise<any> }> {
	const read = readOperations(vm);
	const write = writeOperations(vm);
	return {
		read: createReadTool(cwd, { operations: read }),
		write: createWriteTool(cwd, { operations: write }),
		edit: createEditTool(cwd, {
			operations: { ...read, ...write, access: (file) => checkAccess(vm, file, '[ -r "$1" ] && [ -w "$1" ]') },
		}),
		bash: bashIn(vm, cwd),
		ls: createLsTool(cwd, { operations: lsOperations(vm) }),
		find: createFindTool(cwd, { operations: findOperations(vm) }),
		grep: { execute: (_id: string, params: GrepToolInput) => grep(vm, cwd, params) },
	};
}
