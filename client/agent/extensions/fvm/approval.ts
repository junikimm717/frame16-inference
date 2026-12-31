/** Remembers which servers the user lets the VMs of a project reach. Its fvm.toml may come from somebody else. */

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { printable } from "./project.ts";
import type { VmOptions } from "./vm.ts";

const FILE = path.join(getAgentDir(), "fvm-approved.json");
const declined = new Set<string>(); // until Pi ends

function readApproved(): Record<string, string> {
	try {
		return JSON.parse(readFileSync(FILE, "utf8"));
	} catch {
		return {}; // then the user is asked again
	}
}

/** The options, but without the network if the user does not agree. */
export async function approveNetwork(ctx: ExtensionContext, root: string, options: VmOptions): Promise<VmOptions> {
	const wanted = options.servers.join(" ");
	const approved = readApproved();
	if (!wanted || approved[root] === wanted) return options;
	const without = { ...options, servers: [] };
	if (declined.has(wanted)) return without;
	const where = options.servers.includes("*") ? "all of the internet" : printable(options.servers.join(", "));
	const question = `The fvm.toml of this project wants its VM to reach ${where}. Programs in the VM can send there what they see, such as your project.`;
	if (!ctx.hasUI) {
		process.stderr.write(`${question} It cannot, until you allow it in Pi's terminal interface.\n`);
		return without;
	}
	if (!(await ctx.ui.confirm("Allow internet access?", question))) {
		declined.add(wanted);
		return without;
	}
	writeFileSync(FILE, JSON.stringify({ ...approved, [root]: wanted }, undefined, "\t"), { mode: 0o600 });
	return options;
}
