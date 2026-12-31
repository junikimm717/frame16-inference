/**
 * Runs Pi's tools in a virtual machine that has a copy of the project
 *
 *  - read, write, edit, bash, grep, find, ls and the user's ! commands work in the VM. The user's files only change
 *    with /sync, which shows first what would change. It also brings the user's own changes into the VM.
 *  - After each step that may have changed something, the VM is saved: files, memory and running programs. When the
 *    user goes back with /tree, /fork or --resume, the VM goes back as well.
 *  - If there is no VM, for example because fvm is missing, the tools fail. They only work on this computer with
 *    `pi --no-vm`.
 *
 * Needs `fvm` (https://github.com/junikimm717/ultravm). What the VM may do is in the setup "pi" of the project:
 *
 *     fvm new pi dev                 # another image, or PI_FVM_IMAGE=...
 *     fvm allow pi pypi.org          # servers it may reach. Without this it has no internet access
 *
 * The user is asked before a VM may reach the servers in there, and again when they change.
 */

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	createBashTool,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
	createWriteTool,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { approveNetwork } from "./approval.ts";
import {
	baseOf,
	carryOut,
	changesIn,
	ConflictError,
	copyIn,
	findRisky,
	findRoot,
	type Plan,
	planSync,
	printable,
	type Step,
	type SyncedPatch,
	summarize,
} from "./project.ts";
import { bashOperations, toolsIn } from "./tools.ts";
import { checkInstallation, cleanUp, deleteCheckpoint, readOptions, Vm, type VmOptions } from "./vm.ts";

const SAVED = "fvm-saved"; // entries in the session
const SYNCED = "fvm-synced";
const CHANGING_TOOLS = new Set(["bash", "write", "edit"]);

/** How the VM was right after this entry of the session. */
interface Saved {
	entry: string | null;
	checkpoint: string;
}

interface Running {
	vm: Vm;
	root: string;
	options: VmOptions;
	tools: ReturnType<typeof toolsIn>;
}

function customData<T>(ctx: ExtensionContext, type: string): T[] {
	const found: T[] = [];
	for (const entry of ctx.sessionManager.getEntries())
		if (entry.type === "custom" && entry.customType === type) found.push(entry.data as T);
	return found;
}

/** The last one on the way to this point of the conversation. */
function findCheckpoint(ctx: ExtensionContext): string | undefined {
	const checkpoints = new Map(customData<Saved>(ctx, SAVED).map((saved) => [saved.entry, saved.checkpoint]));
	let id = ctx.sessionManager.getLeafId();
	while (id && !checkpoints.has(id)) id = ctx.sessionManager.getEntry(id)?.parentId ?? null;
	return checkpoints.get(id);
}

/** All syncs on the way to this commit, the oldest first. Together, they form a tree like the conversation. */
function syncsUntil(commit: string | undefined, synced: SyncedPatch[]): SyncedPatch[] {
	const last = synced.findLast(({ to }) => to === commit);
	return last ? [...syncsUntil(last.from, synced), last] : [];
}

/** From where the user's files are, which is at the last sync, to where the VM is. */
function stepsBetween(ctx: ExtensionContext, commit: string): Step[] {
	const synced = customData<SyncedPatch>(ctx, SYNCED);
	const here = syncsUntil(synced.at(-1)?.to, synced);
	const there = syncsUntil(commit, synced);
	const common = here.filter((sync, i) => sync === there[i]).length;
	return [
		...here.slice(common).reverse().map(({ patch }) => ({ patch, isUndone: true })),
		...there.slice(common).map(({ patch }) => ({ patch, isUndone: false })),
	];
}

function networkName({ servers }: VmOptions): string {
	return servers.length ? `internet: ${servers.includes("*") ? "all" : servers.join(", ")}` : "no internet";
}

function describeNetwork({ servers }: VmOptions): string {
	if (!servers.length) return "It has no internet access.";
	return servers.includes("*") ? "It has internet access." : `On the internet, it only reaches ${servers.join(", ")}.`;
}

export default function (pi: ExtensionAPI) {
	const cwd = process.cwd();
	let running: Promise<Running> | undefined;
	let hasChanged = false; // since the VM was saved
	let wasUsed = false; // by the model or the user
	const checkpoints: string[] = []; // made by us
	let lastProblem: string | undefined; // why there was no VM
	let unwritten: Saved | undefined; // saved when no entry could be added to the session

	pi.registerFlag("no-vm", { type: "boolean", default: false, description: "Run tools on this computer, not in a VM" });
	const isOff = () => pi.getFlag("no-vm") === true;

	async function start(ctx: ExtensionContext): Promise<Running> {
		ctx.ui.setStatus("fvm", "VM: starting");
		await checkInstallation();
		const root = await findRoot(cwd);
		const options = await approveNetwork(ctx, root, await readOptions(cwd));
		const checkpoint = findCheckpoint(ctx);
		let vm: Vm | undefined;
		if (checkpoint) {
			vm = await Vm.start(checkpoint, options).catch((error) => {
				ctx.ui.notify(`Cannot go back to how the VM was then, so it starts with your current files. ${error.message}`, "warning");
				return undefined;
			});
		}
		if (!vm) {
			vm = await Vm.start(options.image, options);
			try {
				await copyIn(vm, root);
				const last = customData<SyncedPatch>(ctx, SYNCED).at(-1);
				if (last) pi.appendEntry(SYNCED, { from: last.to, to: await baseOf(vm, root), patch: "" } satisfies SyncedPatch);
			} catch (error) {
				await vm.stop();
				throw error;
			}
			hasChanged = true; // compared to the last checkpoint, if there is one
		} else {
			hasChanged = false;
		}
		ctx.ui.setStatus("fvm", `VM: ${vm.name}, ${networkName(options)}`);
		return { vm, root, options, tools: toolsIn(vm, cwd) };
	}

	/** Starts the VM if necessary. After a failure, the next call tries again. */
	function getRunning(ctx: ExtensionContext): Promise<Running> {
		running ??= start(ctx).catch((error) => {
			running = undefined;
			ctx.ui.setStatus("fvm", "VM: none");
			throw new Error(`There is no VM: ${error.message}. To work on this computer instead: pi --no-vm`);
		});
		return running;
	}

	async function stop(): Promise<void> {
		const old = running;
		running = undefined;
		await old?.then(({ vm }) => vm.stop()).catch(() => {}); // then it did not start
	}

	async function save(entry: string | null): Promise<Saved | undefined> {
		if (!running || !hasChanged) return undefined;
		const { vm } = await running;
		hasChanged = false;
		const checkpoint = await vm.checkpoint().catch((error) => {
			hasChanged = true; // so that the next save tries again
			throw error;
		});
		checkpoints.push(checkpoint);
		return { entry, checkpoint };
	}

	async function saveHere(ctx: ExtensionContext): Promise<void> {
		const saved = await save(ctx.sessionManager.getLeafId());
		if (saved) pi.appendEntry(SAVED, saved);
	}

	/** A fork only has the part of the session before it, but later syncs are still in the user's files. */
	function inheritSyncs(ctx: ExtensionContext, sessionFile: string): void {
		const known = new Set(customData<SyncedPatch>(ctx, SYNCED).map(({ to }) => to));
		for (const line of readFileSync(sessionFile, "utf8").split("\n").filter(Boolean)) {
			const entry = JSON.parse(line);
			const isSync = entry.type === "custom" && entry.customType === SYNCED;
			if (isSync && !known.has(entry.data.to)) pi.appendEntry(SYNCED, entry.data);
		}
	}

	const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
	const report = (ctx: ExtensionContext, error: unknown) => ctx.ui.notify(messageOf(error), "error");

	/** Each prompt tries to start the VM again, but the user does not need to read the same every time. */
	function reportNoVm(ctx: ExtensionContext, error: unknown): void {
		if (messageOf(error) !== lastProblem) report(ctx, error);
		lastProblem = messageOf(error);
	}

	// ---- tools

	const localTools = [createReadTool, createWriteTool, createEditTool, createBashTool, createLsTool, createFindTool, createGrepTool];
	for (const create of localTools) {
		const local = create(cwd) as ReturnType<typeof createReadTool>;
		pi.registerTool({
			...local,
			async execute(id, params, signal, onUpdate, ctx) {
				if (isOff()) return local.execute(id, params, signal, onUpdate);
				const { tools } = await getRunning(ctx);
				if (CHANGING_TOOLS.has(local.name)) hasChanged = wasUsed = true;
				return tools[local.name].execute(id, params, signal, onUpdate, ctx);
			},
		});
	}

	pi.on("user_bash", async (_event, ctx) => {
		if (isOff()) return undefined;
		try {
			const { vm } = await getRunning(ctx);
			hasChanged = wasUsed = true;
			return { operations: bashOperations(vm) };
		} catch (error) {
			return { result: { output: messageOf(error), exitCode: 1, cancelled: false, truncated: false } };
		}
	});

	// ---- the VM follows the conversation

	pi.on("session_start", async (event, ctx) => {
		if (isOff()) return;
		if (event.reason === "fork" && event.previousSessionFile) inheritSyncs(ctx, event.previousSessionFile);
		await cleanUp().catch(() => {}); // if fvm does not work, start() says why
		// Not waiting for it: it may have a question for the user, who can only answer when Pi has started
		void getRunning(ctx).catch((error) => reportNoVm(ctx, error));
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (isOff()) return undefined;
		let options: VmOptions;
		try {
			({ options } = await getRunning(ctx));
		} catch (error) {
			reportNoVm(ctx, error);
			const problem = `Your tools do not work at the moment. ${messageOf(error)}. If you need them, tell the user this.`;
			return { systemPrompt: `${event.systemPrompt}\n\n${problem}` };
		}
		lastProblem = undefined;
		await saveHere(ctx).catch((error) => report(ctx, error));
		const explanation =
			`Your tools work in a virtual machine of your own, as root. It has a copy of the project at the same path. ` +
			`${describeNetwork(options)} You may install programs and try things out: nothing in it can harm the user's computer. ` +
			`The user's files stay as they are until the user syncs them with yours (/sync). Files that git ignores were not copied.`;
		return { systemPrompt: `${event.systemPrompt}\n\n${explanation}` };
	});

	pi.on("turn_end", async (event) => {
		const saved = await save(event.toolResultEntryIds.at(-1) ?? event.messageEntryId);
		return saved ? { entries: [...event.entries, { type: "custom", customType: SAVED, data: saved }] } : undefined;
	});

	pi.on("session_before_tree", async (event) => {
		unwritten = (await save(event.preparation.oldLeafId)) ?? unwritten;
	});

	pi.on("session_tree", async (_event, ctx) => {
		if (isOff()) return;
		if (unwritten) pi.appendEntry(SAVED, unwritten);
		unwritten = undefined;
		await stop();
		await getRunning(ctx).catch((error) => reportNoVm(ctx, error));
	});

	pi.on("session_shutdown", async (event, ctx) => {
		if (!running) return;
		const canContinue = ctx.sessionManager.getSessionFile() !== undefined;
		try {
			if (wasUsed && canContinue) await saveHere(ctx);
			if (event.reason === "quit") await mentionChanges(ctx, canContinue);
		} finally {
			await stop();
			if (!canContinue) for (const checkpoint of checkpoints) await deleteCheckpoint(checkpoint);
		}
	});

	// ---- the user's files

	async function mentionChanges(ctx: ExtensionContext, canContinue: boolean): Promise<void> {
		if (!running) return;
		const { vm, root } = await running;
		const patch = await changesIn(vm, root);
		if (!patch) return;
		let hint = "The changes are not in your files yet. To continue: pi --continue, then /sync";
		if (!ctx.hasUI || !canContinue) {
			const file = path.join(mkdtempSync(path.join(tmpdir(), "pi-changes-")), "changes.patch");
			writeFileSync(file, patch, "latin1");
			hint = `The changes are not in your files yet. To apply them: git -C '${root}' apply ${file}`;
		}
		process.once("exit", () => process.stderr.write(`${hint}\n`)); // when the screen is ours no more
	}

	async function askToSync(ctx: ExtensionContext, root: string, plan: Plan, isElsewhere: boolean): Promise<boolean> {
		const parts = [`Changes in your files:\n${await summarize(root, plan.forUser)}`];
		const risky = await findRisky(root, plan.forUser);
		if (risky.length)
			parts.push(`CAREFUL, these can run programs or change settings on your computer, outside of the VM:\n${printable(risky.join("\n"))}\nLook at them first.`);
		if (isElsewhere) parts.unshift("The conversation is on another branch than at the last /sync, and your files change to that one.");
		if (plan.filesForVm) parts.push(`The VM gets your changes in ${plan.filesForVm} file(s).`);
		for (;;) {
			const answers = ["Sync", "Show all changes", "Cancel"];
			if (risky.length) answers.push(answers.shift() as string); // not the first choice
			const answer = await ctx.ui.select(parts.join("\n\n"), answers);
			if (answer === "Show all changes") await ctx.ui.editor("Changes (what you edit here has no effect)", printable(plan.forUser));
			else return answer === "Sync";
		}
	}

	async function sync(ctx: ExtensionContext): Promise<string> {
		const { vm, root } = await getRunning(ctx);
		const from = await baseOf(vm, root);
		const steps = stepsBetween(ctx, from);
		const plan = await planSync(vm, root, steps);
		if (!plan.forUser && !plan.filesForVm) return "Both are the same already.";
		if (plan.forUser && !(await askToSync(ctx, root, plan, steps.some(({ patch }) => patch)))) return "Nothing was changed.";
		hasChanged = wasUsed = true;
		const to = await carryOut(vm, root, plan);
		pi.appendEntry(SYNCED, { from, to, patch: plan.fromAgent } satisfies SyncedPatch);
		await saveHere(ctx);
		return plan.forUser ? "Your files and the VM are the same now." : `The VM has your changes in ${plan.filesForVm} file(s) now.`;
	}

	pi.registerCommand("sync", {
		description: "Bring your files and those in the VM together",
		handler: async (_args, ctx) => {
			if (isOff()) return ctx.ui.notify("There is no VM: all changes are in your files already.", "info");
			await ctx.waitForIdle();
			try {
				ctx.ui.notify(await sync(ctx), "info");
			} catch (error) {
				if (!(error instanceof ConflictError)) return report(ctx, error);
				ctx.ui.notify(`You and the agent have changed the same places, so nothing was synced:\n${error.message}`, "error");
			}
		},
	});
}
