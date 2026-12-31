"""Runs an agent once with settings that aren't saved yet, and says after each step what came out.

In the project's own Python: the request comes in as JSON, and each line that starts with PREFIX is something that happened.
Results stay in memory. The model is really asked and tools are really used; approvals are taken as given.
"""
import inspect
import json
import logging
import os
import re
import sys
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from read_knowledge_base import fill_env, library_class  # noqa: E402

PREFIX = "@@TRY "
KEEP = ("asset_name_prefix", "steps", "personas", "agents", "policy", "context_notes", "llm_resource_key", "run_input_tag")
_SECRET = re.compile(r"(KEY|TOKEN|SECRET|PASSW|CREDENTIAL|DSN|WEBHOOK)", re.I)
LONGEST = 40_000
MOST_KEPT = 2_000_000
AGAIN = "Carry on from your last answer. Use what you already found, and look things up again only when this needs it. Then give the whole answer again, not only what changed."


def tell(**what):
    sys.__stdout__.write(PREFIX + json.dumps(what, default=str) + "\n")
    sys.__stdout__.flush()


def to_keep(result):
    """All of a step's result, unless it's too big to hold on to."""
    text = json.dumps(result, default=str)
    return {"kept": json.loads(text)} if len(text) <= MOST_KEPT else {}


def without_secrets(text):
    for name, value in os.environ.items():
        if _SECRET.search(name) and len(value) >= 8:
            text = text.replace(value, "…")
    return text


def reason(error):
    """The first real problem, without the wrapping that Dagster and async code put around it."""
    while True:
        inner = getattr(error, "exceptions", None)
        if inner:
            error = inner[0]
        elif type(error).__module__.startswith("dagster") and error.__cause__ is not None:
            error = error.__cause__
        else:
            break
    return without_secrets(str(error) or type(error).__name__)[:1500]


def tools_of(result):
    calls = result.get("tool_call_trace") or []
    return [str(c["tool_name"]) for c in calls if isinstance(c, dict) and c.get("tool_name") and not str(c.get("phase")).startswith("finalize")]


def on_a_plan(step, result):
    """What it used when nothing was billed for it: a Claude, ChatGPT or Vibe plan. The price is what it would have been with a key, when that is told."""
    plan = result.get("on_claude_plan") if step.get("op") == "claude_code" else step.get("op") in ("codex", "vibe") and not step.get("api_key_env_var")
    return {"plan": True, "price": result.get("price_without_plan_usd")} if plan and not result.get("skipped") else {}


def keep_talking(module, request, steps):
    """Has Claude Code keep its conversation, so a step can be answered instead of started over. What each step's one is, by its id."""
    talks = {}
    command = module.get("_claude_code_command")
    if command is None or "--no-session-persistence" not in inspect.getsource(command):
        return talks
    folders = {s["id"]: s for s in steps if s.get("op") == "claude_code" and not s.get("repository")}

    def kept(step, *args, **more):
        cmd, name = command(step, *args, **more), step.get("id")
        if name not in folders:
            return cmd
        cmd = [c for c in cmd if c != "--no-session-persistence"]
        if request.get("reply") and name == request["only"]:
            return cmd + ["--resume", request["talk"]["session"]]
        made = request.get("talk_folder")
        folder = folders[name]["working_directory"]
        talks[name] = {"session": str(uuid.uuid4()), "folder": folder, "made": made if folder == made else None, "account": step.get("claude_account_folder")}
        tell(step=name, state="running", talk=talks[name])  # now, so that a stopped try is tidied up too
        return cmd + ["--session-id", talks[name]["session"]]

    module["_claude_code_command"] = kept
    if request.get("reply"):
        talks[request["only"]] = request["talk"]
    return talks


def answered(step, talk):
    """The same step, told only what the person says: it knows the rest."""
    gone = ("prompt_template", "inputs", "when")
    return {**{k: v for k, v in step.items() if k not in gone}, "source": "source", "system_prompt": AGAIN, "working_directory": talk["folder"]}


MOST_FILES, FILE_TEXT = 12, 8_000


def only_here(copy_class):
    """Trying never changes the repository on GitHub: what it did is looked at, and its pull request is only played."""
    def changed(self, text):
        try:
            with open(os.path.join(self.folder, ".git", "config"), "wb") as f:
                f.write(self._settings)  # as it was, whatever the step did to it
            base = getattr(self, "start", None) or self.before[getattr(self, "main", None) or self.branch]
            self._run("add", "--all", cwd=self.folder)
            rows = [r.split("\t", 2) for r in self._run("diff", "--cached", "--numstat", "--no-renames", "-z", base, cwd=self.folder).stdout.split("\0") if r]
            files = []
            for added, removed, path in rows:
                here = self._run("show", f":{path}", cwd=self.folder, check=False) if added != "-" and len(files) < MOST_FILES else None
                files.append({"path": path, "added": int(added) if added != "-" else None, "removed": int(removed) if removed != "-" else None,
                              "text": without_secrets(here.stdout)[:FILE_TEXT] if here is not None and not here.returncode else None})
            pull = getattr(self, "pull", None)
            return {"tried_files": files, **({"pull_request_state": pull["state"]} if pull else {})}
        except Exception:  # noqa: BLE001 -- its answer is still worth showing
            return {}

    def opened(self, title, body="", branch=None):
        branch = branch or self.chosen or self._run("branch", "--show-current", cwd=self.folder).stdout.strip()
        if self.chosen and branch != self.chosen:
            raise ValueError(f"Only branch {self.chosen} may be saved.")
        if not branch or branch == self.main:
            raise ValueError(f"Commit on a branch of its own first, not on {self.main}.")
        if branch not in self._heads():
            raise ValueError(f"There is no pushed branch {branch!r}. Commit, then: git push origin {branch}")
        self.pull = {"number": 0, "url": f"https://github.com/{self.repo}/pull/0", "state": "open", "branch": branch, "title": title}
        return f"This is a try, so nothing is on GitHub. Go on as if the pull request is open, at {self.pull['url']}"

    def merged(self):
        if not self.pull:
            raise ValueError("Open the pull request first, with open_pull_request.")
        self.pull["state"] = "merged"
        ref = f"refs/heads/{self.main}"
        if not self._run("merge-base", "--is-ancestor", ref, f"refs/heads/{self.pull['branch']}", cwd=self.hub, check=False).returncode:
            self._run("update-ref", ref, f"refs/heads/{self.pull['branch']}", cwd=self.hub)  # so that it can pull it
        return f"This is a try, so nothing is on GitHub. Go on as if it is merged into {self.main}."

    copy_class.save = changed
    if hasattr(copy_class, "open_pull_request"):
        copy_class.open_pull_request, copy_class.merge_pull_request = opened, merged


def module_of(cls):
    """The names the component's own code uses."""
    module = sys.modules.get(cls.__module__)
    if module is not None and hasattr(module, "_run_step"):
        return vars(module)
    return inspect.unwrap(cls.build_defs).__globals__


def where_steps_are():
    """What a tool gets to find the project's saved connections with: some look one up by its name in the files next to them."""
    from types import SimpleNamespace
    folders = sorted(p for p in Path.cwd().glob("src/*/defs") if p.is_dir()) or sorted(p for p in Path.cwd().glob("*/defs") if p.is_dir())
    return SimpleNamespace(path=folders[0]) if folders else None


def resources_for(needed, components, files_folder=None):
    """Only the connections and tools the agent names, so the rest of the project needn't load."""
    from importlib import import_module
    made, here = {}, where_steps_are()
    needed, before = set(needed), None
    while before != needed:  # a tool can name a connection of its own, such as the database whose tables it reads
        before = set(needed)
        needed |= {v for c in components if c["key"] in before for k, v in c["attributes"].items() if k.endswith("_resource_key") and isinstance(v, str)}
    for c in components:
        if c["key"] not in needed:
            continue
        try:
            cls = library_class(c["type"])
        except AttributeError:
            module, _, name = c["type"].rpartition(".")
            cls = getattr(import_module(module), name)
        given = {k: v for k, v in fill_env(c["attributes"]).items() if k in cls.model_fields and v not in (None, "")}
        if files_folder and "files_dir" in cls.model_fields:  # what a try draws or writes goes with the try
            given["files_dir"] = files_folder
        made.update(cls(**given).build_defs(here).resources or {})
    return made


def main():
    request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    logging.disable(logging.CRITICAL)
    try:
        import dagster as dg

        cls = library_class("AgenticPipelineComponent")
        attributes = {k: v for k, v in fill_env(request["attributes"]).items() if k in KEEP and k in cls.model_fields and v not in (None, "")}
        steps = [{**s, "mode": "wait", "wait_seconds": 0} if s.get("op") == "approve" else s for s in attributes["steps"]]
        if request.get("talk_folder"):
            steps = [{**s, "working_directory": request["talk_folder"]} if s.get("op") == "claude_code" and not s.get("working_directory") and not s.get("repository") else s for s in steps]
        if request.get("reply"):
            steps = [answered(s, request["talk"]) if s["id"] == request["only"] else s for s in steps]
        ids = [s["id"] for s in steps]
        attributes.update(steps=steps, outputs={"assets": ids}, source={"kind": "literal", "text": request["reply"]} if request.get("reply") else request["source"])
        defs = cls(**attributes).build_defs(None)
        assets = [a for a in defs.assets or [] if isinstance(a, dg.AssetsDefinition)]

        module = module_of(cls)
        run_step, source_text, depth = module["_run_step"], module["_get_source_text"], []
        talks = keep_talking(module, request, steps)
        if "_GitHubCopy" in module:
            only_here(module["_GitHubCopy"])

        def watched(step, state, context):
            if depth or step.get("id") not in ids:
                return run_step(step, state, context)
            began, name, note = time.time(), step["id"], None
            if request.get("only") and name != request["only"]:
                state[name] = request["kept"].get(name) or {"text": "", "op": step.get("op"), "skipped": True}
                return None
            tell(step=name, state="running")
            depth.append(name)
            try:
                held = step.get("op") == "invoke_component" and step.get("component_type") not in request["components_that_run"]
                # A guard on the step still decides whether it is reached at all.
                if (step.get("op") == "approve" or held) and (not step.get("when") or module["_when_ok"](step["when"], state)[0]):
                    state[name] = {"text": source_text(state, step.get("source", "source")), "op": step["op"], "approved": True, "status": "approved"}
                    note = "Not run here, because it may change something outside this project." if held else "Taken as approved."
                else:
                    run_step(step, state, context)
            except BaseException as e:
                tell(step=name, state="failed", error=reason(e), seconds=round(time.time() - began, 1))
                raise
            finally:
                depth.pop()
            result = state.get(name) or {}
            files = result.pop("tried_files", None)
            if step.get("repository"):
                pull = {"open": " It would have opened a pull request", "merged": " It would have opened a pull request and merged it"}.get(result.get("pull_request_state"))
                note = f"It worked on a copy. Nothing was saved to GitHub: only a real run does that.{f'{pull}.' if pull else ''}"
            text = without_secrets(str(result.get("text") or ""))
            spend = result.get("agentic_spend") or {}
            tell(step=name, state="skipped" if result.get("skipped") else "done", seconds=round(time.time() - began, 1), note=note,
                 text=text[:LONGEST], cut=len(text) > LONGEST, tools=tools_of(result), files=files, cost=spend.get("cost_usd"), tokens=spend.get("tokens") or None, **on_a_plan(step, result),
                 picked=next((str(result[k]) for k in ("outcome", "selected_specialist", "label") if result.get(k)), None), talk=talks.get(name), **to_keep(result))

        module["_run_step"] = watched
        needed = set().union(*(a.required_resource_keys for a in assets))
        tag = attributes.get("run_input_tag") or "agentic/input"
        with dg.DagsterInstance.ephemeral() as instance:
            done = dg.materialize(assets, resources=resources_for(needed, request["resources"], request.get("files_folder")), instance=instance, raise_on_error=False,
                                  tags={tag: request["text"]} if request.get("text") else None)
        failed = next((e for e in done.all_events if e.is_failure and e.is_step_event), None) if not done.success else None
        problem = None
        if not done.success:
            info = getattr(getattr(failed, "event_specific_data", None), "error", None)
            while getattr(info, "cause", None):
                info = info.cause
            problem = without_secrets(str(getattr(info, "message", "") or "It stopped before the end."))[:1500].strip()
        tell(finished=True, ok=done.success, error=problem)
    except BaseException as e:  # noqa: BLE001 -- whatever it is, the person waits for an answer
        tell(finished=True, ok=False, error=reason(e))
    os._exit(0)  # a tool server that won't stop must not keep this process


if __name__ == "__main__":
    main()
