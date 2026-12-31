/** Calls the command `fvm` (https://github.com/junikimm717/ultravm), and keeps track of one VM. */

import { type ChildProcess, spawn } from "node:child_process";

const FVM = process.env.FVM ?? "fvm";
const HOW_TO_INSTALL = "https://github.com/junikimm717/ultravm#install";
const DEFAULT_IMAGE = "dev";
const SETUP = "pi"; // in the project's fvm.toml, made with: fvm new pi IMAGE
const DAYS_TO_KEEP_CHECKPOINTS = 14;

export interface Result {
	code: number;
	stdout: Buffer;
	stderr: string;
}

export interface VmOptions {
	image: string;
	servers: string[]; // that it may reach; ["*"] for all
	diskMebibytes: string;
}

function flagsFor({ servers, diskMebibytes }: VmOptions): string[] {
	const network = servers.includes("*") ? ["-n", "user"] : servers.flatMap((server) => ["--allow", server]);
	return [...network, "-q", diskMebibytes];
}

export function collect(child: ChildProcess, input?: Buffer | string): Promise<Result> {
	return new Promise((resolve, reject) => {
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout?.on("data", (data) => stdout.push(data));
		child.stderr?.on("data", (data) => stderr.push(data));
		child.on("error", reject);
		child.on("close", (code) =>
			resolve({ code: code ?? 125, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() }),
		);
		if (child.stdin) {
			child.stdin.on("error", () => {}); // it ended without reading everything; its exit status says why
			child.stdin.end(input);
		}
	});
}

export function run(program: string, args: string[], input?: Buffer | string, cwd?: string): Promise<Result> {
	return collect(spawn(program, args, { cwd, stdio: ["pipe", "pipe", "pipe"] }), input);
}

/** Like run(), but fails if the program does. */
export async function mustRun(program: string, args: string[], input?: Buffer | string, cwd?: string): Promise<Buffer> {
	const { code, stdout, stderr } = await run(program, args, input, cwd);
	if (code !== 0) throw new Error(stderr.trim() || `${program} ${args[0]} failed with exit status ${code}`);
	return stdout;
}

function inMebibytes(size: string): string {
	const [, number, unit] = /^(\d+)([MG])/.exec(size) ?? [];
	return number ? String(Number(number) * (unit === "G" ? 1024 : 1)) : "4096";
}

/** From the setup "pi" of the project, if it has one. A checkpoint needs them again when it is started. */
export async function readOptions(cwd: string): Promise<VmOptions> {
	const shown = await run(FVM, ["show", SETUP], undefined, cwd);
	const setting = (name: string) =>
		shown.code === 0 ? new RegExp(`^${name} +(\\S.*)$`, "m").exec(shown.stdout.toString())?.[1] : undefined;
	const network = setting("network") ?? "nothing";
	const servers = network === "nothing" ? [] : network.split(" ");
	const image = process.env.PI_FVM_IMAGE ?? setting("image") ?? DEFAULT_IMAGE;
	return { image, servers, diskMebibytes: inMebibytes(setting("disk") ?? "") };
}

/** Fails if fvm is missing or too old. */
export async function checkInstallation(): Promise<void> {
	const { code } = await run(FVM, ["checkpoint", "--help"]).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") throw new Error(`fvm is not installed, or not in PATH (${HOW_TO_INSTALL})`);
		throw error;
	});
	if (code !== 0) throw new Error(`this version of fvm is too old, it has to be 0.2.0 or newer (${HOW_TO_INSTALL})`);
}

let vmCount = 0;

export class Vm {
	readonly name: string;

	private constructor(name: string) {
		this.name = name;
	}

	/** `source` is an image or a checkpoint. */
	static async start(source: string, options: VmOptions): Promise<Vm> {
		const name = `pi-${process.pid}-${++vmCount}`;
		await mustRun(FVM, ["start", ...flagsFor(options), source, name]);
		return new Vm(name);
	}

	/** The process behind it, for output that should appear while the command is running. */
	spawn(command: string[], cwd = "/"): ChildProcess {
		return spawn(FVM, ["exec", "-w", cwd, this.name, "--", ...command], { stdio: ["ignore", "pipe", "pipe"] });
	}

	run(command: string[], input?: Buffer | string, cwd = "/"): Promise<Result> {
		return run(FVM, ["exec", "-w", cwd, this.name, "--", ...command], input);
	}

	/** The script gets the arguments as $1, $2 and so on. */
	async script(script: string, args: string[] = [], input?: Buffer | string): Promise<Buffer> {
		const { code, stdout, stderr } = await this.run(["sh", "-ec", script, "sh", ...args], input);
		if (code !== 0) throw new Error(stderr.trim() || `failed in the VM with exit status ${code}`);
		return stdout;
	}

	/** Files, memory and running programs. The VM goes on. */
	async checkpoint(): Promise<string> {
		const name = `pi-${Date.now().toString(36)}-${process.pid}`;
		await mustRun(FVM, ["checkpoint", this.name, name]);
		return name;
	}

	async stop(): Promise<void> {
		await run(FVM, ["stop", this.name]);
	}
}

export async function deleteCheckpoint(name: string): Promise<void> {
	await run(FVM, ["rm", name]);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Stops the VMs of a Pi that was killed, and deletes old checkpoints. Others never have such names. */
export async function cleanUp(): Promise<void> {
	const vms = (await run(FVM, ["ls"])).stdout.toString();
	for (const [, name, pid] of vms.matchAll(/^(pi-(\d+)-\d+)\t/gm)) {
		if (!isAlive(Number(pid))) await run(FVM, ["stop", name]);
	}
	const tree = (await run(FVM, ["tree"])).stdout.toString();
	for (const [, name, days] of tree.matchAll(/(pi-[a-z0-9]+-\d+) {2}\(checkpoint, (\d+) days? ago/g)) {
		if (Number(days) >= DAYS_TO_KEEP_CHECKPOINTS) await deleteCheckpoint(name);
	}
}
