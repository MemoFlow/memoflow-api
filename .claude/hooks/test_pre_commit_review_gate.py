#!/usr/bin/env python3
"""Regression tests for pre-commit-review-gate.py.

Run: python3 .claude/hooks/test_pre_commit_review_gate.py

Builds throwaway git repos: `base` (the session cwd, dirty, unapproved), `A`
(dirty, approved marker) and `U` (dirty, no marker). Every case states whether
the hook must allow or deny; any command that could run the helper's `apply`
somewhere other than an approved repo must deny.
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unittest

HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "pre-commit-review-gate.py")
P = "python3 ~/.claude/skills/commit/scripts/commit_helper.py"
H = f"{P} --plan-file /x.json apply --confirmed"


# Isolate from the machine's git config (signing, hooks, default branch).
GIT_ENV = {**os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}


def _git(cwd, *args):
    subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, env=GIT_ENV)


def _make_repo(path, approved):
    os.makedirs(path)
    _git(path, "init", "-q")
    _git(path, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q",
         "--allow-empty", "-m", "init")
    with open(os.path.join(path, "f.txt"), "w") as f:
        f.write("x\n")
    _git(path, "add", "-N", "f.txt")
    if approved:
        diff = subprocess.run(["git", "diff", "HEAD"], cwd=path, check=True,
                              capture_output=True, env=GIT_ENV).stdout
        gitdir = subprocess.run(["git", "rev-parse", "--absolute-git-dir"], cwd=path,
                                check=True, capture_output=True, text=True,
                                env=GIT_ENV).stdout.strip()
        with open(os.path.join(gitdir, "code-review-ok"), "w") as f:
            f.write(hashlib.sha256(diff).hexdigest() + "\n")


class GateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = cls.tmp.name
        cls.base = os.path.join(root, "base")
        _make_repo(cls.base, approved=False)
        _make_repo(os.path.join(root, "A"), approved=True)
        _make_repo(os.path.join(root, "U"), approved=False)
        cls.abs_a = os.path.join(root, "A")
        cls.plan = os.path.join(root, "plan.json")
        with open(cls.plan, "w") as f:
            f.write("{}")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def decide(self, cmd=None, payload=None):
        body = payload if payload is not None else {"tool_input": {"command": cmd}, "cwd": self.base}
        p = subprocess.run([sys.executable, HOOK], input=json.dumps(body),
                           capture_output=True, text=True, cwd="/", env=GIT_ENV)
        self.assertEqual(p.returncode, 0, p.stderr)
        return "deny" if '"deny"' in p.stdout else "allow"

    def check(self, cases):
        for name, cmd, want in cases:
            with self.subTest(name):
                self.assertEqual(self.decide(cmd), want, cmd)

    def test_supported_shapes(self):
        a = self.abs_a
        self.check([
            ("cd approved", f"cd ../A && {H}", "allow"),
            ("abs cd approved", f"cd {a} && {H}", "allow"),
            ("--repo", f"{P} --repo ../A --plan-file /x.json apply --confirmed", "allow"),
            ("--repo=", f"{P} --repo={a} apply --confirmed", "allow"),
            ("newline", f"cd ../A\n{H}", "allow"),
            ("continuation keeps --repo", f"{P} \\\n --repo ../A \\\n apply --confirmed", "allow"),
            ("coauthor with spaces", f'cd ../A && {H} --coauthor "Co-Authored-By: X <x@y>"', "allow"),
            ("coauthor value --repo", f"cd ../A && {H} --coauthor --repo", "allow"),
            ("unapproved worktree", f"cd ../U && {H}", "deny"),
            ("session cwd unapproved", H, "deny"),
            ("not a repo", f"cd / && {H}", "deny"),
            ("real plan file", f"cd ../A && {P} --plan-file {self.plan} apply --confirmed", "allow"),
            ("--types unsupported", f"cd ../A && {P} --types feat apply", "deny"),
        ])

    def test_session_cwd_is_a_worktree(self):
        body = {"tool_input": {"command": H}, "cwd": self.abs_a}
        self.assertEqual(self.decide(payload=body), "allow")

    def test_helper_name_evasion(self):
        self.check([
            ("split-quoted name", f"cd ../U && python3 ~/x/commit_hel\"\"per.py apply", "deny"),
            ("backslash in name", f"cd ../U && python3 ~/x/commit_help\\er.py apply", "deny"),
            ("glob ?", f"cd ../U && python3 ~/x/commit_help?r.py apply", "deny"),
            ("glob []", f"cd ../U && python3 ~/x/commit_helper.p[y] apply", "deny"),
            ("glob *", f"cd ../U && python3 ~/x/commit_h*.py apply", "deny"),
            ("brace", f"cd ../U && python3 ~/x/commit_{{helper,x}}.py apply", "deny"),
            ("brace apply", f"cd ../U && {P} --plan-file /x.json a{{pply,pply}}", "deny"),
            ("glob apply", f"cd ../U && {P} --plan-file /x.json ap?ly", "deny"),
        ])

    def test_tilde_quoting(self):
        self.check([
            ("quoted tilde cd", f'cd "~/A" && {H}', "deny"),
            ("single-quoted tilde", f"cd '~' && {H}", "deny"),
            ("--repo=~", f"{P} --repo=~/A apply --confirmed", "deny"),
        ])

    def test_pass_through(self):
        self.check([
            ("plan", f"cd ../U && {P} --plan-file /x.json plan", "allow"),
            ("unrelated", "git status", "allow"),
            ("reading the helper", "grep -nE 'add_argument|x' ~/.claude/skills/commit/scripts/commit_helper.py", "allow"),
            ("bypass", f"cd ../U && SKIP_CODE_REVIEW=1 {H}", "allow"),
            ("glob ls", "ls *.py", "allow"),
            ("glob dir", "ls src/*", "allow"),
            ("git add star", "git add *", "allow"),
            ("brace unrelated", "cp a.{ts,js} /tmp/", "allow"),
        ])

    def test_bypass_misuse(self):
        self.check([
            ("bypass in echo", f"echo SKIP_CODE_REVIEW=1; cd ../U && {H}", "deny"),
            ("bypass =10", f"cd ../U && SKIP_CODE_REVIEW=10 {H}", "deny"),
        ])

    def test_trigger_evasion(self):
        self.check([
            ("trailing ;", f"cd ../U && {H};", "deny"),
            ("quoted", f'cd ../U && {P} "apply"', "deny"),
            ("split quotes", f'cd ../U && {P} ap""ply', "deny"),
            ("apply&&", f"cd ../U && {P} apply&&true", "deny"),
            ("variable", f"cd ../U && {P} $X", "deny"),
            ("ansi-c", f"cd ../U && {P} $'\\x61pply'", "deny"),
            ("hash word", f"cd ../U && {P} a#b --repo ../A apply", "deny"),
        ])

    def test_wrong_directory(self):
        self.check([
            ("subshell", f"(cd ../A && {H})", "deny"),
            ("brace group", f"{{ cd ../A; {H}; }}", "deny"),
            ("if block", f"if true; then cd ../A; {H}; fi", "deny"),
            ("bang", f"! cd ../A; {H}", "deny"),
            ("builtin cd", f"builtin cd ../U && {H}", "deny"),
            ("command cd", f"command cd ../U && {H}", "deny"),
            ("env -C", f"env -C ../U {H}", "deny"),
            ("sh -c", f"sh -c 'cd ../U && {H}'", "deny"),
            ("eval", f"eval 'cd ../U'; {H}", "deny"),
            ("background cd", f"cd ../A & {H}", "deny"),
            ("|| chain", f"cd ../U || cd ../A && {H}", "deny"),
            ("false && cd", f"false && cd ../A; {H}", "deny"),
            ("earlier mention", f"echo commit_helper.py; cd ../A && {H}", "deny"),
            ("pipe", f"cd ../A | true && {H}", "deny"),
            ("var cd", f"cd $WT && {H}", "deny"),
            ("cd -", f"cd - && {H}", "deny"),
            ("bare relative (CDPATH)", f"cd A && {H}", "deny"),
            ("CDPATH assignment", f"CDPATH=.. cd A && {H}", "deny"),
            ("GIT_DIR", f"cd ../A && GIT_DIR=/other/.git {H}", "deny"),
            ("abbreviated --rep", f"cd ../U && {P} --rep ../A apply", "deny"),
            ("--repo twice", f"{P} --repo ../A --repo ../U apply", "deny"),
            ("comment line", f"# note\ncd ../U\n{H}", "deny"),
            ("redirect", f"cd ../A && {H} 2>&1", "deny"),
        ])

    def test_malformed_payloads(self):
        self.assertEqual(self.decide(payload={"tool_input": {"command": ["commit_helper.py", "apply"]},
                                              "cwd": self.base}), "deny")
        self.assertEqual(self.decide(payload={"tool_input": {"command": H}}), "deny")
        self.assertEqual(self.decide(payload={"tool_input": {"description": "x"}}), "allow")


if __name__ == "__main__":
    unittest.main(verbosity=1)
