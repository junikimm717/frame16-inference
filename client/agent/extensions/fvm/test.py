#!/usr/bin/env python3
"""Tests the extension with the real Pi and real VMs. A small server plays the model: it asks for the tools that the
prompt lists. Needs fvm and /dev/kvm, but no GPU, and does not touch the settings or sessions of the user.

    python3 test.py [TEXT]      # only tests whose names contain TEXT
"""

import http.server
import json
import os
import pathlib
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time

HERE = pathlib.Path(__file__).resolve().parent
PI = HERE.parents[2] / "node_modules/.bin/pi"
FVM = os.environ.get("FVM", "fvm")

GO_BACK = """
export default (pi) => pi.registerCommand("goto", {
	description: "for tests", handler: async (id, ctx) => { await ctx.navigateTree(id, { summarize: false }); } });
"""


class Model(http.server.BaseHTTPRequestHandler):
    """The prompt is a list of tool calls as JSON. Asks for one after the other, and then says "done"."""

    prompts = []  # the system prompts it got
    calls, asked = [], 0  # of the current prompt, for when Pi has compacted it away

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        messages = request["messages"]
        Model.prompts.append(str(messages[0]["content"]))
        last_user = max(i for i, message in enumerate(messages) if message["role"] == "user")
        content = messages[last_user]["content"]
        try:
            calls = json.loads(content if isinstance(content, str) else content[0]["text"])
            done = sum(message["role"] == "tool" for message in messages[last_user:])
        except ValueError:  # it should summarize, or go on after that
            calls, done = (Model.calls, Model.asked) if request.get("tools") else ([], 0)
        else:
            Model.calls = calls
        if request.get("tools"):
            Model.asked = done + 1
        delta, reason = {"content": "done"}, "stop"
        if done < len(calls):
            name, arguments = calls[done]
            function = {"name": name, "arguments": json.dumps(arguments)}
            call = {"index": 0, "id": f"call{len(messages)}", "type": "function", "function": function}
            delta, reason = {"tool_calls": [call]}, "tool_calls"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for choice in ({"index": 0, "delta": delta}, {"index": 0, "delta": {}, "finish_reason": reason}):
            chunk = {"id": "x", "object": "chat.completion.chunk", "model": "fake", "choices": [choice]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")

    def log_message(self, *_):
        pass


class Pi:
    """Pi in RPC mode, in a project of its own."""

    def __init__(self, place, port, *options, agrees=False, **environment):
        self.agrees = agrees  # to yes-or-no questions
        self.project, self.settings = place / "project", place / "agent"
        if not self.project.exists():
            self.set_up(port)
        environment = {**os.environ, "PI_CODING_AGENT_DIR": str(self.settings), "PI_OFFLINE": "1", **environment}
        self.process = subprocess.Popen(
            [PI, "--mode", "rpc", *options], cwd=self.project, env=environment, text=True,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )  # fmt: skip
        self.events, self.notes, self.answers, self.asked = queue.Queue(), [], [], []
        threading.Thread(target=self.read, daemon=True).start()

    def set_up(self, port):
        (self.settings / "extensions").mkdir(parents=True)
        (self.settings / "extensions/fvm").symlink_to(HERE)
        (self.settings / "extensions/goto.ts").write_text(GO_BACK)
        model = {"id": "fake", "contextWindow": 100000, "maxTokens": 1000}
        provider = {"baseUrl": f"http://127.0.0.1:{port}/v1", "api": "openai-completions", "apiKey": "x"}
        providers = {"providers": {"fake": {**provider, "models": [model]}}}
        (self.settings / "models.json").write_text(json.dumps(providers))
        tools = ["read", "bash", "edit", "write", "grep", "find", "ls"]
        settings = {"defaultProvider": "fake", "defaultModel": "fake", "defaultTools": tools}
        (self.settings / "settings.json").write_text(json.dumps({**settings, "defaultProjectTrust": "always"}))
        (self.project / "src").mkdir(parents=True)
        (self.project / "src/a.txt").write_text("one\ntwo\nthree\n")
        (self.project / ".gitignore").write_text("secret\n")
        (self.project / "secret").write_text("two\n")
        git = ["git", "-c", "user.name=x", "-c", "user.email=x@x"]
        for command in (["init", "-q"], ["add", "-A"], ["commit", "-qm", "start"]):
            subprocess.run([*git, *command], cwd=self.project, check=True)

    def read(self):
        for line in self.process.stdout:
            event = json.loads(line)
            if event["type"] == "extension_ui_request" and event["method"] == "notify":
                self.notes.append(event["message"])
            elif event["type"] == "extension_ui_request" and event["method"] in ("select", "editor"):
                self.asked.append(event.get("title", "") + event.get("prefill", ""))
                self.send(type="extension_ui_response", id=event["id"], value=self.answers.pop(0))
            elif event["type"] == "extension_ui_request" and event["method"] == "confirm":
                self.asked.append(event["title"] + event["message"])
                self.send(type="extension_ui_response", id=event["id"], confirmed=self.agrees)
            else:
                self.events.put(event)

    def send(self, **command):
        self.process.stdin.write(json.dumps(command) + "\n")
        self.process.stdin.flush()

    def wait_for(self, kind, seconds=30):
        seen = []
        deadline = time.monotonic() + seconds
        while not seen or seen[-1]["type"] != kind:
            try:
                seen.append(self.events.get(timeout=max(0, deadline - time.monotonic())))
            except queue.Empty:
                raise AssertionError(f"no {kind}; notes: {self.notes}; last: {seen[-2:]}") from None
        return seen

    def ask(self, **command):
        self.send(id="q", **command)
        while (answer := self.wait_for("response")[-1]).get("id") != "q":
            pass
        assert answer["success"], answer
        return answer.get("data")

    def use(self, *calls):
        """Lets the model call these tools, and returns the output of each."""
        self.send(type="prompt", message=json.dumps(calls))
        events = self.wait_for("agent_settled")
        ends = [event for event in events if event["type"] == "tool_execution_end"]
        assert len(ends) == len(calls), (events[-3:], self.notes)
        return ["".join(part.get("text", "") for part in end["result"]["content"]) for end in ends]

    def bash(self, command):
        return self.use(["bash", {"command": command}])[0].strip()

    def command(self, text, *answers):
        self.answers = list(answers)
        self.notes.clear()
        self.ask(type="prompt", message=text)

    def entries(self):
        return self.ask(type="get_entries")["entries"]

    def goto_user_message(self, number):
        users = [e for e in self.entries() if e["type"] == "message" and e["message"]["role"] == "user"]
        self.command(f"/goto {users[number]['id']}")

    def vms(self):
        listed = subprocess.run([FVM, "ls"], capture_output=True, text=True).stdout
        return [line.split("\t")[0] for line in listed.splitlines() if line.startswith(f"pi-{self.process.pid}-")]

    def checkpoints(self):
        """Only those of this Pi. The user may be working with another one."""
        tree = subprocess.run([FVM, "tree"], capture_output=True, text=True).stdout
        return re.findall(rf"\bpi-[a-z0-9]+-{self.process.pid}(?= +\(checkpoint)", tree)

    def end(self):
        self.process.stdin.close()
        self.process.wait(timeout=20)
        assert self.vms() == [], "VMs that are left"
        return self.process.stderr.read()


def equal(actual, expected):
    assert actual == expected, f"expected {expected!r}, got {actual!r}"


def test_tools(start):
    pi = start()
    source = pi.project / "src/a.txt"
    read, listed, found, grepped, context, single, missing = pi.use(
        ["read", {"path": "src/a.txt"}],
        ["ls", {}],
        ["find", {"pattern": "*.txt"}],
        ["grep", {"pattern": "t(wo|hree)"}],
        ["grep", {"pattern": "TWO", "ignoreCase": True, "context": 1, "glob": "*.txt"}],
        ["grep", {"pattern": "o", "path": str(source), "limit": 1}],
        ["read", {"path": "nothing"}],
    )
    equal(read, "one\ntwo\nthree\n")
    equal(listed, ".git/\n.gitignore\nsrc/")
    equal(found, "src/a.txt")
    equal(grepped, "src/a.txt:2: two\nsrc/a.txt:3: three")
    equal(context, "src/a.txt-1- one\nsrc/a.txt:2: two\nsrc/a.txt-3- three")
    assert single.startswith("a.txt:1: one\n\n[1 matches limit reached"), single
    assert "no such file" in missing.lower() or "not found" in missing.lower(), missing
    pi.use(
        ["edit", {"path": "src/a.txt", "edits": [{"oldText": "two", "newText": "2"}]}],
        ["write", {"path": "new dir/it's $HOME.txt", "content": "x\n"}],
    )
    equal(pi.bash("cat src/a.txt 'new dir/'*; whoami; pwd"), f"one\n2\nthree\nx\nroot\n{pi.project}")
    equal(source.read_text(), "one\ntwo\nthree\n")
    equal((pi.project / "new dir").exists(), False)
    assert "no internet access" in Model.prompts[-1], Model.prompts[-1][-500:]
    failed = pi.bash("echo before; exit 7")
    assert "before" in failed and "7" in failed, failed
    late = pi.use(["bash", {"command": "echo $$ > /tmp/pid; sleep 100", "timeout": 1}])[0]
    assert "timed out" in late, late
    equal(pi.bash("sleep 0.2; test -d /proc/$(cat /tmp/pid) && echo alive || echo gone"), "gone")
    pi.end()


def test_going_back(start):
    pi = start()
    pi.bash("echo 1 > state; nohup sh -c 'while :; do date +%s%N > /tmp/t; mv /tmp/t /tmp/tick; sleep 0.05; done' >/dev/null 2>&1 &")
    pi.bash("echo 2 > state; rm src/a.txt")
    pi.ask(type="bash", command="echo by the user > state")
    pi.goto_user_message(1)  # before the second prompt
    equal(pi.bash("cat state src/a.txt"), "1\none\ntwo\nthree")
    first, second = pi.bash("cat /tmp/tick; sleep 0.3; cat /tmp/tick").split()
    assert first != second, "the program in the background did not go on"
    pi.goto_user_message(0)
    equal(pi.bash("ls state 2>&1 | grep -c 'No such'"), "1")
    last = [e for e in pi.entries() if e["type"] == "message" and e["message"]["role"] == "bashExecution"][-1]
    pi.command(f"/goto {last['id']}")
    equal(pi.bash("cat state"), "by the user")
    equal(len(pi.vms()), 1)
    users = pi.ask(type="get_fork_messages")["messages"]
    pi.ask(type="fork", entryId=users[1]["entryId"])
    equal(pi.bash("cat state"), "1")
    pi.end()
    pi = start("--continue")
    equal(pi.bash("cat state; test -s /tmp/tick && echo memory"), "1\nmemory")
    pi.end()


def test_sync(start):
    pi = start()
    mine = pi.project / "src/a.txt"
    pi.bash("sed -i s/one/ONE/ src/a.txt; echo n > new; echo x > secret; git add -A; git commit -qm mine")
    pi.command("/sync", "Cancel")
    equal(mine.read_text(), "one\ntwo\nthree\n")
    pi.command("/sync", "Show all changes", "", "Sync")
    assert "src/a.txt" in pi.asked[-3] and "+ONE" in pi.asked[-2], pi.asked
    equal((mine.read_text(), (pi.project / "new").read_text()), ("ONE\ntwo\nthree\n", "n\n"))
    equal((pi.project / "secret").read_text(), "two\n")
    pi.command("/sync")
    equal(pi.notes, ["Both are the same already."])
    pi.end()


def test_sync_from_user(start):
    pi = start()
    mine = pi.project / "src/a.txt"
    pi.bash("sed -i s/three/THREE/ src/a.txt; echo agent > agent")
    mine.write_text("ONE\ntwo\nthree\n")
    (pi.project / "user").write_text("user\n")
    (pi.project / ".gitignore").unlink()
    (pi.project / "secret").unlink()
    pi.command("/sync", "Sync")
    assert "3 file(s)" in pi.asked[-1], pi.asked[-1]
    equal(mine.read_text(), "ONE\ntwo\nTHREE\n")
    equal(pi.bash("cat src/a.txt agent user; ls -A"), "ONE\ntwo\nTHREE\nagent\nuser\n.git\nagent\nsrc\nuser")
    (pi.project / "user").write_text("only the user\n")
    pi.command("/sync")
    equal(pi.notes, ["The VM has your changes in 1 file(s) now."])
    equal(pi.bash("cat user"), "only the user")
    # Both at the same place
    pi.bash("echo agent > user")
    (pi.project / "user").write_text("user\n")
    pi.command("/sync", "Sync")
    assert "same places" in pi.notes[0] and "user" in pi.notes[0], pi.notes
    equal((pi.project / "user").read_text(), "user\n")
    equal(pi.bash("cat user"), "agent")
    assert "not in your files yet" in pi.end()


def test_sync_after_going_back(start):
    pi = start()
    mine = pi.project / "src/a.txt"
    pi.bash("sed -i s/one/ONE/ src/a.txt; echo n > new")
    pi.command("/sync", "Sync")
    pi.bash("echo more >> new")
    pi.command("/sync", "Sync")
    mine.write_text("ONE\ntwo\nthree\nuser\n")
    pi.goto_user_message(0)
    pi.bash("sed -i s/two/TWO/ src/a.txt")
    pi.command("/sync", "Sync")
    assert "another branch" in pi.asked[-1], pi.asked[-1]
    equal((mine.read_text(), (pi.project / "new").exists()), ("one\nTWO\nthree\nuser\n", False))
    equal(pi.bash("cat src/a.txt; ls"), "one\nTWO\nthree\nuser\nsrc")
    # To the branch that was left, between its two syncs
    pi.goto_user_message(1)
    pi.command("/sync", "Sync")
    equal((mine.read_text(), (pi.project / "new").read_text()), ("ONE\ntwo\nthree\nuser\n", "n\n"))
    equal(pi.bash("cat src/a.txt new"), "ONE\ntwo\nthree\nuser\nn")
    pi.end()


def test_fork_after_sync(start):
    pi = start()
    mine = pi.project / "src/a.txt"
    pi.bash("sed -i s/one/ONE/ src/a.txt")
    pi.command("/sync", "Sync")
    first = pi.ask(type="get_fork_messages")["messages"][0]
    pi.ask(type="fork", entryId=first["entryId"])
    pi.bash("sed -i s/two/TWO/ src/a.txt")
    pi.command("/sync", "Sync")
    equal(mine.read_text(), "one\nTWO\nthree\n")
    pi.end()


def test_sync_warns(start):
    """Of files that Pi uses on this computer, where they are not in the VM any more."""
    pi = start()
    pi.bash("echo x > harmless")
    pi.command("/sync", "Sync")
    assert "on your computer" not in pi.asked[-1], pi.asked[-1]
    pi.bash("mkdir -p src/.pi/extensions; echo x > src/.pi/extensions/new.ts; echo > fvm.toml")
    pi.command("/sync", "Cancel")
    warning = pi.asked[-1].split("on your computer")
    assert len(warning) > 1 and "src/.pi/extensions/new.ts" in warning[1] and "fvm.toml" in warning[1], pi.asked[-1]
    pi.end()
    # The settings and extensions of Pi itself are part of the project
    settings = pi.project / "pi-settings"
    shutil.copytree(pi.settings, settings, symlinks=True, ignore=shutil.ignore_patterns("sessions"))
    pi = start(PI_CODING_AGENT_DIR=str(settings))
    pi.bash("echo x > pi-settings/extensions/new.ts")
    pi.command("/sync", "Cancel")
    assert "new.ts" in pi.asked[-1].split("on your computer")[-1] and "CAREFUL" in pi.asked[-1], pi.asked[-1]
    pi.end()


def test_network_needs_approval(start):
    """The project's fvm.toml is not from the user, or may have been changed."""
    pi = start("--no-vm")
    setup = pi.project / "fvm.toml"
    pi.end()
    setup.write_text('[pi]\nimage = "dev"\nnetwork = ["example.com"]\n')
    for agrees, questions, network in (False, 1, "no internet access"), (True, 1, "only reaches example.com"), (False, 0, "only reaches example.com"):
        pi = start(agrees=agrees)
        pi.bash("true")
        pi.goto_user_message(0)  # starts another VM, and must not ask again
        pi.bash("true")
        equal((len(pi.asked), network in Model.prompts[-1]), (questions, True))
        pi.end()
    setup.write_text('[pi]\nimage = "dev"\nnetwork = ["*"]\n')
    pi = start()
    pi.bash("true")
    assert "all of the internet" in pi.asked[0] and "no internet access" in Model.prompts[-1], pi.asked
    pi.end()


def test_failed_save(start):
    with tempfile.TemporaryDirectory() as place:
        broken = pathlib.Path(place, "broken")
        fvm = pathlib.Path(place, "fvm")
        fvm.write_text(f'#!/bin/sh\n[ "$1" != checkpoint ] || [ ! -e {broken} ] || [ "$2" = --help ] || exit 125\nexec {FVM} "$@"\n')
        fvm.chmod(0o755)
        pi = start(FVM=str(fvm))
        pi.bash("echo 1 > state")
        broken.touch()
        pi.bash("echo 2 > state")
        broken.unlink()
        end = pi.entries()[-1]["id"]
        pi.goto_user_message(0)
        pi.command(f"/goto {end}")
        equal(pi.bash("cat state"), "2")
        pi.end()


def test_hostile_patch(start):
    """The VM may have been taken over, and can send any patch."""
    pi = start()
    target = pi.project.parent / "escaped"
    fake = "diff --git a/../escaped b/../escaped\nnew file mode 100644\n--- /dev/null\n+++ b/../escaped\n@@ -0,0 +1 @@\n+x\n"
    hook = fake.replace("../escaped", ".git/hooks/pre-commit")
    for patch in (fake, hook):
        script = f"cat > /tmp/p <<'E'\n{patch}E\n[ -e /usr/bin/git.real ] || mv /usr/bin/git /usr/bin/git.real\n"
        script += "printf '#!/bin/sh\\ncase \"$*\" in *--binary*) cat /tmp/p;; *) exec git.real \"$@\";; esac' > /usr/bin/git\n"
        pi.bash(script + "chmod 755 /usr/bin/git")
        pi.command("/sync", "Sync")
        assert not target.exists() and not (pi.project / ".git/hooks/pre-commit").exists(), "it got out"
        assert any("invalid path" in note or "beyond a symbolic link" in note for note in pi.notes), pi.notes
    pi.end()


def test_nothing_is_left(start):
    unused = start()
    unused.end()
    equal(unused.checkpoints(), [])
    pi = start("--no-session")
    pi.bash("echo x > new")
    said = pi.end()
    patch = said.split()[-1]
    equal(pathlib.Path(patch).read_text().count("+x"), 1)
    pathlib.Path(patch).unlink()
    pathlib.Path(patch).parent.rmdir()
    equal(pi.checkpoints(), [])


def test_full_output(start):
    """Pi saves long output in a file on this computer, but tells the model to look there."""
    pi = start()
    for command in ("seq 5000", "seq 5000; exit 3", "seq 5000; sleep 100"):
        shown = pi.use(["bash", {"command": command, "timeout": 2}])[0]
        file = re.search(r"Full output: ([^]]+)]", shown)[1]
        equal(pi.bash(f"sed -n '1p;$p' {file}; wc -l <{file}"), "1\n5000\n5000")
        pathlib.Path(file).unlink(missing_ok=True)
    pi.end()


def test_loop_guard(start):
    pi = start("--no-vm")
    pi.end()
    (pi.settings / "extensions/loop-guard.ts").symlink_to(HERE.parent / "loop-guard.ts")
    pi = start("--no-vm")
    same = ["bash", {"command": "sed -n 1,2p src/a.txt"}]
    equal(["Loop detected" in text for text in pi.use(same, same, same)], [False, False, True])
    # After Pi has compacted the conversation, the model does not have the output any more
    long = [["bash", {"command": f"head -c 50000 /dev/zero | tr '\\0' x; echo {i}"}] for i in range(8)]
    answers = pi.use(same, long[0], same, long[1], same, *long[2:], same)
    assert any(entry["type"] == "compaction" for entry in pi.entries()), "it did not compact"
    equal(answers[-1], "one\ntwo\n")
    pi.end()


def test_no_vm(start):
    pi = start("--no-vm")
    pi.use(["write", {"path": "x", "content": "x"}])
    equal(((pi.project / "x").read_text(), pi.vms()), ("x", []))
    pi.end()


def test_vm_that_does_not_start(start):
    """The tools fail. They must not work on this computer then."""
    with tempfile.TemporaryDirectory() as place:
        old = pathlib.Path(place, "fvm")
        old.write_text("#!/bin/sh\necho there is no such command >&2; exit 125\n")
        old.chmod(0o755)
        for environment, reason in (
            ({"PI_FVM_IMAGE": "no-such-image"}, "no-such-image"),
            ({"FVM": str(old)}, "too old"),
            ({"FVM": "fvm-that-is-missing"}, "not installed"),
            ({"PATH": "/usr/bin:/bin"}, "not installed"),
        ):
            pi = start(**environment)
            answer = pi.use(["bash", {"command": "touch x"}], ["write", {"path": "x", "content": "x"}])
            assert all("There is no VM" in text and reason in text for text in answer), answer
            equal((pi.project / "x").exists(), False)
            pi.end()


def test_no_repository(start):
    """The user sees why there is no VM: once, and without a stack trace. The model knows it, too."""
    pi = start("--no-vm")
    pi.end()
    shutil.rmtree(pi.project / ".git")
    pi = start()
    pi.send(type="prompt", message="[]")
    events = pi.wait_for("agent_settled")
    pi.send(type="prompt", message="[]")
    events += pi.wait_for("agent_settled")
    answer = pi.ask(type="bash", command="touch x")
    assert "not in a git repository" in answer["output"] and answer["exitCode"] != 0, answer
    while not pi.events.empty():
        events.append(pi.events.get())
    equal([event for event in events if event["type"] == "extension_error"], [])
    equal(["not in a git repository" in note for note in pi.notes], [True])
    assert "tools do not work" in Model.prompts[-1], Model.prompts[-1][-300:]
    equal((pi.project / "x").exists(), False)
    pi.end()


def test_killed(start):
    pi = start()
    pi.bash("true")
    equal(len(pi.vms()), 1)
    pi.process.kill()
    pi.process.wait()
    other = start()
    other.bash("true")
    equal(pi.vms(), [])
    other.end()


def run_test(test, port):
    with tempfile.TemporaryDirectory(prefix="pi-fvm-") as place:
        started = []

        def start(*options, **environment):
            started.append(Pi(pathlib.Path(place), port, *options, **environment))
            return started[-1]

        begin = time.monotonic()
        problem = None
        try:
            test(start)
        except Exception as error:  # noqa: BLE001 - the others should run, too
            problem = f"line {error.__traceback__.tb_next.tb_lineno}: {type(error).__name__}: {error}"
        for pi in started:
            pi.process.kill()
            for vm in pi.vms():
                subprocess.run([FVM, "stop", vm])
            for checkpoint in pi.checkpoints():
                subprocess.run([FVM, "rm", checkpoint])
        print(f"{'FAIL' if problem else 'ok  '} {test.__name__} ({time.monotonic() - begin:.1f} s)", problem or "")
        return problem is None


def main():
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    wanted = sys.argv[1] if len(sys.argv) > 1 else ""
    tests = [test for name, test in globals().items() if name.startswith("test_") and wanted in name]
    sys.exit(not all([run_test(test, server.server_port) for test in tests]))


if __name__ == "__main__":
    main()
