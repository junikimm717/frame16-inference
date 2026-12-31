/**
 * Copies the project into the VM, and later brings both copies together again.
 *
 * It has the same path in the VM as here, so no path has to be translated. The VM remembers how the project was when
 * both were the same, in a git repository of its own (BASE), which has nothing to do with the user's, or with the one
 * that the agent sees.
 */

import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { collect, mustRun, run, type Vm } from "./vm.ts";

const MAX_BYTES = 500_000_000;
const CONFLICT = 43; // exit status of our script
const BASE = "/root/.pi-base.git";
const IN_BASE = `cd "$1"; export GIT_DIR=${BASE} GIT_WORK_TREE="$1";`;

/** What the agent has contributed in one sync. `from` and `to` are the commits in BASE before and after it. */
export interface SyncedPatch {
	from: string;
	to: string;
	patch: string;
}

/** Leads the user's files from one branch of the conversation to another. */
export interface Step {
	patch: string;
	isUndone: boolean;
}

/** What would happen in a sync. */
export interface Plan {
	tree: string; // in BASE: the project with the changes of both
	forUser: string; // patch for the user's files
	fromAgent: string; // the part of it that is new, without the steps
	filesForVm: number; // that the user has changed
}

export class ConflictError extends Error {}

export async function findRoot(cwd: string): Promise<string> {
	const { code, stdout } = await run("git", ["rev-parse", "--show-toplevel"], undefined, cwd);
	if (code !== 0) throw new Error(`${cwd} is not in a git repository. Run git init first, so that it is clear which files belong to the project`);
	return stdout.toString().replace(/\n$/, "");
}

/** Those that git knows, or would add. So no models, build results or node_modules. */
async function listFiles(root: string): Promise<string[]> {
	const listed = await mustRun("git", ["ls-files", "-co", "--exclude-standard", "-z"], undefined, root);
	let bytes = 0;
	const files = [...new Set(listed.toString().split("\0"))].filter((file) => {
		const info = file ? lstatSync(path.join(root, file), { throwIfNoEntry: false }) : undefined;
		if (!info || info.isDirectory()) return false; // deleted, or a repository in this one
		bytes += info.size;
		return true;
	});
	if (bytes > MAX_BYTES)
		throw new Error(`the project has ${Math.round(bytes / 1e6)} MB of files that git does not ignore, which is too much to copy into a VM`);
	return files;
}

async function pack(root: string): Promise<Buffer> {
	const files = await listFiles(root);
	const tar = spawn("tar", ["-C", root, "--null", "--no-recursion", "-T", "-", "-cf", "-"]);
	const { code, stdout, stderr } = await collect(tar, files.join("\0"));
	if (code !== 0) throw new Error(`cannot pack the project: ${stderr}`);
	return stdout;
}

export async function copyIn(vm: Vm, root: string): Promise<void> {
	await vm.script(
		`mkdir -p "$1"; tar -C "$1" --no-same-owner -xf -
		git config --global user.name agent; git config --global user.email agent@localhost
		git config --global init.defaultBranch main; git config --global gc.auto 0; git config --global core.compression 0
		${IN_BASE} git init -q; git add -Af; git commit -q --allow-empty -m "The project when the VM was started"
		unset GIT_DIR GIT_WORK_TREE; cp -R ${BASE} "$1/.git"`,
		[root],
		await pack(root),
	);
}

export async function baseOf(vm: Vm, root: string): Promise<string> {
	return (await vm.script(`${IN_BASE} git rev-parse HEAD`, [root])).toString().trim();
}

const DIFF = "git diff --binary --no-color --no-ext-diff --no-renames";

const diff = async (vm: Vm, root: string, from: string, to: string) =>
	(await vm.script(`${IN_BASE} ${DIFF} "$2" "$3"`, [root, from, to])).toString("latin1");

/** What the agent has changed since the last sync. */
export async function changesIn(vm: Vm, root: string): Promise<string> {
	return (await vm.script(`${IN_BASE} git add -A; ${DIFF} --cached HEAD`, [root])).toString("latin1");
}

/**
 * Merges the changes of the agent and the user since BASE, without changing any file yet. The user's files count as
 * if the steps had been done to them, because BASE is on that branch.
 */
export async function planSync(vm: Vm, root: string, steps: Step[]): Promise<Plan> {
	await vm.script("rm -rf /root/.pi-user /root/.pi-steps; mkdir /root/.pi-user /root/.pi-steps");
	for (const [i, { patch, isUndone }] of steps.entries()) {
		const name = `${1e6 + i}${isUndone ? "-R" : ""}`; // so that they are in order
		if (patch) await vm.script(`cat >/root/.pi-steps/${name}`, [], Buffer.from(patch, "latin1"));
	}
	const merge = `${IN_BASE}
		git add -A; agent=$(git write-tree)
		tar -C /root/.pi-user --no-same-owner -xf -
		export GIT_WORK_TREE=/root/.pi-user GIT_INDEX_FILE=/root/.pi-user.index; cd /root/.pi-user
		git read-tree --empty; git add -Af; user=$(git write-tree)
		for step in /root/.pi-steps/*; do
			case $step in *"*") continue;; *-R) reverse=-R;; *) reverse=;; esac
			git apply --cached $reverse --whitespace=nowarn "$step" || exit ${CONFLICT}
		done
		mine=$(git write-tree)
		a=$(git commit-tree -p HEAD -m agent $agent); u=$(git commit-tree -p HEAD -m user $mine)
		merged=$(git merge-tree --write-tree --name-only --no-messages $u $a) || { echo "$merged" | tail -n +2 >&2; exit ${CONFLICT}; }
		echo $merged $user $mine $agent
		git diff --name-only $agent $merged | wc -l`;
	const { code, stdout, stderr } = await vm.run(["sh", "-ec", merge, "sh", root], await pack(root));
	if (code === CONFLICT) throw new ConflictError(printable(stderr).trim());
	if (code !== 0) throw new Error(printable(stderr).trim() || `cannot merge: exit status ${code}`);
	const [tree, user, mine, , filesForVm] = stdout.toString().split(/\s+/);
	return {
		tree,
		forUser: await diff(vm, root, user, tree),
		fromAgent: await diff(vm, root, mine, tree),
		filesForVm: Number(filesForVm),
	};
}

/** The VM comes first: if the user's files then refuse the patch, it only has more of their changes than before. */
export async function carryOut(vm: Vm, root: string, plan: Plan): Promise<string> {
	await vm.script(`${IN_BASE} git add -A; git read-tree -m -u $(git write-tree) "$2"`, [root, plan.tree]);
	if (plan.forUser) await gitApply(root, plan.forUser);
	const move = `${IN_BASE} git reset -q --soft $(git commit-tree -p HEAD -m synced "$2"); git rev-parse HEAD`;
	return (await vm.script(move, [root, plan.tree])).toString().trim();
}

/** Patches come from the VM, and can contain anything. git refuses those that touch files outside of the project. */
async function gitApply(root: string, patch: string, ...options: string[]): Promise<void> {
	await mustRun("git", ["apply", "--whitespace=nowarn", ...options, "-"], Buffer.from(patch, "latin1"), root);
}

/** Which files change, by how much, and which are new, deleted, executable or links. */
export async function summarize(root: string, patch: string): Promise<string> {
	const args = ["apply", "--stat", "--summary", "-"];
	return printable((await mustRun("git", args, Buffer.from(patch, "latin1"), root)).toString()).trimEnd();
}

/** Files in the patch that Pi or fvm use on this computer, where they are not in the VM any more. */
export async function findRisky(root: string, patch: string): Promise<string[]> {
	const listed = await mustRun("git", ["apply", "--numstat", "-z", "-"], Buffer.from(patch, "latin1"), root);
	const files = listed.toString().split("\0").filter(Boolean).map((line) => line.split("\t").slice(2).join("\t"));
	const agentDirectory = path.relative(realpathSync(root), realpathSync(getAgentDir())); // some keep it in a project
	return files.filter((file) => {
		const parts = file.split("/");
		const isInAgentDirectory = file.startsWith(`${agentDirectory}/`);
		return isInAgentDirectory || parts.includes(".pi") || parts.includes(".agents") || parts.at(-1) === "fvm.toml";
	});
}

/** Without characters that could do something to the terminal. */
export function printable(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: that is the point
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "\ufffd");
}
