#!/usr/bin/env python3
"""PreToolUse/Bash gate: block the `/commit` apply step until the code-reviewer
agent has approved the CURRENT working diff.

Approval is recorded as <git-dir>/code-review-ok containing the sha256 of
`git diff HEAD`. The orchestrator writes it after code-reviewer returns APPROVE;
if the diff changes afterward the hash no longer matches and the gate re-fires.

The diff and the marker are read in the repository the commit actually runs
in, which is not necessarily the session's cwd: work often happens in a git
worktree, and commit_helper.py takes `--repo <path>`. Each worktree has its own
git-dir, so its marker is separate from the main checkout's.

Shell is too rich to interpret safely, so the gate ALLOW-LISTS one command
shape and denies every other command that could run the helper's `apply`:

    [cd <dir> (&& | ;)]...  [SKIP_CODE_REVIEW=1] python3 <path>/commit_helper.py
        [--repo <dir>] [--plan-file <file>] apply [apply options]

- `cd` steps are followed from the payload's `cwd` (set by Claude Code, used
  only as the starting directory). `<dir>` must be absolute, `~`-based or start
  with `.`/`..` (so CDPATH can't redirect it), with no `$`, globs or backticks.
- Only `&&` and `;` (or newlines) may join steps: `||`, `&`, pipes, subshells,
  braces, redirections and keywords (`if`, `for`, `{`, ...) are denied, since
  each can make the helper run somewhere other than where the `cd`s point.
- Helper options are parsed exactly; unknown or abbreviated options (argparse
  would accept `--rep`) are denied, and option values are never read as flags.
  `--types` is deliberately unsupported (its nargs="+" would swallow the
  subcommand in a hand parse); a command using it is denied.
- The trigger is the helper's name after quote removal and glob/brace
  matching, not a raw substring. Glob/brace forms count only when the basename
  starts with the literal `commit` (so `ls *.py` is not mistaken for it). A
  guardrail, not a sandbox: a helper copied to another name, a path built from
  a variable, or a glob without that prefix (`*helper.py`, `[c]ommit_helper.py`)
  is not detected.
- Deliberate bypass: `SKIP_CODE_REVIEW=1` as an assignment directly in front of
  the helper (not anywhere in the command).
- Fail CLOSED: a parse failure on a command that mentions the helper and
  `apply`, any git/file error, or any unexpected exception denies. A helper
  `plan` call, or a command that never mentions the helper, is allowed.
- Emit JSON via json.dumps so a path with quotes can't break the output.
"""
import fnmatch
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys

HELPER = "commit_helper.py"
BYPASS = "SKIP_CODE_REVIEW=1"
SEPARATORS = {"&&", ";"}
PUNCTUATION = ";&|()<>"
INTERPRETER = re.compile(r"^(?:/\S*/)?python3?(?:\.\d+)?$")
GLOBAL_VALUE_OPTS = {"--repo", "--plan-file"}
APPLY_FLAGS = {"--confirmed", "--allow-sensitive", "--allow-protected", "--no-coauthor"}
APPLY_VALUE_OPTS = {"--coauthor"}


class Unresolvable(Exception):
    """The command is not the one shape the gate can check."""


def allow():
    sys.exit(0)


def deny(reason):
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "deny",
            "permissionDecisionReason": reason,
        }
    }))
    sys.exit(0)


def _tokenize(cmd):
    # Join backslash-newline continuations, then treat newlines like `;`.
    flat = cmd.replace("\\\n", " ").replace("\n", " ; ")
    try:
        lex = shlex.shlex(flat, posix=True, punctuation_chars=PUNCTUATION)
        lex.whitespace_split = True
        lex.commenters = ""  # a `#` word is rejected below, never silently cut
        return list(lex)
    except ValueError as exc:  # unbalanced quotes
        raise Unresolvable(str(exc)) from exc


def _segments(tokens):
    segs, cur = [], []
    for tok in tokens:
        if tok in SEPARATORS:
            segs.append(cur)
            cur = []
        elif tok and set(tok) <= set(PUNCTUATION):
            raise Unresolvable(f"'{tok}' is not allowed in a gated commit command")
        elif tok.startswith("#"):
            raise Unresolvable("comments are not allowed in a gated commit command")
        else:
            cur.append(tok)
    segs.append(cur)
    return [s for s in segs if s]


def _expand_home(token, cmd):
    """`~` expands only at the start of an unquoted word. shlex drops the
    quotes, so a quoted (`"~/x"`, `'~'`) or `--opt=~` tilde in the raw command
    makes any `~` path ambiguous: deny rather than resolve the wrong place."""
    if token.startswith("~"):
        if re.search(r"[\"'=]~", cmd):
            raise Unresolvable("quoted or `=` tilde paths are ambiguous")
        return os.path.expanduser(token)
    return token


def _plain_dir(token, cmd):
    if not token or token.startswith("-") or any(ch in token for ch in "$`*?[#"):
        raise Unresolvable(f"cannot resolve directory {token!r}")
    if not (
        token.startswith(("/", "~", "./", "../")) or token in (".", "..")
    ):
        # A bare relative name could be redirected by CDPATH.
        raise Unresolvable(f"use ./{token} or an absolute path, not {token!r}")
    return _expand_home(token, cmd)


def _is_helper_script(word):
    return os.path.basename(word) == HELPER


def parse(cmd, base):
    """Return (subcommand, workdir, bypass) for the allow-listed shape."""
    segs = _segments(_tokenize(cmd))
    if not segs:
        raise Unresolvable("empty command")
    *steps, last = segs

    cwd = base
    for seg in steps:
        if len(seg) != 2 or seg[0] != "cd":
            raise Unresolvable(
                "only plain `cd <dir>` steps may precede the commit helper"
            )
        cwd = os.path.normpath(os.path.join(cwd, _plain_dir(seg[1], cmd)))

    words = list(last)
    bypass = False
    if words and words[0] == BYPASS:
        bypass = True
        words.pop(0)
    if len(words) >= 2 and INTERPRETER.match(words[0]) and _is_helper_script(words[1]):
        args = words[2:]
    elif words and _is_helper_script(words[0]):
        args = words[1:]
    else:
        raise Unresolvable("the last step must be `python3 <path>/commit_helper.py ...`")

    repo = None
    i = 0
    while i < len(args):  # global options, then the subcommand
        arg = args[i]
        name, eq, value = arg.partition("=")
        if name in GLOBAL_VALUE_OPTS:
            if not eq:
                if i + 1 >= len(args):
                    raise Unresolvable(f"{name} without a value")
                value = args[i + 1]
                i += 1
            if name == "--repo":
                if repo is not None:
                    raise Unresolvable("--repo given twice")
                repo = value
            i += 1
            continue
        if arg.startswith("-"):
            raise Unresolvable(f"unsupported helper option {arg!r}")
        break
    if i >= len(args):
        raise Unresolvable("no helper subcommand")
    sub = args[i]
    if sub not in ("plan", "apply"):
        # `$X`, `a#b`, `$'\x61pply'` ... may still be `apply` to the shell.
        raise Unresolvable(f"unrecognised helper subcommand {sub!r}")
    if sub == "apply":
        rest = args[i + 1:]
        j = 0
        while j < len(rest):
            name, eq, _ = rest[j].partition("=")
            if rest[j] in APPLY_FLAGS:
                j += 1
            elif name in APPLY_VALUE_OPTS:
                j += 1 if eq else 2
            else:
                raise Unresolvable(f"unsupported apply argument {rest[j]!r}")
        if j > len(rest):
            raise Unresolvable("--coauthor without a value")

    workdir = cwd
    if repo is not None:
        if any(ch in repo for ch in "$`*?[{#"):
            raise Unresolvable(f"cannot resolve --repo {repo!r}")
        workdir = os.path.normpath(os.path.join(cwd, _expand_home(repo, cmd)))
    return sub, workdir, bypass


def is_approved(workdir):
    """True only if workdir's current `git diff HEAD` matches its marker.
    Fails closed on any git or file error."""
    try:
        gitdir = subprocess.run(
            ["git", "rev-parse", "--absolute-git-dir"],
            capture_output=True, text=True, cwd=workdir, check=True,
        ).stdout.strip()
        diff = subprocess.run(
            ["git", "diff", "HEAD"], capture_output=True, cwd=workdir, check=True,
        ).stdout
        if not gitdir:
            return False
        with open(os.path.join(gitdir, "code-review-ok")) as f:
            return f.read().strip() == hashlib.sha256(diff).hexdigest()
    except Exception:
        return False


def cannot_apply(cmd):
    """For a command outside the allow-listed shape: True only when it plainly
    cannot run the helper's `apply` (e.g. `grep foo commit_helper.py`). Any
    expansion, or `apply` in any form after shell quote removal, counts as
    possibly applying."""
    if "apply" in cmd or any(ch in cmd for ch in "$`\\{}*?["):
        return False
    try:
        return not any("apply" in tok for tok in _tokenize(cmd))
    except Unresolvable:
        return False


def mentions_helper(cmd):
    """True when the command may name the commit helper, after the shell's
    quote removal and glob/brace expansion: `commit_hel""per.py`,
    `commit_help\\er.py`, `commit_h*.py`, `commit_{helper,x}.py` all count."""
    if HELPER in cmd:
        return True
    try:
        tokens = _tokenize(cmd)
    except Unresolvable:
        return "commit" in cmd  # can't tokenize: be conservative
    for tok in tokens:
        name = os.path.basename(tok)
        if name == HELPER:
            return True
        # Globs/braces count only with a literal `commit` prefix, so ordinary
        # `ls *.py` or `git add *` are not mistaken for the helper.
        if name.startswith("commit") and (
            fnmatch.fnmatchcase(HELPER, name) or "{" in name
        ):
            return True
    return False


def gate(data):
    if not isinstance(data, dict):
        allow()
    ti = data.get("tool_input")
    cmd = ti.get("command") if isinstance(ti, dict) else None
    if cmd is None:
        allow()
    if not isinstance(cmd, str):
        deny("Review gate: unexpected non-string Bash command.")
    if not mentions_helper(cmd):
        allow()
    base = data.get("cwd") if isinstance(data.get("cwd"), str) and data.get("cwd") else os.getcwd()

    try:
        sub, workdir, bypass = parse(cmd, base)
    except Unresolvable as exc:
        if cannot_apply(cmd):
            allow()  # mentions the helper (e.g. reading it) but cannot commit
        deny(
            f"Review gate could not verify this commit command ({exc}). Run it "
            "as `cd <repo-or-worktree> && python3 <path>/commit_helper.py "
            "--plan-file <file> apply ...` (or pass --repo <dir>), joined only "
            "by `&&` or `;`, so the gate can check that repository's approved diff."
        )

    if sub != "apply" or bypass:
        allow()
    if is_approved(workdir):
        allow()
    deny(
        f"code-reviewer has not approved the current diff in {workdir}. Run the "
        "code-reviewer agent on that working diff; after it returns APPROVE, "
        "record approval with:  "
        f'cd {shlex.quote(workdir)} && git diff HEAD | sha256sum | cut -d " " -f1 '
        '> "$(git rev-parse --git-dir)/code-review-ok"  '
        "then retry the commit. Bypass intentionally with SKIP_CODE_REVIEW=1 "
        "directly in front of the helper command."
    )


def main():
    try:
        data = json.loads(sys.stdin.read())
    except Exception:
        # Can't parse the payload — not our place to block.
        allow()
    try:
        gate(data)
    except SystemExit:
        raise
    except Exception as exc:  # never fail open on a bug in this hook
        deny(f"Review gate error ({type(exc).__name__}); commit blocked.")


if __name__ == "__main__":
    main()
