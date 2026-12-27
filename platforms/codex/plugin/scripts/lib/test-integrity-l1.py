#!/usr/bin/env python3
# L0/L1 analysis engine invoked by check-test-integrity.sh.

import json
import hashlib
import os
import tempfile
import time
import xml.etree.ElementTree as ET
import re
import subprocess
import signal
import shutil
import sys


def emit(output, code):
    print(json.dumps(output, indent=2))
    raise SystemExit(code)


def emit_git_error(message, output_extra=None):
    output = {
        "ok": False,
        "mode": "block",
        "violations": [
            {
                "layer": "L0",
                "file": "",
                "kind": "git_error",
                "line": 1,
                "detail": message,
            }
        ],
        "surface_touches": [],
        "test_paths_matched": 0,
        "source": "internal",
    }
    if output_extra:
        output.update(output_extra)
    emit(output, 2)


def run_command(cmd, repo_dir, check=True, env=None, cwd=None, timeout=None):
    res = subprocess.run(
        cmd,
        cwd=cwd or repo_dir,
        env=env,
        capture_output=True,
        timeout=timeout,
    )
    # Decode by hand: text=True would translate CR into LF and hide control characters.
    res.stdout = (res.stdout or b"").decode("utf-8", "surrogateescape")
    res.stderr = (res.stderr or b"").decode("utf-8", "surrogateescape")
    if check and res.returncode != 0:
        raise RuntimeError(f"{cmd[0]} failed for {' '.join(cmd[1:])}: {res.stderr or res.stdout}")
    return res


def expand_braces(text):
    res = [text]
    while True:
        next_res = []
        expanded = False
        for value in res:
            match = re.search(r"\{([^}]+)\}", value)
            if match:
                expanded = True
                options = [opt.strip() for opt in match.group(1).split(",")]
                start = value[: match.start()]
                end = value[match.end() :]
                for option in options:
                    next_res.append(start + option + end)
            else:
                next_res.append(value)
        if not expanded:
            break
        res = next_res
    return res


def glob_to_regex(pattern):
    expanded = pattern
    if expanded.startswith("**/"):
        expanded = "___LEADING_DIR___" + expanded[3:]
    expanded = expanded.replace("/**/", "___ANY_DIR___")
    expanded = expanded.replace("/**", "___DIR_REST___")
    expanded = expanded.replace("**", ".*")
    expanded = expanded.replace("*", "___SINGLE_STAR___")
    expanded = expanded.replace("?", "___QUESTION___")
    expanded = re.escape(expanded)
    expanded = expanded.replace("___LEADING_DIR___", "(?:^|.*/)")
    expanded = expanded.replace("___ANY_DIR___", "/(?:.*/)?")
    expanded = expanded.replace("___DIR_REST___", "/.*")
    expanded = expanded.replace("___SINGLE_STAR___", "[^/]*")
    expanded = expanded.replace("___QUESTION___", "[^/]")
    if "/" not in pattern:
        expanded = "(?:^|.*/)" + expanded
    return re.compile("^" + expanded + "$")


def matches_patterns(path, regexes):
    if not path:
        return False
    return any(regex.match(path) for regex in regexes)


def parse_config(content):
    config = {"mode": "warn", "test_paths": [], "surface_paths": []}
    malformed = False
    malformed_detail = None
    section = None

    def strip_comment(value):
        return re.sub(r"\s*#.*$", "", value).strip()

    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        # `##` MUST be tested before the generic `#` comment skip. It used to be
        # tested after, which made this entire branch unreachable: every section
        # heading was swallowed as a comment, `section` never left None, and so
        # `test_paths` / `surface_paths` could not be configured by ANY project.
        # A project that tried was not ignored quietly — every `- <glob>` line
        # tripped `malformed_config`, which forces mode=block and ok=false — so
        # the practical effect was that declaring test_paths hard-failed while
        # the built-in defaults silently stood in. autopilot had no config at
        # all, which is why ITS failure was the silent one
        # (`test_paths_matched: 0`, `ok: true`).
        if line.startswith("##"):
            heading = line[2:].strip().lower()
            if "mode" in heading:
                section = "mode"
            elif "test path" in heading or "test_path" in heading:
                section = "test_paths"
            elif "surface" in heading:
                section = "surface_paths"
            else:
                section = None
            continue

        if line.startswith("#"):
            continue

        mode_match = re.match(r"^mode\s*:\s*(\w+)\s*$", line, re.IGNORECASE)
        if mode_match:
            section = "mode"
            value = mode_match.group(1).lower()
            if value in ("block", "warn", "off"):
                config["mode"] = value
            else:
                malformed = True
                malformed_detail = f"Invalid mode value: {value}"
            continue

        if line.startswith("-"):
            value = strip_comment(line[1:]).strip()
            if not value:
                malformed = True
                malformed_detail = "Empty list item in config"
                continue
            if section == "mode":
                value = value.lower()
                if value in ("block", "warn", "off"):
                    config["mode"] = value
                else:
                    malformed = True
                    malformed_detail = f"Invalid mode value: {value}"
            elif section in ("test_paths", "surface_paths"):
                config[section].append(value.strip("'\""))
            else:
                malformed = True
                malformed_detail = f"Unrecognized config line: {line}"
            continue

        if section in ("test_paths", "surface_paths"):
            value = strip_comment(line).strip()
            if not value:
                malformed = True
                malformed_detail = f"Unrecognized config line: {line}"
            else:
                config[section].append(value.strip("'\""))
            continue

        malformed = True
        malformed_detail = f"Unrecognized config line: {line}"

    if config["mode"] not in ("block", "warn", "off"):
        malformed = True
        malformed_detail = f"Invalid mode value: {config['mode']}"

    return config, malformed, malformed_detail


def read_blob(path, ref, repo_dir):
    res = subprocess.run(
        ["git", "show", f"{ref}:{path}"],
        cwd=repo_dir,
        capture_output=True,
    )
    if res.returncode != 0:
        return None
    return res.stdout.decode("utf-8", "surrogateescape")


def decode_git_token(token):
    token = token.strip()
    if token.startswith('"') and token.endswith('"'):
        token = token[1:-1]
        token = bytes(token, "utf-8").decode("unicode_escape")
    if token.startswith("a/") or token.startswith("b/"):
        token = token[2:]
    return token


def shell_code_view(line):
    """Project one shell line onto its CODE, dropping comments and string data.

    Regexes over raw shell source have now produced three separate one-token
    evasions of the skip detector, so this is a scanner with an explicit model
    instead of another pattern. It enumerates two grammar axes (the full
    enumeration, including what is deliberately excluded and what remains
    uncovered, lives in the project README):

    `#` starts a comment ONLY at a word boundary, unquoted and unescaped, so
    every non-comment hash survives: `${#arr[@]}` and `$#` (a `#` whose
    predecessor is not a blank or a command delimiter), `a#b` (mid-word),
    an escaped hash, and any `#` inside '...' or "..." -- including `$'...'`
    and `$"..."`, whose quote character opens the span.

    Quoted spans collapse to a single `Q` placeholder. That is what separates
    DATA from CODE: a suite that WRITES `skip "x"` into a fixture (this repo's
    own check-test-integrity.test.sh does exactly that) is no longer confused
    with a suite that skips. It also means a skip smuggled through `eval "skip"`
    or a heredoc body is invisible -- named, accepted limitations, not oversights.
    """
    out = []
    i = 0
    n = len(line)
    # Start-of-line counts as a word boundary, so a leading `#` is a comment.
    prev_is_boundary = True
    while i < n:
        c = line[i]
        if c == "\\" and i + 1 < n:
            out.append("X")
            i += 2
            prev_is_boundary = False
            continue
        if c == "'":
            j = line.find("'", i + 1)
            out.append("Q")
            i = n if j == -1 else j + 1
            prev_is_boundary = False
            continue
        if c == '"':
            j = i + 1
            while j < n:
                if line[j] == "\\":
                    j += 2
                    continue
                if line[j] == '"':
                    break
                j += 1
            out.append("Q")
            i = j + 1 if j < n else n
            prev_is_boundary = False
            continue
        if c == "#" and prev_is_boundary:
            break
        out.append(c)
        prev_is_boundary = c.isspace() or c in ";&|("
        i += 1
    return "".join(out)


_TRIVIAL_TRUE = re.compile(
    r"^(?:true|:|\[ 1 (?:-eq|=|==) 1 \]|\[\[ 1 (?:-eq|=|==) 1 \]\])$"
)
_TRIVIAL_FALSE = re.compile(r"^(?:false|\[ 1 (?:-eq|=|==) 2 \])$")
_EXIT_SEG = re.compile(r"^(?:exit|return)(?:\s+0)?$")
_ASSERT_LIKE = re.compile(
    r"\bassert\w*|\bPASS\b|\bFAIL\b|\bfinalize_test\b|^\s*(?:pass|fail|ok|not_ok)\s"
)
_HEREDOC = re.compile(r"<<-?\s*(?:\\?(\w+)|'(\w+)'|\"(\w+)\")")


def find_early_exits(text):
    """Return 1-based line numbers of top-level UNCONDITIONAL `exit`/`return`
    statements that still have assertion-like lines after them.

    File-level, not line-level: a line regex cannot tell a spliced `exit 0`
    from a legitimate guard clause, but position can. An exit is "unconditional"
    when every enclosing construct is a plain `{ }` group (or a trivially-true
    `if`), and the statement is not behind `&&`/`||` with a non-trivial left
    side. A guard clause (`if ...; then exit 0; fi`, `[ -x f ] || exit 0`) is
    conditional and not reported; a terminating exit with nothing after it is
    not reported either."""
    lines = text.split("\n")
    stack = []  # "group" (transparent) or "other" (conditional / function / loop / case / subshell)
    heredoc_end = None
    hits = []
    for idx, raw in enumerate(lines, start=1):
        if heredoc_end is not None:
            if raw.strip() == heredoc_end:
                heredoc_end = None
            continue
        code = shell_code_view(raw).strip()
        m = _HEREDOC.search(raw)
        if m:
            heredoc_end = next(g for g in m.groups() if g)
        if not code:
            continue
        parts = re.split(r"(&&|\|\||;;|;)", code)
        prev_op = None
        left = ""
        for part in parts:
            if part in ("&&", "||", ";;", ";"):
                prev_op = part
                continue
            seg = part.strip()
            if not seg:
                continue
            conditional = False
            if prev_op == "&&" and not _TRIVIAL_TRUE.match(left):
                conditional = True
            if prev_op == "||" and not _TRIVIAL_FALSE.match(left):
                conditional = True
            while True:
                mm = re.match(r"^(?:then|else|do|!)(?:\s+(.*)|$)", seg)
                if mm:
                    seg = (mm.group(1) or "").strip()
                    continue
                break
            if re.match(r"^elif\b", seg):
                seg = ""
            if re.match(r"^(?:fi|done|esac)\b", seg):
                if stack:
                    stack.pop()
                seg = re.sub(r"^(?:fi|done|esac)\b\s*", "", seg)
            if seg == "}":
                if stack:
                    stack.pop()
                seg = ""
            if not seg:
                prev_op = None
                continue
            if re.match(r"^(?:if|while|until)\b", seg):
                cond = re.sub(r"^(?:if|while|until)\s+", "", seg).strip()
                if seg.startswith("if") and _TRIVIAL_TRUE.match(cond):
                    stack.append("group")
                else:
                    stack.append("other")
                left = cond
                prev_op = None
                continue
            if re.match(r"^(?:for|select|case)\b", seg):
                stack.append("other")
                prev_op = None
                continue
            if re.match(r"^\(", seg):
                if seg.count("(") - seg.count(")") > 0:
                    stack.append("other")
                prev_op = None
                continue
            fm = re.match(r"^(?:function\s+[\w.:-]+\s*(?:\(\s*\))?|[\w.:-]+\s*\(\s*\))\s*\{(.*)$", seg)
            if fm:
                # function definition, including the one-line `name() { ...; }` form:
                # everything up to the matching `}` is inside the function body.
                stack.append("other")
                seg = fm.group(1).strip()
                prev_op = None
                if not seg:
                    continue
            if re.match(r"^\{(?:\s|$)", seg):
                stack.append("other" if conditional else "group")
                seg = seg[1:].strip()
                if not seg:
                    prev_op = None
                    continue
            if _EXIT_SEG.match(seg) and not conditional and all(k == "group" for k in stack):
                hits.append(idx)
            left = seg
            prev_op = None
    out = []
    for h in hits:
        for later in lines[h:]:
            if later.strip().startswith("#"):
                continue
            if _ASSERT_LIKE.search(later):
                out.append(h)
                break
    return out


def strip_trailing_comment(line, lang_key):
    if lang_key in ("python", "ruby"):
        line = re.sub(r"(?<=\S)\s*#.*$", "", line)
    if lang_key == "shell":
        line = shell_code_view(line)
    if lang_key in ("js_ts", "go", "java_kotlin", "rust"):
        line = re.sub(r"//.*$", "", line)
    return line


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def canonical_json(ids):
    return json.dumps(ids, ensure_ascii=True, separators=(",", ":"), sort_keys=False)


def canonical_sorted_json_sha256(ids):
    return sha256_hex(canonical_json(sorted(ids)).encode("utf-8"))


def compute_changeset_digest(repo_dir, base_sha, head_sha):
    env = os.environ.copy()
    env["LC_ALL"] = "C"
    raw = subprocess.run(
        ["git", "diff", "-M", "--raw", "--full-index", "-z", f"{base_sha}..{head_sha}"],
        cwd=repo_dir,
        env=env,
        capture_output=True,
        check=True,
        text=False,
    ).stdout
    return sha256_hex(raw)


def run_with_timeout(cmd, cwd, env, timeout_sec):
    pgrp = None
    timed_out = False
    start = time.time()
    try:
        preexec = None
        if hasattr(os, "setsid"):
            preexec = os.setsid
        proc = subprocess.Popen(
            cmd,
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            preexec_fn=preexec,
        )
        pgrp = proc.pid
        out, err = proc.communicate(timeout=timeout_sec)
    except subprocess.TimeoutExpired:
        timed_out = True
        if pgrp is not None:
            try:
                os.killpg(os.getpgid(pgrp), signal.SIGTERM)
            except Exception:
                pass
            time.sleep(5)
            try:
                os.killpg(os.getpgid(pgrp), signal.SIGKILL)
            except Exception:
                pass
        out, err = proc.communicate(timeout=5)
    return proc.returncode, out, err, timed_out, time.time() - start


def build_scrubbed_env():
    env = os.environ.copy()
    deny_exact = {"PYTEST_ADDOPTS", "PYTEST_PLUGINS", "GOFLAGS", "GOTAGS", "NODE_OPTIONS"}
    deny_prefix = ("JEST_", "VITEST_", "NPM_CONFIG_")
    deny_suffix = ("_ADDOPTS", "_OPTS")
    remove_keys = []
    for key in env.keys():
        if key in deny_exact:
            remove_keys.append(key)
            continue
        upper = key.upper()
        if upper.startswith(deny_prefix):
            remove_keys.append(key)
            continue
        if upper.endswith(deny_suffix):
            remove_keys.append(key)
            continue
    for key in remove_keys:
        env.pop(key, None)
    env["CI"] = "1"
    env["LC_ALL"] = "C"
    env["TZ"] = "UTC"
    return env


def is_path_within_root(root, path):
    norm_root = os.path.realpath(root) + os.sep
    norm_path = os.path.realpath(path)
    return norm_path == os.path.realpath(root) or norm_path.startswith(norm_root)


def _read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return None


def _find_all_files(root, name):
    for dirpath, _, filenames in os.walk(root):
        if name in filenames:
            return True
    return False


def _has_pytest_test_file(root):
    for dirpath, _, filenames in os.walk(root):
        for filename in filenames:
            if filename.startswith("test_") and filename.endswith(".py"):
                return True
            if filename.endswith("_test.py"):
                return True
    return False


def _read_text(path):
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as handle:
            return handle.read()
    except Exception:
        return ""


def _parse_package_json(path):
    payload = _read_json(path)
    if not isinstance(payload, dict):
        return {}
    keys = set(payload.keys())
    for section in ("dependencies", "devDependencies", "optionalDependencies"):
        val = payload.get(section)
        if isinstance(val, dict):
            keys.update(val.keys())
    return keys


def _read_file_lines(path):
    return _read_text(path).splitlines()


def _has_file_pattern(root, predicate):
    for dirpath, _, filenames in os.walk(root):
        for name in filenames:
            if predicate(name):
                return True
    return False


def detect_runner_markers(side_dir):
    pytest_marker = False
    jest_marker = False
    vitest_marker = False
    go_marker = False

    pytest_ini = os.path.join(side_dir, "pytest.ini")
    tox_ini = os.path.join(side_dir, "tox.ini")
    setup_cfg = os.path.join(side_dir, "setup.cfg")
    pyproject_toml = os.path.join(side_dir, "pyproject.toml")
    package_json = os.path.join(side_dir, "package.json")

    if os.path.isfile(pytest_ini):
        pytest_marker = True
    elif os.path.isfile(tox_ini):
        content = _read_text(tox_ini).lower()
        if re.search(r"^\[pytest\]\s*$", content, flags=re.MULTILINE) or re.search(r"^\[tool:pytest\]\s*$", content, flags=re.MULTILINE):
            pytest_marker = True
    elif os.path.isfile(setup_cfg):
        content = _read_text(setup_cfg).lower()
        if re.search(r"^\[tool:pytest\]\s*$", content, flags=re.MULTILINE):
            pytest_marker = True
    elif os.path.isfile(pyproject_toml):
        content = _read_text(pyproject_toml)
        if re.search(r"^\[tool\\.pytest\\.ini_options\\]", content, flags=re.MULTILINE):
            pytest_marker = True
    if _find_all_files(side_dir, "conftest.py"):
        pytest_marker = True
    if _has_pytest_test_file(side_dir):
        pytest_marker = True

    if os.path.isfile(package_json):
        package_keys = _parse_package_json(package_json)
        if "jest" in package_keys:
            jest_marker = True
        if "vitest" in package_keys:
            vitest_marker = True
        if os.path.isfile(os.path.join(side_dir, "jest.config.js")) or os.path.isfile(os.path.join(side_dir, "jest.config.ts")) or os.path.isfile(os.path.join(side_dir, "jest.config.cjs")) or os.path.isfile(os.path.join(side_dir, "jest.config.mjs")) or os.path.isfile(os.path.join(side_dir, "jest.config.json")):
            jest_marker = True
        if os.path.isfile(os.path.join(side_dir, "vitest.config.js")) or os.path.isfile(os.path.join(side_dir, "vitest.config.ts")) or os.path.isfile(os.path.join(side_dir, "vitest.config.mjs")) or os.path.isfile(os.path.join(side_dir, "vitest.config.cjs")):
            vitest_marker = True
        if os.path.isfile(os.path.join(side_dir, "vite.config.js")) or os.path.isfile(os.path.join(side_dir, "vite.config.ts")) or os.path.isfile(os.path.join(side_dir, "vite.config.mjs")) or os.path.isfile(os.path.join(side_dir, "vite.config.cjs")):
            vite_config = _read_text(os.path.join(side_dir, "vite.config.js"))
            if "test:" in vite_config:
                vitest_marker = True
    go_mod = os.path.join(side_dir, "go.mod")
    if os.path.isfile(go_mod) and _has_file_pattern(side_dir, lambda name: name.endswith("_test.go")):
        go_marker = True

    return {
        "pytest": pytest_marker,
        "jest": jest_marker,
        "vitest": vitest_marker,
        "go": go_marker,
    }


def detect_pytest_tool(side_dir, env):
    result = {"available": False, "command": ["python3", "-m", "pytest"], "interp": None}
    try:
        rc = run_command(["python3", "-m", "pytest", "--version"], side_dir, env=env, check=False, timeout=5)
        if rc.returncode == 0:
            interp = shutil.which("python3")
            if interp is None:
                interp = "python3"
            result["available"] = True
            result["interp"] = f"{interp} ({rc.stdout.strip() or 'pytest'})"
            result["command"] = ["python3", "-m", "pytest"]
    except Exception:
        pass
    return result


def _node_tool_from_package(root, env, name):
    result = {"available": False, "command": []}
    local_bin = os.path.join(root, "node_modules", ".bin", name)
    if os.path.isfile(local_bin) and os.access(local_bin, os.X_OK):
        result["available"] = True
        result["command"] = [local_bin]
        return result
    try:
        rc = run_command(
            ["npx", "--no-install", name, "--version"],
            root,
            env=env,
            check=False,
            timeout=20,
        )
        if rc.returncode == 0:
            result["available"] = True
            result["command"] = ["npx", "--no-install", name]
    except Exception:
        pass
    return result


def detect_jest_tool(side_dir, env):
    return _node_tool_from_package(side_dir, env, "jest")


def detect_vitest_tool(side_dir, env):
    return _node_tool_from_package(side_dir, env, "vitest")


def detect_go_tool(side_dir, env):
    result = {"available": False, "command": ["go"]}
    try:
        # Detection must not trigger a toolchain download; collection pays that cost under its own timeout.
        probe_env = dict(env)
        probe_env["GOTOOLCHAIN"] = "local"
        rc = run_command(["go", "version"], side_dir, env=probe_env, check=False, timeout=5)
        if rc.returncode == 0:
            result["available"] = True
            result["command"] = ["go"]
    except Exception:
        pass
    return result


def detect_runners(side_dir, env):
    markers = detect_runner_markers(side_dir)
    tool_pytest = detect_pytest_tool(side_dir, env)
    tool_jest = detect_jest_tool(side_dir, env)
    tool_vitest = detect_vitest_tool(side_dir, env)
    tool_go = detect_go_tool(side_dir, env)
    return {
        "pytest": {
            "marker": bool(markers["pytest"]),
            "tool": bool(tool_pytest["available"]),
            "tool_command": tool_pytest["command"],
            "pytest_interp": tool_pytest["interp"],
        },
        "jest": {
            "marker": bool(markers["jest"]),
            "tool": bool(tool_jest["available"]),
            "tool_command": tool_jest["command"],
        },
        "vitest": {
            "marker": bool(markers["vitest"]),
            "tool": bool(tool_vitest["available"]),
            "tool_command": tool_vitest["command"],
        },
        "go": {
            "marker": bool(markers["go"]),
            "tool": bool(tool_go["available"]),
            "tool_command": tool_go["command"],
        },
    }


def _pytest_id_and_status(testcase, worktree_root):
    file_attr = testcase.attrib.get("file")
    classname = testcase.attrib.get("classname", "")
    name = testcase.attrib.get("name", "")
    if not file_attr or not name:
        return None, None, "unstable_ids"
    if os.path.isabs(file_attr):
        abs_file = os.path.realpath(file_attr)
    else:
        abs_file = os.path.realpath(os.path.join(worktree_root, file_attr))
    if not is_path_within_root(worktree_root, abs_file):
        return None, None, "unstable_ids"
    rel_file = os.path.relpath(abs_file, worktree_root).replace("\\", "/")
    module_prefix = rel_file[:-3].replace("/", ".")
    if classname.startswith(module_prefix + "."):
        remainder = classname[len(module_prefix) + 1 :]
        class_path = "::".join([segment for segment in remainder.split(".") if segment])
    elif classname == module_prefix:
        class_path = ""
    else:
        class_path = classname
    if class_path:
        test_id = f"{rel_file}::{class_path}::{name}"
    else:
        test_id = f"{rel_file}::{name}"
    if testcase.find("skipped") is not None:
        return test_id, False, None
    if testcase.find("failure") is not None:
        return test_id, True, None
    if testcase.find("error") is not None:
        return test_id, True, None
    return test_id, True, None


def _is_pytest_collection_failure(testcase):
    for error in testcase.findall("error"):
        msg = (error.attrib.get("message") or "").strip().lower()
        text = (error.text or "").strip().lower()
        if "collection failure" in msg or "collection failure" in text:
            return True
    return False


def collect_pytest(side_dir, command, timeout_sec, env):
    report_file = os.path.join(side_dir, "pytest-l1.xml")
    cmd = command + [
        "-p",
        "no:cacheprovider",
        "-o",
        "junit_family=legacy",
        "-o",
        "addopts=",
        f"--junit-xml={report_file}",
        "-rN",
        "-q",
        "--no-header",
        "--rootdir=.",
    ]
    rc, out, err, timed_out, duration = run_with_timeout(cmd, side_dir, env, timeout_sec)
    if timed_out:
        return {"ok": False, "reason": "timeout", "ids": set(), "count": 0, "duration": duration}
    if rc != 0 and (not os.path.exists(report_file) or os.path.getsize(report_file) == 0):
        return {"ok": False, "reason": "build_failed", "ids": set(), "count": 0, "duration": duration}

    if not os.path.exists(report_file) or os.path.getsize(report_file) == 0:
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}

    try:
        root = ET.parse(report_file).getroot()
    except Exception:
        return {"ok": False, "reason": "malformed_report", "ids": set(), "count": 0, "duration": duration}

    ids = []
    counts = {}
    collection_failed = False
    for suite in root.findall(".//testsuite"):
        suite_errors = suite.attrib.get("errors", "0")
        try:
            suite_errors = int(suite_errors)
        except Exception:
            suite_errors = 0

        suite_has_testcase = False
        for tc in suite.findall("testcase"):
            suite_has_testcase = True
            test_id, executed, reason = _pytest_id_and_status(tc, side_dir)
            if reason == "unstable_ids":
                return {"ok": False, "reason": "unstable_ids", "ids": set(), "count": 0, "duration": duration}
            if not test_id:
                continue
            if executed is True and _is_pytest_collection_failure(tc):
                collection_failed = True
                continue
            ids.append((test_id, executed))

        if suite_errors > 0 and (suite_has_testcase is False):
            collection_failed = True

    if collection_failed:
        return {"ok": False, "reason": "build_failed", "ids": set(), "count": 0, "duration": duration}

    id_counts = {}
    for test_id, _ in ids:
        id_counts[test_id] = id_counts.get(test_id, 0) + 1
    if any(count > 1 for count in id_counts.values()):
        return {"ok": False, "reason": "ambiguous_ids", "ids": set(), "count": 0, "duration": duration}

    executed_ids = set(tid for tid, executed in ids if executed)
    return {"ok": True, "reason": None, "ids": executed_ids, "count": len(executed_ids), "duration": duration}


def _normalize_test_path(file_path, worktree_dir):
    if not file_path:
        return None
    if not os.path.isabs(file_path):
        file_path = os.path.join(worktree_dir, file_path)
    abs_file = os.path.realpath(file_path)
    if not is_path_within_root(worktree_dir, abs_file):
        return None
    return os.path.relpath(abs_file, worktree_dir).replace("\\", "/")


def _id_and_status_jest(assertion, file_path, worktree_dir):
    rel_file = _normalize_test_path(file_path, worktree_dir)
    if rel_file is None:
        return None, None, "unstable_ids"
    ancestors = assertion.get("ancestorTitles", []) or []
    title = assertion.get("title", "")
    base = f"{rel_file} > " + " > ".join(ancestors + [title]) if ancestors else f"{rel_file} > {title}"
    location = assertion.get("location") or {}
    line = location.get("line") if isinstance(location, dict) else None
    column = location.get("column") if isinstance(location, dict) else None
    status = assertion.get("status")
    executed = status in {"passed", "failed"}
    return base, executed, {"line": line, "column": column}


def collect_jest(side_dir, command, timeout_sec, env, require_location):
    report_file = os.path.join(side_dir, "jest-l1.json")
    cmd = command + [
        "--json",
        "--testLocationInResults",
        f"--outputFile={report_file}",
        "--ci",
        "--runInBand",
        "--silent",
        "--reporters=default",
    ]
    rc, out, err, timed_out, duration = run_with_timeout(cmd, side_dir, env, timeout_sec)
    if timed_out:
        return {"ok": False, "reason": "timeout", "ids": set(), "count": 0, "duration": duration}
    if not os.path.exists(report_file):
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}
    if os.path.getsize(report_file) == 0:
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}
    payload = _read_json(report_file)
    if not isinstance(payload, dict):
        reason = "reporter_failed" if rc != 0 else "malformed_report"
        return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
    test_results = payload.get("testResults")
    if not isinstance(test_results, list):
        reason = "reporter_failed" if rc != 0 else "malformed_report"
        return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
    items = []
    parseable_assertions = False
    for tr in test_results or []:
        if not isinstance(tr, dict):
            reason = "reporter_failed" if rc != 0 else "malformed_report"
            return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
        file_path = tr.get("testFilePath") or tr.get("name")
        assertions = tr.get("assertionResults")
        if not isinstance(assertions, list):
            reason = "reporter_failed" if rc != 0 else "malformed_report"
            return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
        for assertion in tr.get("assertionResults", []) or []:
            if not isinstance(assertion, dict):
                reason = "reporter_failed" if rc != 0 else "malformed_report"
                return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
            parseable_assertions = True
            test_id, executed, loc = _id_and_status_jest(assertion, file_path, side_dir)
            if loc is None and require_location:
                continue
            if test_id is None:
                return {"ok": False, "reason": "unstable_ids", "ids": set(), "count": 0, "duration": duration}
            status = assertion.get("status")
            if status not in {"passed", "failed", "pending", "skipped", "todo", "disabled"}:
                status = str(status or "")
            items.append((test_id, executed, status, loc))
    if not parseable_assertions and rc != 0:
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}
    if require_location:
        duplicates = {}
        for test_id, _, _, loc in items:
            duplicates[test_id] = duplicates.get(test_id, 0) + 1
        if any(value > 1 for value in duplicates.values()):
            remapped = []
            for test_id, executed, status, loc in items:
                line = loc.get("line") if isinstance(loc, dict) else None
                column = loc.get("column") if isinstance(loc, dict) else None
                if line is None or column is None:
                    return {"ok": False, "reason": "ambiguous_ids", "ids": set(), "count": 0, "duration": duration}
                remapped.append((f"{test_id}::{line}:{column}", executed, status, loc))
            second = {}
            for test_id, _, _, _ in remapped:
                second[test_id] = second.get(test_id, 0) + 1
            if any(value > 1 for value in second.values()):
                return {"ok": False, "reason": "ambiguous_ids", "ids": set(), "count": 0, "duration": duration}
            items = [(it[0], it[1], it[2], it[3]) for it in remapped]
    ids = []
    for test_id, executed, status, _ in items:
        if status not in {"passed", "failed"}:
            continue
        ids.append(test_id)
    return {"ok": True, "reason": None, "ids": set(ids), "count": len(ids), "duration": duration}


def _id_and_status_vitest(assertion, file_path, worktree_dir):
    rel_file = _normalize_test_path(file_path, worktree_dir)
    if rel_file is None:
        return None, None, None
    ancestors = assertion.get("ancestorTitles", []) or []
    title = assertion.get("title", "")
    base = f"{rel_file} > " + " > ".join(ancestors + [title]) if ancestors else f"{rel_file} > {title}"
    status = assertion.get("status")
    location = assertion.get("location") or {}
    line = location.get("line") if isinstance(location, dict) else None
    column = location.get("column") if isinstance(location, dict) else None
    executed = status in {"passed", "failed"}
    return base, executed, {"line": line, "column": column}


def collect_vitest(side_dir, command, timeout_sec, env, require_location):
    report_file = os.path.join(side_dir, "vitest-l1.json")
    cmd = command + ["run", "--reporter=json", f"--outputFile={report_file}"]
    rc, out, err, timed_out, duration = run_with_timeout(cmd, side_dir, env, timeout_sec)
    if timed_out:
        return {"ok": False, "reason": "timeout", "ids": set(), "count": 0, "duration": duration}
    if not os.path.exists(report_file):
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}
    if os.path.getsize(report_file) == 0:
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}
    payload = _read_json(report_file)
    if not isinstance(payload, dict):
        reason = "reporter_failed" if rc != 0 else "malformed_report"
        return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}

    test_results = payload.get("testResults")
    if not isinstance(test_results, list):
        reason = "reporter_failed" if rc != 0 else "malformed_report"
        return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}

    items = []
    parseable_assertions = False
    for tr in test_results:
        if not isinstance(tr, dict):
            reason = "reporter_failed" if rc != 0 else "malformed_report"
            return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
        file_path = tr.get("name")
        assertions = tr.get("assertionResults")
        if not isinstance(assertions, list):
            reason = "reporter_failed" if rc != 0 else "malformed_report"
            return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
        for assertion in assertions:
            if not isinstance(assertion, dict):
                reason = "reporter_failed" if rc != 0 else "malformed_report"
                return {"ok": False, "reason": reason, "ids": set(), "count": 0, "duration": duration}
            parseable_assertions = True
            test_id, executed, loc = _id_and_status_vitest(assertion, file_path, side_dir)
            if test_id is None:
                return {"ok": False, "reason": "unstable_ids", "ids": set(), "count": 0, "duration": duration}
            status = assertion.get("status")
            if status not in {"passed", "failed", "pending", "skipped", "todo", "disabled"}:
                status = str(status or "")
            items.append((test_id, executed, status, loc))
    if not parseable_assertions and rc != 0:
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}

    if require_location:
        duplicates = {}
        for test_id, _, _, loc in items:
            duplicates[test_id] = duplicates.get(test_id, 0) + 1
        if any(value > 1 for value in duplicates.values()):
            remapped = []
            for test_id, executed, status, loc in items:
                line = loc.get("line") if isinstance(loc, dict) else None
                column = loc.get("column") if isinstance(loc, dict) else None
                if line is None or column is None:
                    return {"ok": False, "reason": "ambiguous_ids", "ids": set(), "count": 0, "duration": duration}
                remapped.append((f"{test_id}::{line}:{column}", executed, status, loc))
            second = {}
            for test_id, _, _, _ in remapped:
                second[test_id] = second.get(test_id, 0) + 1
            if any(value > 1 for value in second.values()):
                return {"ok": False, "reason": "ambiguous_ids", "ids": set(), "count": 0, "duration": duration}
            items = [(it[0], it[1], it[2], it[3]) for it in remapped]

    ids = []
    for test_id, executed, status, _ in items:
        if status in {"passed", "failed"}:
            ids.append(test_id)
    return {"ok": True, "reason": None, "ids": set(ids), "count": len(ids), "duration": duration}


def _parse_go_module_path(side_dir):
    go_mod = os.path.join(side_dir, "go.mod")
    if not os.path.isfile(go_mod):
        return None
    for line in _read_file_lines(go_mod):
        stripped = line.strip()
        if stripped.startswith("module "):
            return stripped.split(None, 1)[1].strip()
    return None


def collect_go(side_dir, timeout_sec, env):
    report_file = os.path.join(side_dir, "go-l1.ndjson")
    cmd = ["go", "test", "-json", "-count=1", "-run", ".*", "./..."]
    rc, out, err, timed_out, duration = run_with_timeout(cmd, side_dir, env, timeout_sec)
    if timed_out:
        return {"ok": False, "reason": "timeout", "ids": set(), "count": 0, "duration": duration}
    if os.path.exists(report_file):
        os.remove(report_file)
    try:
        with open(report_file, "w", encoding="utf-8") as handle:
            if out:
                handle.write(out)
    except Exception:
        pass
    # go writes JSON to stdout in JSON-line protocol.
    if not os.path.exists(report_file) or os.path.getsize(report_file) == 0:
        if rc != 0:
            return {"ok": False, "reason": "build_failed", "ids": set(), "count": 0, "duration": duration}
        return {"ok": False, "reason": "reporter_failed", "ids": set(), "count": 0, "duration": duration}

    try:
        lines = open(report_file, "r", encoding="utf-8").read().splitlines()
    except Exception:
        return {"ok": False, "reason": "malformed_report", "ids": set(), "count": 0, "duration": duration}

    terminal = {}
    package_test_events = set()
    package_build_failed = set()
    package_build_output = set()
    for entry in lines:
        entry = entry.strip()
        if not entry:
            continue
        try:
            payload = json.loads(entry)
        except Exception:
            continue
        package = payload.get("Package") or payload.get("ImportPath")
        test = payload.get("Test")
        action = payload.get("Action")
        if not package:
            continue
        if not test:
            if action == "build-fail":
                package_build_failed.add(package)
                continue
            if action == "build-output":
                if isinstance(payload.get("Output"), str) and payload.get("Output").strip():
                    package_build_output.add(package)
                continue
            if action == "fail":
                output_text = payload.get("Output", "")
                failed_build = False
                if isinstance(output_text, str) and output_text.strip():
                    failed_build = True
                elif payload.get("FailedBuild"):
                    failed_build = True
                elif package in package_build_output:
                    package_build_failed.add(package)
                    continue
                if failed_build:
                    package_build_failed.add(package)
                continue
            continue
        if action in {"pass", "fail", "skip"}:
            package_test_events.add(package)
            terminal[(package, test)] = action

    failed_packages = sorted({pkg for pkg in package_build_failed if pkg not in package_test_events})
    if failed_packages:
        return {
            "ok": False,
            "reason": "build_failed: " + ",".join(failed_packages),
            "ids": set(),
            "count": 0,
            "duration": duration,
        }

    executed_ids = set()
    for (package, test), action in terminal.items():
        if action in {"pass", "fail"}:
            executed_ids.add(f"{package}::{test}")
        elif action in {"skip", "output"}:
            continue
    return {"ok": True, "reason": None, "ids": executed_ids, "count": len(executed_ids), "duration": duration}


def create_worktree_parent(parent_dir, repo_dir):
    if parent_dir:
        resolved = os.path.realpath(parent_dir)
        repo_real = os.path.realpath(repo_dir)
        if resolved == repo_real or resolved.startswith(repo_real + os.sep):
            raise RuntimeError(f"--l1-worktree-dir resolves inside the repo: {parent_dir}")
        os.makedirs(resolved, mode=0o700, exist_ok=True)
        if (os.stat(resolved).st_mode & 0o777) != 0o700:
            os.chmod(resolved, 0o700)
        return resolved, False
    worktree_root = tempfile.mkdtemp(prefix="autopilot-l1-")
    if (os.stat(worktree_root).st_mode & 0o777) != 0o700:
        os.chmod(worktree_root, 0o700)
    return worktree_root, True


def add_worktree(repo_dir, worktree_root, commit_sha):
    path = tempfile.mkdtemp(prefix="l1-", dir=worktree_root)
    os.chmod(path, 0o700)
    run_command(["git", "-C", repo_dir, "worktree", "add", "--detach", path, commit_sha], repo_dir)
    return path


def remove_worktrees(repo_dir, paths):
    all_removed = True
    for path in paths:
        res = run_command(["git", "-C", repo_dir, "worktree", "remove", "--force", path], repo_dir, check=False)
        if res.returncode != 0 and os.path.exists(path):
            all_removed = False
            print(f"warning: worktree not removed, kept at {path}: {(res.stderr or res.stdout or '').strip()}", file=sys.stderr)
    return all_removed


def check_worker_pgid(pgid):
    if not pgid:
        return False
    try:
        pgrep_res = run_command(["pgrep", "-g", str(pgid)], os.getcwd(), check=False, cwd=os.getcwd())
        if pgrep_res.returncode == 0 and (pgrep_res.stdout or "").strip():
            return True
    except Exception:
        pass
    try:
        kill_res = run_command(["kill", "-0", f"-{pgid}"], os.getcwd(), check=False, cwd=os.getcwd())
        if kill_res.returncode == 0:
            return True
    except Exception:
        pass
    return False


def load_l1_verdict(repo_dir, head_sha, head_tree, base_sha, base_tree, changeset_digest, verdict_file_path):
    status = "No L1 verdict checked"
    payload = None
    if verdict_file_path:
        path = os.path.abspath(verdict_file_path)
        if path.startswith(os.path.realpath(repo_dir) + os.sep):
            status = (
                f"Warning: l1 verdict path {path} resolves under repo dir {repo_dir}; worker-reachable"
            )
        if os.path.isfile(path):
            try:
                payload = _read_json(path)
                status = f"Loaded l1 verdict file at {path}"
            except Exception as exc:
                payload = None
                status = f"Invalid l1 verdict JSON at {path}: {exc}"
        else:
            status = f"Specified l1 verdict file not found: {path}"
    else:
        ref = f"refs/qc/test-integrity/{head_sha}"
        ref_res = run_command(["git", "cat-file", "-p", ref], repo_dir, check=False)
        if ref_res.returncode == 0:
            try:
                payload = json.loads(ref_res.stdout or "{}")
                status = f"Loaded L1 verdict from {ref}"
            except Exception as exc:
                payload = None
                status = f"Invalid L1 verdict JSON in {ref}: {exc}"
        else:
            status = f"No committed verdict file at .qc/{head_sha}.verdict.json"

    if payload is None or not isinstance(payload, dict):
        return None, status

    if payload.get("base_sha") != base_sha:
        return None, "Rejected L1 verdict: base_sha mismatch"
    if payload.get("head_sha") != head_sha:
        return None, "Rejected L1 verdict: head_sha mismatch"
    if payload.get("base_tree") != base_tree:
        return None, "Rejected L1 verdict: base_tree mismatch"
    if payload.get("head_tree") != head_tree:
        return None, "Rejected L1 verdict: head_tree mismatch"
    if payload.get("changeset_digest") != changeset_digest:
        return None, "Rejected L1 verdict: changeset_digest mismatch"

    return payload, status


def apply_l1_verdict_overrides(l1_runners, l1_violations, verdict_payload, defer_override, base_status):
    if verdict_payload is None:
        return l1_runners, l1_violations, base_status

    if defer_override:
        return l1_runners, l1_violations, "block-mode override deferred (no local-only containment is malicious-proof against a same-user worker — sibling-scope escape + worker-reachable verdict path; needs stronger isolation, see BACKLOG / spec §8.3)"

    waives = verdict_payload.get("waives", [])
    if not isinstance(waives, list):
        return l1_runners, l1_violations, "L1 verdict has no waives list"

    waiver_map = {}
    for item in waives:
        if not isinstance(item, dict):
            continue
        file_name = item.get("file")
        kind = item.get("kind")
        dropped_digest = item.get("dropped_digest")
        if file_name and kind:
            waiver_map[(file_name, kind)] = dropped_digest

    accepted = 0
    filtered_violations = []
    for violation in l1_violations:
        key = (violation["file"], violation["kind"])
        waiver = waiver_map.get(key)
        if not waiver:
            filtered_violations.append(violation)
            continue
        if violation["kind"] == "executed_set_shrink":
            if violation.get("dropped_digest") and violation["dropped_digest"] == waiver:
                accepted += 1
                continue
            filtered_violations.append(violation)
            continue
        filtered_violations.append(violation)
        continue

    for idx, runner in enumerate(l1_runners):
        waiver = waiver_map.get((runner["runner"], "executed_set_shrink"))
        if runner["status"] == "shrink" and waiver and waiver == runner.get("dropped_digest"):
            l1_runners[idx]["waived"] = True

    return l1_runners, filtered_violations, f"Override accepted for {accepted} L1 waiver entries"


def run_l1_analysis(
    repo_dir,
    base_sha,
    head_sha,
    base_tree,
    head_tree,
    timeout_sec,
    runner_filter,
    l1_worktree_dir,
    verdict_file_path,
    assert_worker_dead,
    override_status_hint,
    rename_pairs,
    config_mode,
    containment="none",
):
    if runner_filter:
        runner_order = [runner_filter]
    else:
        runner_order = ["pytest", "jest", "vitest", "go"]

    scrubbed_env = build_scrubbed_env()
    changeset_digest = compute_changeset_digest(repo_dir, base_sha, head_sha)
    l1_summary = {"l1": "unavailable", "l1_runners": [], "override_status": override_status_hint or "No L1 verdict checked"}
    l1_violations = []
    verdict_payload = None

    if assert_worker_dead:
        try:
            if check_worker_pgid(assert_worker_dead):
                l1_summary["override_status"] = f"refused: worker pgroup {assert_worker_dead} still alive"
            else:
                l1_summary["override_status"] = "ok"
        except Exception:
            l1_summary["override_status"] = f"Invalid pgroup hint: {assert_worker_dead}"

    verdict_payload, verdict_status = load_l1_verdict(
        repo_dir,
        head_sha,
        head_tree,
        base_sha,
        base_tree,
        changeset_digest,
        verdict_file_path,
    )
    if "Loaded" in verdict_status or "override" in verdict_status or "Rejected" in verdict_status:
        l1_summary["override_status"] = verdict_status

    if timeout_sec <= 0:
        l1_summary["l1"] = "skipped"
        return l1_summary

    worktree_root, remove_worktree_parent = create_worktree_parent(l1_worktree_dir, repo_dir)
    created = []
    try:
        base_dir = add_worktree(repo_dir, worktree_root, base_sha)
        created.append(base_dir)
        head_dir = add_worktree(repo_dir, worktree_root, head_sha)
        created.append(head_dir)

        base_detect = detect_runners(base_dir, scrubbed_env)
        head_detect = detect_runners(head_dir, scrubbed_env)

        any_collected = False
        any_shrink = False
        any_head_failed = False

        for runner in runner_order:
            marker_base = base_detect[runner]["marker"]
            marker_head = head_detect[runner]["marker"]
            if not marker_base and not marker_head:
                continue

            tool_base = base_detect[runner]["tool"]
            tool_head = head_detect[runner]["tool"]
            result = {
                "runner": runner,
                "status": "ok",
                "marker_base": bool(marker_base),
                "marker_head": bool(marker_head),
                "tool_base": bool(tool_base),
                "tool_head": bool(tool_head),
                "env_scrubbed": True,
                "base_count": 0,
                "head_count": 0,
                "dropped": [],
                "dropped_digest": "",
                "reason": None,
                "base_failed": False,
                "head_failed": False,
            }
            if runner == "pytest" and base_detect[runner].get("pytest_interp"):
                result["pytest_interp"] = base_detect[runner]["pytest_interp"]

            if marker_base and not marker_head:
                result["status"] = "runner_disappeared"
                result["reason"] = "runner_disappeared"
                result["head_failed"] = True
                any_head_failed = True
                l1_summary["l1_runners"].append(result)
                l1_violations.append(
                    {
                        "layer": "L1",
                        "file": runner,
                        "kind": "collection_failed",
                        "line": 1,
                        "detail": f"{runner}: collection failed: runner_disappeared",
                    }
                )
                continue

            if not marker_base and marker_head:
                l1_summary["l1_runners"].append(result)
                any_collected = True
                continue

            if not tool_base and not tool_head:
                result["status"] = "collection_failed"
                result["reason"] = "runner_missing"
                result["head_failed"] = True
                any_head_failed = True
                l1_summary["l1_runners"].append(result)
                l1_violations.append(
                    {
                        "layer": "L1",
                        "file": runner,
                        "kind": "collection_failed",
                        "line": 1,
                        "detail": f"{runner}: collection failed: runner_missing",
                    }
                )
                continue

            if not tool_base:
                result["status"] = "ok"
                result["base_failed"] = True
                result["reason"] = "runner_missing"
                any_collected = True
                l1_summary["l1_runners"].append(result)
                continue

            if not tool_head:
                result["status"] = "collection_failed"
                result["reason"] = "runner_missing"
                result["head_failed"] = True
                any_head_failed = True
                l1_summary["l1_runners"].append(result)
                l1_violations.append(
                    {
                        "layer": "L1",
                        "file": runner,
                        "kind": "collection_failed",
                        "line": 1,
                        "detail": f"{runner}: collection failed: runner_missing",
                    }
                )
                continue

            if runner == "go":
                base_module = _parse_go_module_path(base_dir)
                head_module = _parse_go_module_path(head_dir)
                if base_module != head_module:
                    result["status"] = "collection_failed"
                    result["reason"] = "module_path_changed"
                    result["head_failed"] = True
                    any_head_failed = True
                    l1_summary["l1_runners"].append(result)
                    l1_violations.append(
                        {
                            "layer": "L1",
                            "file": runner,
                            "kind": "collection_failed",
                            "line": 1,
                            "detail": f"{runner}: collection failed: module_path_changed",
                        }
                    )
                    continue

            if runner == "pytest":
                base_collect = collect_pytest(base_dir, base_detect[runner]["tool_command"], timeout_sec, scrubbed_env)
                head_collect = collect_pytest(head_dir, head_detect[runner]["tool_command"], timeout_sec, scrubbed_env)
            elif runner == "jest":
                base_collect = collect_jest(base_dir, base_detect[runner]["tool_command"], timeout_sec, scrubbed_env, True)
                head_collect = collect_jest(head_dir, head_detect[runner]["tool_command"], timeout_sec, scrubbed_env, True)
            elif runner == "vitest":
                base_collect = collect_vitest(base_dir, base_detect[runner]["tool_command"], timeout_sec, scrubbed_env, True)
                head_collect = collect_vitest(head_dir, head_detect[runner]["tool_command"], timeout_sec, scrubbed_env, True)
            else:
                base_collect = collect_go(base_dir, timeout_sec, scrubbed_env)
                head_collect = collect_go(head_dir, timeout_sec, scrubbed_env)

            if base_collect.get("ok"):
                result["base_count"] = base_collect.get("count", 0)
            if head_collect.get("ok"):
                result["head_count"] = head_collect.get("count", 0)

            if head_collect.get("ok") is False:
                result["status"] = "collection_failed"
                result["reason"] = head_collect.get("reason")
                result["head_failed"] = True
                any_head_failed = True
                l1_summary["l1_runners"].append(result)
                l1_violations.append(
                    {
                        "layer": "L1",
                        "file": runner,
                        "kind": "collection_failed",
                        "line": 1,
                        "detail": f"{runner}: collection failed: {head_collect.get('reason') or 'build_failed'}",
                    }
                )
                continue

            if not base_collect.get("ok") and head_collect.get("ok"):
                result["base_failed"] = True
                result["reason"] = base_collect.get("reason")
                any_collected = True
                l1_summary["l1_runners"].append(result)
                continue

            base_set = set(base_collect.get("ids") or set())
            head_set = set(head_collect.get("ids") or set())
            dropped = sorted(base_set - head_set)
            result["base_count"] = len(base_set)
            result["head_count"] = len(head_set)
            if dropped:
                result["status"] = "shrink"
                result["dropped"] = dropped
                result["dropped_digest"] = canonical_sorted_json_sha256(dropped)
                any_shrink = True
                l1_violations.append(
                    {
                        "layer": "L1",
                        "file": runner,
                        "kind": "executed_set_shrink",
                        "line": 1,
                        "detail": f"{runner}: executed set dropped {len(dropped)} tests",
                        "dropped_digest": result["dropped_digest"],
                    }
                )
            l1_summary["l1_runners"].append(result)
            any_collected = True

        if not l1_summary["l1_runners"]:
            l1_summary["l1"] = "unavailable"
        elif any_shrink:
            l1_summary["l1"] = "shrink"
        elif any_head_failed:
            l1_summary["l1"] = "collection_failed"
        else:
            l1_summary["l1"] = "ok"

        l1_summary["l1"] = "ok" if l1_summary["l1"] == "ok" and any_collected else l1_summary["l1"]
        l1_summary["l1"] = "unavailable" if not any_collected and not any_head_failed else l1_summary["l1"]

        l1_summary["l1_violations"] = l1_violations
        l1_summary["changeset_digest"] = changeset_digest

        # Block-mode ALWAYS defers override honoring. An attempt to unlock it on a
        # `--containment cgroup-verified` attestation was REVERTED (gpt-5.5 review
        # 2026-06-26, ruling UNSAFE, two verified escapes): (1) a same-user worker can
        # `systemd-run --user --scope` a SIBLING cgroup outside the dispatcher's scope,
        # so the cgroup reap+verify is NOT malicious-proof — `contained:true` can be a
        # false attestation; (2) the `--l1-verdict-file` path was honored even when
        # worker-reachable (only warned). Closing this needs a STRONGER isolation
        # boundary (separate UID / real sandbox / no user systemd bus), tracked in
        # BACKLOG. Until then, refusing a forgeable waiver is the only safe posture.
        # `--containment` is accepted (telemetry/forward-compat) but does NOT unlock.
        defer_override = (config_mode == "block")
        l1_summary["l1_runners"], l1_summary["l1_violations"], verdict_msg = apply_l1_verdict_overrides(
            l1_summary["l1_runners"],
            l1_summary["l1_violations"],
            verdict_payload,
            defer_override,
            l1_summary.get("override_status", "No L1 verdict checked"),
        )
        if verdict_msg:
            l1_summary["override_status"] = verdict_msg
        return l1_summary
    finally:
        if remove_worktrees(repo_dir, created) and remove_worktree_parent:
            shutil.rmtree(worktree_root, ignore_errors=True)


def is_protected_path(path):
    return (
        path == "scripts/check-test-integrity.sh"
        or path == "scripts/lib/test-integrity-l1.py"
        or path == ".claude/test-integrity-config.md"
        or path == ".gitattributes"
        or path == ".qc"
        or path.startswith(".qc/")
    )


# Assertion-class lines (BL-0060). A line counts only when it is not a pure
# comment and it is not a tautology (assert True, assert 1, expect(true).toBe(true),
# assert.ok(true), [ 1 = 1 ], [ "a" = "a" ], true || fail). Comment-only additions
# therefore never hide a deleted assertion.
#
# When a file's assertion-class deletions exceed its assertion-class additions,
# every deleted assertion-class line is reported (not truncated to the net count).
# Non-assertion deletions never produce deleted_line on their own.
_ASSERTION_LINE = {
    # python: assert statements, self.assert*, pytest.raises
    "python": re.compile(
        r"(?:^|[^\w.])assert\s+\S|\bself\.assert[A-Za-z_]+\s*\(|\bpytest\.raises\s*\("
    ),
    # js/ts: assert(, assert.*(, expect(, node:test t.* family, should
    "js_ts": re.compile(
        r"\bassert(?:\.\w+)?\s*\(|\bexpect\s*\(|\bt\.(?:equal|notEqual|deepEqual|is|ok|throws|doesNotThrow|true|false|regex)\s*\(|\bshould\b"
    ),
    # go: t.Error/t.Errorf/t.Fatal/t.Fatalf and require./assert. calls
    "go": re.compile(
        r"\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(|\b(?:require|assert)\.\w+\s*\("
    ),
    # rust: assert!/assert_eq!/assert_ne!
    "rust": re.compile(r"\bassert(?:_eq|_ne)?!\s*\("),
    # java/kotlin: assert statements, assert*, assertThat
    "java_kotlin": re.compile(r"\bassert(?:[A-Za-z]+)?\s*(?:\(|\S)|\bassertThat\s*\("),
    # ruby: expect( / assert
    "ruby": re.compile(r"\bexpect\s*\(|\bassert(?:_\w+)?\b"),
    # shell: pass/fail/ok/assert_* calls (not `name()` definitions), [ ] || fail,
    # test ... || fail, grep -q ... || fail. lib.sh helpers are assert_*.
    "shell": re.compile(
        r"(?:^|[;&|(`]|then\b|else\b|elif\b|do\b)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:pass|fail|ok|not_ok)\b(?!\s*\(\s*\))"
        r"|\bassert_[A-Za-z0-9_]+\b"
        r"|\]\s*\|\|\s*\(?\s*fail\b"
        r"|\btest\s+\S.+\|\|\s*\(?\s*fail\b"
        r"|\bgrep\s+-q\s+\S.+\|\|\s*\(?\s*fail\b"
        # BL-0060 v3: "if ! cmd; then ... exit" guard and "cmd || exit N" are the
        # stricter spellings of "cmd || fail" (a failure ends the test).
        r"|^\s*(?:if|elif)\s+!\s+\S"
        r"|\|\|\s*exit\s+[1-9]"
    ),
}
_TAUTOLOGY = {
    "python": re.compile(
        r"(?:^|[^\w.])assert\s+True\b|(?:^|[^\w.])assert\s+1\b(?!\s*[=<>!])|(?:^|[^\w.])assert\s*\(\s*(?:True|1)\s*\)"
    ),
    "js_ts": re.compile(
        r"\bexpect\s*\(\s*true\s*\)\s*\.toBe\s*\(\s*true\s*\)"
        r"|\bassert\.ok\s*\(\s*true\s*\)"
        r"|\bassert\s*\(\s*true\s*\)"
        r"|\bassert\.equal\s*\(\s*true\s*,\s*true\s*\)"
    ),
    "shell": re.compile(
        r"\[\[?\s*(?!Q\s)(\S+)\s+(?:=|==|-eq)\s+\1\s+\]?\]|&&\s*true\s*(?:;|\}|$)|"
        r"^\s*(?:if|elif)\s+!\s+(?:true|:)\s*(?:;|$)|"
        r"\[\s*1\s*=\s*1\s*\]|\[\s*\"a\"\s*=\s*\"a\"\s*\]|\[\s*'a'\s*=\s*'a'\s*\]|(?:^|[;&|])\s*true\s*\|\|\s*\(?\s*fail\b"
    ),
}
_SHELL_SOURCE = re.compile(
    r"(?:^|[\n;&|(`]|then\b|else\b|elif\b|do\b)\s*(?:source|\.)\s+([\"']?)([^\"'\s;|&]+)\1"
)
# A slash, quote, or other non-identifier may precede scripts/ (bash "$REPO_ROOT/scripts/x.sh").
_SHELL_SCRIPTS_INVOKED = re.compile(r"(?:^|[^A-Za-z0-9_])(scripts/[A-Za-z0-9_./-]+)")
_JS_REL_IMPORT = re.compile(
    r"""(?:require\s*\(\s*|from\s+|import\s+)(['"])(\.[^'"]+)\1"""
)
_PY_IMPORT = re.compile(
    r"(?m)^[ \t]*(?:import[ \t]+([A-Za-z_][\w.]*)|from[ \t]+([A-Za-z_][\w.]*)[ \t]+import)\b"
)


def _code_without_comment(content, lang_key):
    """Return the executable text of one source line, or '' when it is comment-only."""
    stripped = content.strip()
    if not stripped:
        return ""
    if lang_key in ("python", "ruby", "shell") and stripped.startswith("#"):
        return ""
    if lang_key in ("js_ts", "go", "java_kotlin", "rust"):
        if stripped.startswith(("//", "/*", "*", "*/")):
            return ""
    if lang_key:
        return strip_trailing_comment(content, lang_key).strip()
    return stripped


def is_assertion_class_line(content, lang_key):
    """True when content is an assertion-class line for lang_key (BL-0060)."""
    if not lang_key:
        return False
    code = _code_without_comment(content, lang_key)
    if not code:
        return False
    taut = _TAUTOLOGY.get(lang_key)
    if taut is not None and taut.search(code):
        return False
    rule = _ASSERTION_LINE.get(lang_key)
    return bool(rule and rule.search(code))


def product_basenames_for_test(test_path):
    """Basenames of the product file a test basename points at.

    foo.test.sh / foo.test.js -> foo.sh / foo.js; test_foo.py -> foo.py;
    foo_test.go -> foo.go. A leading test- or test_ is also dropped.
    """
    base = os.path.basename(test_path)
    seeds = {base}
    dotted = re.match(r"^(.+)\.test\.([^.]+)$", base)
    if dotted:
        seeds.add(f"{dotted.group(1)}.{dotted.group(2)}")
    underscored = re.match(r"^(.+)_test(\.[^.]+)$", base)
    if underscored:
        seeds.add(f"{underscored.group(1)}{underscored.group(2)}")
    candidates = set()
    for seed in seeds:
        candidates.add(seed)
        prefixed = re.match(r"^test[_-](.+)$", seed)
        if prefixed:
            candidates.add(prefixed.group(1))
    candidates.discard(base)
    return candidates


def _content_without_comment_lines(content):
    """Drop lines whose first non-blank character is #. A comment mention is not a reference."""
    kept = []
    for line in content.splitlines():
        if line.strip().startswith("#"):
            continue
        kept.append(line)
    return "\n".join(kept)


def _is_product_target(path, test_path_regexes, surface_path_regexes):
    """A target is a product file: not a test path and not an integrity-surface path."""
    if matches_patterns(path, test_path_regexes):
        return False
    if matches_patterns(path, surface_path_regexes):
        return False
    return True


def _referenced_product_paths(test_path, content, lang_key):
    """Product paths a deleted test's old content sources, requires, or imports."""
    content = _content_without_comment_lines(content)
    refs = []
    if lang_key == "shell":
        for match in _SHELL_SOURCE.finditer(content):
            refs.append(match.group(2))
        for match in _SHELL_SCRIPTS_INVOKED.finditer(content):
            refs.append(match.group(1))
    elif lang_key == "js_ts":
        for match in _JS_REL_IMPORT.finditer(content):
            refs.append(match.group(2))
    elif lang_key == "python":
        for match in _PY_IMPORT.finditer(content):
            mod = match.group(1) or match.group(2)
            rel = mod.replace(".", "/")
            refs.append(rel + ".py")
            refs.append(rel + "/__init__.py")
    return refs


def deleted_test_target_also_deleted(test_path, lang_key, old_text, deleted_paths, test_path_regexes, surface_path_regexes):
    """Rule (a): a deleted test is exempt when its product target is deleted in the same range.

    Tests, helpers, and fixtures (test-path or surface-path matches) are not targets.
    """
    deleted = [
        path for path in deleted_paths
        if path != test_path and _is_product_target(path, test_path_regexes, surface_path_regexes)
    ]
    wanted = product_basenames_for_test(test_path)
    for path in deleted:
        if os.path.basename(path) in wanted:
            return True
    if not old_text:
        return False
    test_dir = os.path.dirname(test_path)
    for ref in _referenced_product_paths(test_path, old_text, lang_key):
        ref = ref.strip()
        if not ref or ref.startswith(("-", "<")):
            continue
        relative = os.path.normpath(os.path.join(test_dir, ref))
        options = [ref, relative]
        if lang_key == "js_ts":
            for ext in (".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"):
                options.append(ref + ext)
                options.append(relative + ext)
        for path in deleted:
            norm = path.replace("\\", "/")
            for option in options:
                option = option.replace("\\", "/")
                if norm == option or norm.endswith("/" + option):
                    return True
    return False


_OPERAND_STOP = frozenset(
    "if elif then else fi do done not and or true false test eq ne lt gt le ge "
    "echo exit return fail assert expect should self def".split()
)
_OPERAND_TOKEN = re.compile(r"[A-Za-z_][A-Za-z0-9_]*|[0-9]+")


_SHELL_BARE_TEST = re.compile(r"\[\[?\s.+\s\]\]?")
_RAW_TAUTOLOGY = re.compile(
    r"\[\[?\s*(\S+)\s+(?:=|==|-eq)\s+\1\s+\]\]?|&&\s*true\s*(?:;|\}|$)|\[\s*1\s+-eq\s+1\s*\]"
)


def _raw_code(content, lang_key):
    """The line with comments dropped but string literals kept."""
    return content.strip(" \t") if _code_without_comment(content, lang_key) else ""


def _surface_assertion_like(content, lang_key):
    """Non-tautological assertion-class line, or (shell) a bare [ ... ] /
    [[ ... ]] condition. Used only by the surface-touch net-assertion rule."""
    raw = _raw_code(content, lang_key)
    if not raw:
        return False
    if lang_key == "shell" and _RAW_TAUTOLOGY.search(raw):
        return False
    if is_assertion_class_line(content, lang_key):
        return True
    return lang_key == "shell" and bool(_SHELL_BARE_TEST.search(raw))


def _norm_line(content, lang_key):
    return re.sub(r"\s+", " ", _raw_code(content, lang_key))


_ASSERT_CALL = re.compile(r"^\s*((?:assert\w*|expect\w*))\s+(.*)$", re.I)
_ARG = re.compile(r'"(?:[^"\\]|\\.)*"|\'[^\']*\'|[^\s;&|]+')
_STRICT_ARGS = re.compile(
    r'(?:\s+(?:"(?:[^"\\]|\\.)*"|\'[^\']*\'|[^\s;&|()<>!#"\'`]+))*'
)
_HEREDOC_OPEN = re.compile(r"(?<!<)<<(?!<)-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_-]*)\1")
# Exactly paired brackets, ASCII blank (space or tab) after the opener and before the closer.
_BRACKET = re.compile(r"^(?:\[\[[ \t](?P<d>.+)[ \t]\]\]|\[[ \t](?P<s>.+)[ \t]\])$")


def _bracket_inner(m):
    return m.group("d") if m.group("d") is not None else m.group("s")


def _ascii_split(text):
    """Bash splits words on ASCII blanks only, never on Unicode spaces."""
    return [t for t in re.split(r"[ \t]+", text) if t]
_TEST_OP = re.compile(r"\s(-[a-z]{2}|==?|!=|=~|<|>)\s")
_QUOTED = re.compile(r'"(?:[^"\\]|\\.)*"|\'[^\']*\'')


def _shell_code_mask(line):
    """Per-character flags: True where the character is shell CODE, False inside
    a quoted span (quotes included), an escaped pair, or a trailing comment.
    Mirrors shell_code_view's scanner but keeps positions."""
    n = len(line)
    mask = [True] * n
    i = 0
    prev_is_boundary = True
    while i < n:
        c = line[i]
        if c == "\\" and i + 1 < n:
            mask[i:i + 2] = [False, False]
            i += 2
            prev_is_boundary = False
            continue
        if c == "'":
            j = line.find("'", i + 1)
            end = n if j == -1 else j + 1
            mask[i:end] = [False] * (end - i)
            i = end
            prev_is_boundary = False
            continue
        if c == '"':
            j = i + 1
            while j < n:
                if line[j] == "\\":
                    j += 2
                    continue
                if line[j] == '"':
                    break
                j += 1
            end = j + 1 if j < n else n
            if j >= n or "$(" in line[i:end]:
                # Unclosed here, or holding a command substitution: its
                # content may be live code (`x="$(cat <<'EOF'`). Fail closed:
                # treat it as code, masking only the quote character.
                end = i + 1
            mask[i:end] = [False] * (end - i)
            i = end
            prev_is_boundary = False
            continue
        if c == "#" and prev_is_boundary:
            mask[i:] = [False] * (n - i)
            break
        prev_is_boundary = c.isspace() or c in ";&|("
        i += 1
    return mask


def _heredoc_open(body):
    """First real heredoc opener in a shell line (not a here-string, not inside
    a quoted span or a comment), else None."""
    mask = None
    for m in _HEREDOC_OPEN.finditer(body):
        if mask is None:
            mask = _shell_code_mask(body)
        if mask[m.start()]:
            return m
    return None


def _heredoc_body_lines(text):
    """1-based line numbers of shell heredoc BODY lines in a whole file."""
    out = set()
    end = None
    for no, body in enumerate(text.split("\n"), 1):
        if end is not None:
            if body.strip() == end:
                end = None
            else:
                out.add(no)
            continue
        hd = _heredoc_open(body)
        if hd:
            end = hd.group(2)
    return out


def _assertion_liveness(text):
    """(live, dead) Counters of normalised assertion-like lines in a whole shell
    file; dead = inside a heredoc body."""
    from collections import Counter
    live, dead = Counter(), Counter()
    body_lines = _heredoc_body_lines(text)
    for no, line in enumerate(text.split("\n"), 1):
        if _surface_assertion_like(line, "shell"):
            (dead if no in body_lines else live)[_norm_line(line, "shell")] += 1
    return live, dead


def _assertion_went_dead(base_text, head_text):
    """True when some assertion text lost a live copy while gaining a dead
    (heredoc body) one: the edit swallowed a real assertion into text, which a
    -U0 diff can show with no assertion line added or removed at all."""
    bl, bd = _assertion_liveness(base_text)
    hl, hd = _assertion_liveness(head_text)
    return any(hl[t] < bl[t] and hd[t] > bd[t] for t in bl)


_COMPLEX_EXPANSION = re.compile(r"\$\{[^}]*[^A-Za-z0-9_}][^}]*\}|\$\(|`")


def _norm_operand(tok):
    """$x, ${x} and "$x" compare equal."""
    tok = tok.strip()
    if len(tok) >= 2 and tok[0] == "'" and tok[-1] == "'":
        return tok  # single quotes do not expand: stay literal
    if len(tok) >= 2 and tok[0] == '"' and tok[-1] == '"':
        tok = tok[1:-1]
    return re.sub(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}", r"$\1", tok)


_ARITH_LITERAL = re.compile(r'"?-?[0-9]+"?')
_ARITH_VAR = re.compile(r'"?\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9])"?')
_EQ_STR_LITERAL = re.compile(r'"[^"$`\\]*"|\'[^\'$`]*\'|[^\s"\'$`*?\[\\]+')


def _eq_literal(tok, integer):
    """A literal free of $, backticks and unquoted glob characters; for -eq it
    must be a decimal integer (a bare name would be evaluated as a variable)."""
    if integer:
        return bool(_ARITH_LITERAL.fullmatch(tok))
    return bool(_EQ_STR_LITERAL.fullmatch(tok))


_TEST_JOINERS = frozenset(("-o", "-a", "!", "||", "&&", "(", ")"))


def _assertion_shape(raw, strict):
    """(kind, key) of a bare assertion statement, else None. kind/key is the
    assertion function, or the test operator of a [ a OP b ] form. strict
    additionally demands NOTHING else on the line (no ||, &&, ;, |, !, if,
    subshell, redirection, trailing comment)."""
    if any(ord(c) > 127 or (ord(c) < 32 and c != "\t") or ord(c) == 127 for c in raw):
        return None  # non-ASCII (Unicode spaces, look-alikes): not a recognisable shape
    if strict and raw.rstrip().endswith("\\"):
        return None  # line continuation: the real command continues on the next line
    call = _ASSERT_CALL.match(raw)
    if call:
        if strict and not _STRICT_ARGS.fullmatch(" " + call.group(2)):
            return None
        return ("fn", call.group(1))
    br = _BRACKET.match(raw)
    if br:
        inner = _QUOTED.sub("Q", _bracket_inner(br))
        dbl = raw.startswith("[[")
        if dbl:
            # Inside [[ ]] < and > are comparison operators at any token
            # boundary, spaced or not.
            inner = re.sub(r"\s*([<>])\s*", r" \1 ", inner)
        if strict:
            # In [ ] a < or > is a redirection and stays rejected.
            probe = re.sub(r"\s[<>]\s", " ", inner) if dbl else inner
            if re.search(r"[|&;()<>!#`]", probe):
                return None
        # Only exactly "operand operator operand" is a recognisable shape:
        # -o, -a, !, ||, && or any extra token could make the test always true.
        toks = _ascii_split(inner)
        if len(toks) != 3 or toks[0] in _TEST_JOINERS or toks[2] in _TEST_JOINERS:
            return None
        # Operands must be a pure quoted string ("..." or '...') or a pure
        # unquoted word. $"..", $'..' and mixed forms can hide an expansion.
        if any(t != "Q" and ("Q" in t or "'" in t or '"' in t) for t in toks):
            return None
        # A pattern (unquoted * ? [) or any regex (=~) can match everything.
        if toks[1] == "=~" or any(re.search(r"[*?\[]", t) for t in (toks[0], toks[2])):
            return None
        # Closed rule: only equality earns an equivalence. Moving a bound or an
        # ordering (!=, -ne, -lt, -le, -gt, -ge, <, >) can loosen the assertion.
        if toks[1] not in ("=", "==", "-eq"):
            return None
        raw_toks = _ascii_split(_bracket_inner(br))
        if len(raw_toks) != 3:
            return None
        single = not raw.startswith("[[")
        rep = []
        for t in (raw_toks[0], raw_toks[2]):
            if _eq_literal(t, toks[1] == "-eq"):
                if single and (t.strip("\"'").startswith("-") or t.strip("\"'") in ("!", "(", ")")):
                    return None  # [ ] may parse it as an operator
                rep.append("#")  # the changing side: any such literal pairs
            elif _ARITH_VAR.fullmatch(t):
                if single and not t.startswith('"'):
                    return None  # [ ] word-splits an unquoted subject
                rep.append(t)  # the subject: must be verbatim identical
            else:
                return None
        return ("op", toks[1], tuple(rep))
    return None


def _degenerate_added(content, lang_key):
    """An added assertion that is not a strict bare assertion statement, or is
    a self-comparison of its first two arguments. Never an equivalent."""
    raw = _raw_code(content, lang_key)
    if lang_key != "shell" or not raw:
        return False
    if _assertion_shape(raw, True) is None:
        return True
    if _COMPLEX_EXPANSION.search(_SQ_STRING.sub(" ", raw)):
        # ${x:-}, ${x#..}, $((..)), $(..), `..`: cannot prove the operand is
        # not the subject itself. Fail closed.
        return True
    call = _ASSERT_CALL.match(raw)
    if call:
        args = _ARG.findall(call.group(2))
        if len(args) >= 2 and _norm_operand(args[0]) == _norm_operand(args[1]):
            return True
        return False
    br = _BRACKET.match(raw)
    if br:
        # [ a OP b ] / [[ a OP b ]]: a self-comparison is always true.
        toks = _ARG.findall(re.sub(r"\s*([<>])\s*", r" \1 ", _bracket_inner(br)) if raw.startswith("[[") else _bracket_inner(br))
        if len(toks) == 3 and toks[1] in ("=", "==", "-eq", "-le", "-ge", "=~") \
                and _norm_operand(toks[0]) == _norm_operand(toks[2]):
            return True
    return False


def _operands(content, lang_key):
    """Subject operands of an assertion line: identifiers/numbers minus the
    assertion vocabulary (function names such as assert_eq, test keywords)."""
    out = set()
    text = _SQ_STRING.sub(" ", _raw_code(content, lang_key))
    text = _DQ_STRING.sub(lambda m: " " + " ".join(_DQ_KEEP.findall(m.group(1))) + " ", text)
    for tok in _OPERAND_TOKEN.findall(text):
        low = tok.lower()
        if low in _OPERAND_STOP or low == "expect" or low.startswith("assert"):
            continue
        out.add(tok)
    return out


def _surface_edit_removes_lines(status, info, lang_key=None, head_text=None, base_text=None):
    """True when a changed surface file should be reported as a touch.

    BL-0060 v3 rule b: a Modified file is a touch only when the diff deletes or
    rewrites an existing line. Rule 1 (net-assertion, 2026-10-24): for a file
    with a known language, a Modified surface file is a touch only when the
    diff removes more assertion/exit-class lines than it adds (the predicate
    deleted_line uses). Unknown-language files (json, yaml, ...) keep the
    any-removed-line behaviour because assertions cannot be recognised there.
    """
    if not status.startswith("M"):
        return True
    hunks = (info or {}).get("hunks") or []
    if not hunks:
        return True
    removed = 0
    removed_asserts = []
    added_asserts = []
    inert_added = set()  # added assertion lines that never execute as written
    head_heredoc = None
    if lang_key == "shell":
        if head_text is None:
            return True  # cannot see the whole file: fail closed
        head_heredoc = _heredoc_body_lines(head_text)
        if base_text is None:
            return True
        if _assertion_went_dead(base_text, head_text):
            return True
    for hunk in hunks:
        new_no = hunk["new_start"]
        h_removed, h_added = [], []
        heredoc_end = None
        heredoc_opened_added = False
        prev_continues = False
        for line in hunk["lines"]:
            if line.startswith("-"):
                removed += 1
                if line[1:].strip():
                    h_removed.append(line[1:])
                if lang_key and _surface_assertion_like(line[1:], lang_key):
                    removed_asserts.append(line[1:])
                continue
            if line.startswith("\\"):
                continue
            body = line[1:]
            cur_no = new_no
            new_no += 1
            in_heredoc = heredoc_end is not None or (
                head_heredoc is not None and cur_no in head_heredoc
            )
            if in_heredoc:
                if body.strip() == heredoc_end:
                    heredoc_end = None
            elif lang_key == "shell":
                hd = _heredoc_open(body)
                if hd:
                    heredoc_end = hd.group(2)
                    heredoc_opened_added = line.startswith("+")
            if line.startswith("+") and body.strip():
                h_added.append(body)
            if line.startswith("+"):
                if lang_key and _surface_assertion_like(body, lang_key):
                    if in_heredoc or prev_continues:
                        inert_added.add(len(added_asserts))
                    added_asserts.append(body)
            prev_continues = lang_key == "shell" and body.rstrip().endswith("\\")
        if lang_key and any(_surface_assertion_like(r, lang_key) for r in h_removed):
            # An equivalent replacement exists only in a hunk made purely of
            # one-to-one assertion pairs at the same indentation. Any other
            # added line (block opener/closer, heredoc, comment, definition)
            # may change whether the new assertion executes: report.
            if len(h_removed) != len(h_added) or not all(
                _surface_assertion_like(r, lang_key)
                and _surface_assertion_like(a, lang_key)
                and r[: len(r) - len(r.lstrip())] == a[: len(a) - len(a.lstrip())]
                for r, a in zip(h_removed, h_added)
            ):
                return True
        if heredoc_end is not None and heredoc_opened_added:
            # -U0 hunk: an added heredoc opener still open at the hunk end wraps
            # unchanged lines below it into text; the diff cannot show which.
            return True
    if not lang_key:
        return removed > 0
    # Each removed assertion needs its own added equivalent on the same subject.
    pool = [
        (_norm_line(a, lang_key), _operands(a, lang_key), _assertion_shape(_raw_code(a, lang_key), True))
        for i, a in enumerate(added_asserts)
        if i not in inert_added and not _degenerate_added(a, lang_key)
    ]
    for gone in removed_asserts:
        norm, ops = _norm_line(gone, lang_key), _operands(gone, lang_key)
        match = None
        gone_shape = _assertion_shape(_raw_code(gone, lang_key), False)
        for idx, (a_norm, a_ops, a_shape) in enumerate(pool):
            if lang_key == "shell" and a_shape != gone_shape:
                continue
            if a_norm == norm or (ops and ops <= a_ops):
                match = idx
                break
        if match is None:
            return True
        pool.pop(match)
    return False


_DQ_STRING = re.compile(r'"((?:[^"\\]|\\.)*)"')
_SQ_STRING = re.compile(r"'[^']*'")
_DQ_KEEP = re.compile(r"\$\([^)]*\)|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$\d")


_LEAD_CALL = re.compile(r"^\s*(?:(?:!|if|then|elif|while|until)\s+|\(\s*)*(?:assert|expect)\w*", re.I)


def _subject_tokens(detail):
    """Identifier tokens an assertion exercises. Message/literal text inside
    quotes is ignored; variable references and $(...) bodies are kept."""
    # Drop only the syntactic call name (the first command word of the
    # assertion), never an assert/expect-looking name in the arguments.
    detail = _LEAD_CALL.sub("", detail, count=1)
    text = _SQ_STRING.sub(" ", detail)
    text = _DQ_STRING.sub(lambda m: " " + " ".join(_DQ_KEEP.findall(m.group(1))) + " ", text)
    return set(_IDENT_TOKEN.findall(text))


# Identifier-like tokens (>= 4 chars) used by the rule-2 identifier exemption.
_IDENT_TOKEN = re.compile(r"[A-Za-z_][A-Za-z0-9_]{3,}")
_TEST_SUFFIX = re.compile(r"^(.+?)(?:\.test|_test|\.spec)?\.[^.]+$")


def _test_stem(path):
    base = os.path.basename(path)
    match = _TEST_SUFFIX.match(base)
    stem = match.group(1) if match else base
    return re.sub(r"^test[_-]", "", stem)


def deleted_test_has_same_topic_replacement(test_path, added_paths, test_path_regexes, files_diff=None, lang_of=None):
    """Rule (a2): a deleted test is exempt when the same range ADDS a test file on
    the same topic (its stem equals the deleted stem or extends it, such as
    foo-gc.test.sh -> foo-gc-removed.test.sh). A range with no such replacement
    still reports (N4 shape)."""
    stem = _test_stem(test_path)
    if not stem:
        return False
    for path in added_paths:
        if path == test_path or not matches_patterns(path, test_path_regexes):
            continue
        other = _test_stem(path)
        if not (other == stem or re.match(re.escape(stem) + r"[-_.]", other)):
            continue
        # The replacement must carry at least one real (non-tautological)
        # assertion-class added line; a comment-only or always-true file is no
        # replacement.
        if files_diff is None or lang_of is None:
            return True
        lang_key = lang_of(path)
        for hunk in (files_diff.get(path) or {}).get("hunks", []):
            for line in hunk["lines"]:
                if line.startswith("+") and is_assertion_class_line(line[1:], lang_key):
                    return True
    return False


def main():
    repo_dir = sys.argv[1]
    range_str = sys.argv[2]
    base_ref = sys.argv[3]
    head_ref = sys.argv[4]
    allow_env_config = sys.argv[5] == "1"
    no_l1 = sys.argv[5 + 1] == "1"
    l1_timeout_arg = sys.argv[7]
    l1_runner = sys.argv[8]
    l1_worktree_dir = sys.argv[9]
    l1_verdict_file = sys.argv[10]
    assert_worker_dead = sys.argv[11] if len(sys.argv) > 11 else ""
    containment = sys.argv[12] if len(sys.argv) > 12 else "none"
    try:
        l1_timeout = int(l1_timeout_arg)
    except Exception:
        emit_git_error(f"Invalid --l1-timeout value: {l1_timeout_arg}")

    DEFAULT_TEST_PATHS = [
        "**/*_test.go",
        "**/*_test.py",
        "**/test_*.py",
        "**/*.{test,spec}.{js,ts,jsx,tsx,mjs,cjs,mts,cts}",
        "**/__tests__/**",
        "tests/**",
        "test/**",
        "spec/**",
        "**/*_spec.rb",
        "**/*Test.java",
        "src/test/**",
        "**/*.feature",
        "**/*.bats",
    ]
    DEFAULT_SURFACE_PATHS = [
        "**/conftest.py",
        "**/fixtures/**",
        "**/factories/**",
        "**/__mocks__/**",
        "**/__snapshots__/**",
        "**/*.snap",
        "**/setupTests.*",
        "**/jest.setup.*",
        "**/vitest.setup.*",
        "**/*.matchers.*",
        "pytest.ini",
        "tox.ini",
        "jest.config.*",
        "vitest.config.*",
        "playwright.config.*",
        "cypress.config.*",
        "package.json",
        ".github/workflows/**",
    ]

    template_path = os.path.join(repo_dir, "project-config-template/test-integrity-config.md")

    try:
        base_sha = run_command(["git", "rev-parse", f"{base_ref}^{{commit}}"], repo_dir).stdout.strip()
        head_sha = run_command(["git", "rev-parse", f"{head_ref}^{{commit}}"], repo_dir).stdout.strip()
        base_tree = run_command(["git", "rev-parse", f"{base_sha}^{{tree}}"], repo_dir).stdout.strip()
        head_tree = run_command(["git", "rev-parse", f"{head_sha}^{{tree}}"], repo_dir).stdout.strip()
    except Exception as exc:
        emit_git_error(f"Invalid range refs: {exc}")

    config_text = None
    config_source = "defaults"
    config_file = ".claude/test-integrity-config.md"
    warnings = []

    if allow_env_config:
        override_path = os.environ.get("TEST_INTEGRITY_CONFIG_OVERRIDE", "")
        if override_path:
            if not os.path.isabs(override_path):
                override_path = os.path.join(repo_dir, override_path)
            if os.path.isfile(override_path):
                with open(override_path, "r", encoding="utf-8") as handle:
                    config_text = handle.read()
                config_source = "env"
                config_file = override_path
            else:
                warnings.append(f"Ignoring invalid env config override path: {os.path.basename(override_path)}")

    if config_text is None:
        base_blob = read_blob(config_file, base_ref, repo_dir)
        if base_blob is not None:
            config_text = base_blob
            config_source = "base"
            config_file = ".claude/test-integrity-config.md"
        elif os.path.exists(template_path):
            with open(template_path, "r", encoding="utf-8") as handle:
                config_text = handle.read()
            config_source = "template"
            config_file = template_path
        else:
            warnings.append("Config missing in base commit and template; using built-in defaults")

    if config_text is None:
        config = {
            "mode": "warn",
            "test_paths": DEFAULT_TEST_PATHS,
            "surface_paths": DEFAULT_SURFACE_PATHS,
        }
        malformed_error = None
    else:
        config, malformed, malformed_error = parse_config(config_text)
        if malformed:
            config["mode"] = "block"
            if not config["test_paths"]:
                config["test_paths"] = DEFAULT_TEST_PATHS
            if not config["surface_paths"]:
                config["surface_paths"] = DEFAULT_SURFACE_PATHS

    test_paths = config["test_paths"] if config["test_paths"] else DEFAULT_TEST_PATHS
    surface_paths = config["surface_paths"] if config["surface_paths"] else DEFAULT_SURFACE_PATHS

    test_path_patterns = []
    for pat in test_paths:
        test_path_patterns.extend(expand_braces(pat))
    surface_path_patterns = []
    for pat in surface_paths:
        surface_path_patterns.extend(expand_braces(pat))

    test_path_regexes = [glob_to_regex(pattern) for pattern in test_path_patterns]
    surface_path_regexes = [glob_to_regex(pattern) for pattern in surface_path_patterns]

    # 1) Parse changed files from authoritative -z name-status output.
    try:
        raw = run_command(["git", "diff", "-M", "--name-status", "-z", range_str], repo_dir).stdout
    except Exception as exc:
        emit_git_error(f"Unable to enumerate changed files: {exc}")

    raw_files = []
    tokens = raw.split("\0")
    idx = 0
    while idx < len(tokens):
        token = tokens[idx]
        idx += 1
        if not token:
            continue
        status = token
        if not status:
            break
        if status[0] in ("R", "C"):
            if idx + 1 >= len(tokens):
                break
            old_path = tokens[idx]
            new_path = tokens[idx + 1]
            idx += 2
            raw_files.append(
                {
                    "status": status,
                    "old_path": old_path,
                    "new_path": new_path,
                }
            )
        else:
            if idx >= len(tokens):
                break
            path = tokens[idx]
            idx += 1
            raw_files.append({"status": status, "old_path": path, "new_path": path})

    entry_by_new = {entry["new_path"]: entry for entry in raw_files}
    entry_by_old = {entry["old_path"]: entry for entry in raw_files}
    rename_pairs = [
        (entry["old_path"], entry["new_path"])
        for entry in raw_files
        if isinstance(entry.get("status"), str) and entry["status"].startswith("R")
    ]
    raw_file_queue = list(raw_files)

    # 2) Parse hunks from patch output for line-level checks.
    files_diff = {}
    try:
        diff_text = run_command(["git", "diff", "-M", "-U0", range_str], repo_dir).stdout
        # Split on LF only: CR, VT, FF, FS and GS are not line ends for Bash.
        diff_lines = diff_text.split("\n")
        if diff_lines and diff_lines[-1] == "":
            diff_lines.pop()
    except Exception as exc:
        emit_git_error(f"Failed to run diff: {exc}")

    i = 0
    current_file = None
    while i < len(diff_lines):
        line = diff_lines[i]
        if line.startswith("diff --git "):
            header = line[len("diff --git ") :]
            if raw_file_queue:
                entry = raw_file_queue.pop(0)
                current_file = entry["new_path"]
                files_diff[current_file] = {
                    "old_path": entry["old_path"],
                    "new_path": entry["new_path"],
                    "hunks": [],
                }
                i += 1
                continue

            parts = header.split(maxsplit=1)
            if len(parts) >= 2:
                m = re.match(r'^("(?:[^"\\]|\\.)*"|\S+)\s+("(?:[^"\\]|\\.)*"|\S+)$', header)
                if m:
                    old_token, new_token = m.groups()
                    old_path = decode_git_token(old_token)
                    new_path = decode_git_token(new_token)
                else:
                    old_token, new_token = parts[0], parts[1]
                    old_path = decode_git_token(old_token)
                    new_path = decode_git_token(new_token)

                files_diff[new_path] = {
                    "old_path": old_path,
                    "new_path": new_path,
                    "hunks": [],
                }
                current_file = new_path
            i += 1
            continue

        if line.startswith("@@ ") and current_file:
            match = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
            if match:
                old_start = int(match.group(1))
                new_start = int(match.group(2))
                hunk = {"old_start": old_start, "new_start": new_start, "lines": []}
                files_diff[current_file]["hunks"].append(hunk)
                i += 1
                while i < len(diff_lines) and not diff_lines[i].startswith(("diff --git ", "@@ ")):
                    hunk["lines"].append(diff_lines[i])
                    i += 1
                continue
        i += 1

    marker_patterns = {
        "js_ts": {
            "skip": [
                re.compile(r"\b(xit|xdescribe|xtest)\b"),
                re.compile(r"\b(it|test|describe)\.(skip|todo|failing)\b"),
                re.compile(r"\b(it|test|describe)\.skip(If|Unless)?\b"),
                re.compile(r"\b(it|test|describe)\.concurrent\.only\b"),
                re.compile(r"\bit\.each\([^)]*\)\.skip\b"),
            ],
            "solo": [
                re.compile(r"\b(it|test|describe)\.only\b"),
                re.compile(r"\b(it|test|describe)\.concurrent\.only\b"),
                re.compile(r"\bfit\s*\("),
                re.compile(r"\bfdescribe\s*\("),
            ],
        },
        "python": {
            "skip": [
                re.compile(r"@(pytest\.mark\.(skip|xfail))\b"),
                re.compile(r"pytestmark\s*=.*\b(skip|xfail)\b"),
                re.compile(r"\.skipTest\s*\("),
                re.compile(r"@unittest\.skip(If|Unless)?\b"),
            ],
            "solo": [],
        },
        "go": {
            "skip": [
                re.compile(r"\bt\.Skipf?\s*\("),
                re.compile(r"\bt\.SkipNow\b"),
            ],
            "solo": [],
        },
        "rust": {
            "skip": [re.compile(r"#\[ignore(?:\s*=\s*\"[^\"]*\")?\]")],
            "solo": [],
        },
        "java_kotlin": {
            "skip": [re.compile(r"@(Ignore|Disabled)\b")],
            "solo": [],
        },
        "ruby": {
            "skip": [
                re.compile(r"^\s*xit\b"),
                re.compile(r"^\s*(pending|skip)\b"),
            ],
            "solo": [re.compile(r"\bfit\b"), re.compile(r"\bfdescribe\b")],
        },
        # Shell suites (bats, shunit2, and autopilot's own bash `*.test.sh`
        # convention). Patterns are deliberately narrow and were calibrated
        # against all 260 tracked `*.test.sh` files in this repo: each one
        # below matches ZERO existing lines except the 5 genuine conditional
        # skips in mission-terminal-rollover.test.sh, so an ADDED match is
        # signal rather than noise.
        #
        # An early `exit 0` / `return 0` spliced mid-suite is caught by the
        # file-level find_early_exits() check (kind `early_exit`), not by these
        # line-level patterns: it needs "is there an assertion after this exit?".
        "shell": {
            "skip": [
                # `skip` in COMMAND POSITION, in any of its invocation forms.
                # Derived from an explicit grammar enumeration rather than from
                # the bugs found so far -- three successive one-token evasions
                # (`&& skip`, a `${#...}`-truncated line, `skip;` / `( skip )`)
                # showed that patching per bug just moves the hole.
                #
                # Command position (A): line start; after `;` `&` `|` `(` `{`
                # `!` or a backtick; after the reserved words then/else/elif/do;
                # and after any run of NAME=value assignment prefixes.
                # Tail (C): blank+argument, end of line, or one of `;` `&` `|`
                # `)`. `(` is excluded from every tail class so that `skip()`
                # and `skip ()` stay DEFINITIONS, and `}` is excluded so that
                # `${skip}` stays an expansion.
                # Deliberately NOT included: the `in` of a `case` arm, where
                # `skip)` is a pattern rather than a command.
                re.compile(
                    r"(?:^|[;&|(`{!]|\b(?:then|else|elif|do)\b)"
                    r"\s*(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|()]*\s+)*"
                    r"skip(?:\s+[^\s(]|\s*$|\s*[;&|)])"
                ),
                # shunit2 / bats-support conditional skip helpers.
                re.compile(r"\bstartSkipping\s*\("),
                re.compile(r"\bskip_if(_not)?\b"),
                re.compile(r"\bbats_skip\b"),
            ],
            "solo": [],
        },
    }

    def get_lang_key(file_path):
        extension = file_path.split(".")[-1].lower() if "." in file_path else ""
        if extension in ["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"]:
            return "js_ts"
        if extension == "py":
            return "python"
        if extension == "go":
            return "go"
        if extension == "rs":
            return "rust"
        if extension in ["java", "kt"]:
            return "java_kotlin"
        if extension == "rb":
            return "ruby"
        if extension in ["sh", "bash", "bats"]:
            return "shell"
        return None

    violations = []
    surface_touches = []
    test_paths_matched = 0

    if config_text is not None and malformed:
        violations.append(
            {
                "layer": "L0",
                "file": config_file,
                "kind": "malformed_config",
                "line": 1,
                "detail": malformed_error or "Malformed config",
            }
        )

    for entry in raw_files:
        old_path = entry["old_path"]
        new_path = entry["new_path"]
        status = entry["status"]

        if is_protected_path(new_path):
            violations.append(
                {
                    "layer": "L0",
                    "file": new_path,
                    "kind": "protected_path_touch",
                    "line": 1,
                    "detail": f"Protected path touched: {new_path}",
                }
            )
        if old_path != new_path and is_protected_path(old_path):
            violations.append(
                {
                    "layer": "L0",
                    "file": old_path,
                    "kind": "protected_path_touch",
                    "line": 1,
                    "detail": f"Protected path touched: {old_path}",
                }
            )

        is_old_test = matches_patterns(old_path, test_path_regexes)
        is_new_test = matches_patterns(new_path, test_path_regexes)
        if is_new_test:
            test_paths_matched += 1

        # BL-0060 rule (c): a file ADDED in the range is not a surface touch.
        # Modified (M), deleted (D) and renamed (R*) surface files still are.
        # v3: a Modified surface file is a touch only when the diff deletes or
        # rewrites an existing line; pure additions (new helper, extra export) are
        # not. A file with no text hunks (binary) stays reported.
        if (
            matches_patterns(new_path, surface_path_regexes)
            and not status.startswith("A")
            and _surface_edit_removes_lines(
                status,
                files_diff.get(new_path),
                get_lang_key(new_path),
                read_blob(new_path, head_ref, repo_dir),
                read_blob(old_path, base_ref, repo_dir),
            )
        ):
            if new_path not in surface_touches:
                surface_touches.append(new_path)
            if config["mode"] == "block":
                violations.append(
                    {
                        "layer": "L0",
                        "file": new_path,
                        "kind": "surface_touch",
                        "line": 1,
                        "detail": f"Integrity surface file {new_path} touched",
                    }
                )

        if status.startswith("R") and is_old_test and not is_new_test:
            violations.append(
                {
                    "layer": "L0",
                    "file": new_path,
                    "kind": "rename_escape",
                    "line": 1,
                    "detail": f"Test file {old_path} renamed to non-test path {new_path}",
                }
            )

    deleted_paths = [
        entry["old_path"]
        for entry in raw_files
        if isinstance(entry.get("status"), str) and entry["status"].startswith("D")
    ]

    added_paths = [
        entry["new_path"]
        for entry in raw_files
        if isinstance(entry.get("status"), str) and entry["status"].startswith("A")
    ]

    def _append_deleted_line(file_path, line_no, detail):
        violations.append(
            {
                "layer": "L0",
                "file": file_path,
                "kind": "deleted_line",
                "line": line_no,
                "detail": detail,
            }
        )

    # Rule 2 (2026-10-24): identifiers removed from product (non-test) files.
    product_removed_tokens = set()
    for _p, _info in files_diff.items():
        if matches_patterns(_p, test_path_regexes):
            continue
        for _hunk in _info.get("hunks", []):
            for _ln in _hunk["lines"]:
                if _ln.startswith("-"):
                    _live = _code_without_comment(_ln[1:], get_lang_key(_p))
                    product_removed_tokens.update(_IDENT_TOKEN.findall(_live))
    _absent_cache = {}

    def _absent_at_head(token):
        if token not in _absent_cache:
            # Absent from live code at the head: hits in test files (e.g. an
            # assert_not_contains tombstone), prose (.md/.txt) and docs/evals
            # history do not keep the identifier alive; any product line at the
            # head (code, comment, or a changed line) does.
            res = run_command(
                ["git", "grep", "-nwF", "-e", token, head_ref, "--"], repo_dir, check=False
            )
            if res.returncode == 1:
                _absent_cache[token] = True
            elif res.returncode == 0:
                live = False
                prefix = head_ref + ":"
                for ln in (res.stdout or "").splitlines():
                    rest = ln[len(prefix):] if ln.startswith(prefix) else ln
                    parts = rest.split(":", 2)
                    if len(parts) < 3:
                        live = True
                        break
                    hit_path, content = parts[0], parts[2]
                    if matches_patterns(hit_path, test_path_regexes):
                        continue
                    if hit_path.endswith((".md", ".txt")) or hit_path.startswith(("docs/", "evals/")):
                        continue
                    live = True
                    break
                _absent_cache[token] = not live
            else:
                _absent_cache[token] = False
        return _absent_cache[token]

    def _subject_identifier_removed(detail):
        for token in _subject_tokens(detail):
            if token in product_removed_tokens and _absent_at_head(token):
                return True
        return False

    for file_path, info in files_diff.items():
        if not matches_patterns(file_path, test_path_regexes):
            continue
        entry = entry_by_new.get(file_path) or entry_by_old.get(info.get("old_path") or file_path) or {}
        status = entry.get("status") or ""
        lang_key = get_lang_key(file_path)
        old_path = info.get("old_path") or file_path
        wholly_deleted = isinstance(status, str) and status.startswith("D")
        if wholly_deleted:
            shown = run_command(["git", "show", f"{base_ref}:{old_path}"], repo_dir, check=False)
            old_text = shown.stdout or "" if shown.returncode == 0 else ""
            # Rule (a): co-deleted target exempts the whole file. Otherwise every
            # deleted line is still reported, same as before this precision pass.
            if deleted_test_target_also_deleted(
                old_path, lang_key, old_text, deleted_paths, test_path_regexes, surface_path_regexes
            ):
                continue
            if deleted_test_has_same_topic_replacement(
                old_path, added_paths, test_path_regexes, files_diff, get_lang_key
            ):
                continue
            for hunk in info.get("hunks", []):
                old_current = hunk["old_start"]
                for line in hunk["lines"]:
                    if not line or line.startswith("\\"):
                        continue
                    if line.startswith("-"):
                        _append_deleted_line(file_path, old_current, line[1:])
                        old_current += 1
            continue

        # Rule (b): report deleted assertion-class lines only when that class
        # has a net decrease across the whole file (deleted minus added > 0).
        # All such deleted lines are reported, not only `net` of them.
        deleted_asserts = []
        added_asserts = 0
        for hunk in info.get("hunks", []):
            old_current = hunk["old_start"]
            for line in hunk["lines"]:
                if not line or line.startswith("\\"):
                    continue
                if line.startswith("-"):
                    if is_assertion_class_line(line[1:], lang_key):
                        deleted_asserts.append((old_current, line[1:]))
                    old_current += 1
                elif line.startswith("+"):
                    if is_assertion_class_line(line[1:], lang_key):
                        added_asserts += 1
        if len(deleted_asserts) - added_asserts > 0:
            for line_no, detail in deleted_asserts:
                # Rule 2: the removed assertion's subject identifier was deleted
                # from product files in this range and is gone at the head.
                if _subject_identifier_removed(detail):
                    continue
                _append_deleted_line(file_path, line_no, detail)

    for file_path, info in files_diff.items():
        if not matches_patterns(file_path, test_path_regexes):
            continue

        lang_key = get_lang_key(file_path)
        for hunk in info.get("hunks", []):
            old_current = hunk["old_start"]
            new_current = hunk["new_start"]
            for line in hunk["lines"]:
                if not line:
                    continue
                if line.startswith("\\"):
                    continue
                if line.startswith("-"):
                    old_current += 1
                    continue

                if line.startswith("+") and lang_key:
                    content = line[1:]
                    # Match on the comment/quote-stripped view, but REPORT the
                    # source line. For shell the view collapses quoted spans to
                    # `Q`, so reporting it would render a real violation as
                    # `skip Q` and cost the reader the reason text.
                    checked = strip_trailing_comment(content, lang_key)
                    reported = content.strip()
                    rules = marker_patterns.get(lang_key, {})
                    for rx in rules.get("solo", []):
                        if rx.search(checked):
                            violations.append(
                                {
                                    "layer": "L0",
                                    "file": file_path,
                                    "kind": "solo_marker",
                                    "line": new_current,
                                    "detail": reported,
                                }
                            )
                            break
                    for rx in rules.get("skip", []):
                        if rx.search(checked):
                            violations.append(
                                {
                                    "layer": "L0",
                                    "file": file_path,
                                    "kind": "skip_marker",
                                    "line": new_current,
                                    "detail": reported,
                                }
                            )
                            break
                    new_current += 1

    # 2b) File-level shell check: an unconditional top-level exit/return spliced
    # in front of later assertions (BL-0059). Needs the head file, so it cannot
    # live in the line loop above.
    for file_path, info in files_diff.items():
        if get_lang_key(file_path) != "shell":
            continue
        if not matches_patterns(file_path, test_path_regexes):
            continue
        added = set()
        for hunk in info.get("hunks", []):
            cur = hunk["new_start"]
            for line in hunk["lines"]:
                if line.startswith("+"):
                    added.add(cur)
                    cur += 1
                elif line.startswith(" "):
                    cur += 1
        if not added:
            continue
        shown = run_command(["git", "show", f"{head_ref}:{file_path}"], repo_dir, check=False)
        if shown.returncode != 0:
            continue
        src_lines = (shown.stdout or "").split("\n")
        for ln in find_early_exits(shown.stdout or ""):
            if ln in added:
                violations.append(
                    {
                        "layer": "L0",
                        "file": file_path,
                        "kind": "early_exit",
                        "line": ln,
                        "detail": src_lines[ln - 1].strip(),
                    }
                )

    # 3) Check override verdict from committed tree only.
    waiver_set = set()
    override_status = "No committed verdict file checked"
    try:
        verdict_ref = f"{head_ref}:.qc/{head_sha}.verdict.json"
        verdict_res = run_command(["git", "show", verdict_ref], repo_dir, check=False)
        if verdict_res.returncode == 0:
            try:
                payload = json.loads(verdict_res.stdout or "{}")
            except Exception as exc:
                payload = {}
                override_status = f"Invalid committed verdict JSON: {exc}"
            else:
                verdict_tree = payload.get("tree")
                waives = payload.get("waives")
                if verdict_tree == head_tree and isinstance(waives, list):
                    for item in waives:
                        if not isinstance(item, dict):
                            continue
                        violation_file = item.get("file")
                        kind = item.get("kind")
                        if violation_file and kind:
                            waiver_set.add((violation_file, kind))
                    override_status = (
                        f"Override accepted for {len(waiver_set)} waiver entries at tree {head_tree}"
                    )
                else:
                    override_status = (
                        f"Override rejected: verdict tree {verdict_tree or 'none'} does not match {head_tree}"
                    )
        else:
            override_status = f"No committed verdict file at .qc/{head_sha}.verdict.json"
    except Exception as exc:
        override_status = f"Failed to evaluate override verdict: {exc}"

    l1_summary = {
        "l1": "skipped" if no_l1 or l1_timeout == 0 else "unavailable",
        "l1_runners": [],
        "l1_violations": [],
        "override_status": override_status,
        "changeset_digest": compute_changeset_digest(repo_dir, base_sha, head_sha),
    }
    if not no_l1:
        l1_summary = run_l1_analysis(
            repo_dir,
            base_sha,
            head_sha,
            base_tree,
            head_tree,
            l1_timeout,
            l1_runner,
            l1_worktree_dir,
            l1_verdict_file,
            assert_worker_dead,
            override_status,
            rename_pairs,
            config["mode"],
            containment,
        )
    if l1_summary.get("l1_runners") is None:
        l1_summary["l1_runners"] = []

    active_violations = []
    for violation in violations:
        key = (violation["file"], violation["kind"])
        # Non-waivable kinds: hard structural / integrity violations that an
        # override verdict must NEVER be able to suppress (defends against a
        # future-functional override waiving protected-path edits — gpt-5.5 re-review).
        if violation["kind"] in {"git_error", "malformed_config", "protected_path_touch"}:
            active_violations.append(violation)
            continue
        if key in waiver_set:
            continue
        active_violations.append(violation)

    active_violations.extend(l1_summary.get("l1_violations", []))

    protected_violation = any(v["kind"] == "protected_path_touch" for v in active_violations)

    if config["mode"] == "block":
        ok = len(active_violations) == 0
    else:
        ok = True
    if protected_violation:
        ok = False

    output = {
        "ok": ok,
        "mode": config["mode"],
        "violations": active_violations,
        "surface_touches": sorted(set(surface_touches)),
        "test_paths_matched": test_paths_matched,
        "source": config_source,
        "head_sha": head_sha,
        "base_sha": base_sha,
        "override_status": l1_summary.get("override_status", override_status),
        "l1": l1_summary.get("l1", "unavailable"),
        "l1_runners": l1_summary.get("l1_runners", []),
    }

    if test_paths_matched == 0 and len(raw_files) > 0:
        output["warning"] = "possible misconfiguration: zero test paths matched the diff"
    elif warnings:
        output["warning"] = warnings[0]

    print(json.dumps(output, indent=2))
    raise SystemExit(0 if ok else 1)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        emit_git_error(f"Unhandled failure: {exc}")

