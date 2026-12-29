#!/usr/bin/env python3
"""reread-stats.py — transcript waste statistics (stdlib only).

Usage:
  python3 scripts/reread-stats.py [--window N] [--self-test] FILE.jsonl [...]

Measures, over the last N assistant calls (default 100):
  ctx_len_median          median total input context (input + cache_read +
                          cache_creation tokens) of assistant calls with usage.
  calls_per_hour_span     calls / elapsed hours across the window's timestamps.
  growth_by_source        chars by source, restricted to the selected
                          assistant-call window (from the first selected
                          assistant call onward, except boot:skill_listing
                          which is detected over the whole file): boot:skill_listing (first
                          message carrying the skill listing),
                          tool-result:<tool> for tool results, and
                          text:assistant / text:user for ordinary text.
Prints one JSON object per input file to stdout. --self-test builds a
fixture transcript in a temp dir and asserts the numbers.
"""
import argparse, json, os, statistics, sys, tempfile
from datetime import datetime

def _ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except Exception:
        return None

def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)

def _usage_ctx(msg):
    u = msg.get("usage") or {}
    if not isinstance(u, dict) or not _is_num(u.get("input_tokens")):
        return None
    total = u["input_tokens"]
    for k in ("cache_read_input_tokens", "cache_creation_input_tokens"):
        v = u.get(k)
        if v is None:  # omitted cache fields count as zero
            continue
        if not _is_num(v):
            return None
        total += v
    return total

def _listing_block_len(b):
    """Length of a skill_listing block, or None if not a listing."""
    if not isinstance(b, dict):
        return None
    if b.get("type") == "text" and "skills are available" in str(b.get("text", "")):
        return len(str(b.get("text", "")))
    if b.get("type") in ("skill_listing", "attachment") and (
            b.get("type") == "skill_listing" or b.get("subtype") == "skill_listing"
            or b.get("attachment_type") == "skill_listing"):
        for key in ("text", "content"):
            v = b.get(key)
            if isinstance(v, str):
                return len(v)
            if isinstance(v, list):
                return sum(len(str(x.get("text", ""))) if isinstance(x, dict) else len(str(x)) for x in v)
        return len(json.dumps(b, sort_keys=True, ensure_ascii=False))
    return None

def _first_listing_len(records):
    """Length of the first skill_listing in the whole file, or None.

    Detected separately from the windowed growth scan so an opening
    listing preceding the first selected assistant call still counts."""
    for rec in records:
        if not isinstance(rec, dict):
            continue
        att = rec.get("attachment")
        if isinstance(att, dict):
            n = _listing_block_len({**att, "type": att.get("type") or "attachment"})
            if n is not None:
                return n
        msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
        content = msg.get("content")
        if isinstance(content, str) and "skills are available" in content:
            return len(content)
        if isinstance(content, list):
            for b in content:
                n = _listing_block_len(b)
                if n is not None:
                    return n
    return None

def analyze(path, window=100):
    records = []
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                records.append(json.loads(line))
            except json.JSONDecodeError:
                continue
    # Group assistant records by message id (fallback: timestamp+role) so
    # one API message repeated across records counts as one call.
    seen_keys, distinct_idx, duplicate_idx = set(), [], set()
    key_by_idx = {}
    for i, rec in enumerate(records):
        if not (isinstance(rec, dict) and rec.get("type") == "assistant"):
            continue
        msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
        mid = msg.get("id")
        key = ("id", mid) if mid else ("ts_role", rec.get("timestamp"), rec.get("type"))
        key_by_idx[i] = key
        if key in seen_keys:
            duplicate_idx.add(i)
        else:
            seen_keys.add(key)
            distinct_idx.append(i)
    selected = distinct_idx[-window:] if window > 0 else distinct_idx
    selected_keys = {key_by_idx[i] for i in selected}
    # Usage for a deduplicated id: first record of that id carrying usage,
    # not only the first record (which may have none).
    usage_by_key = {}
    for rec in records:
        if not (isinstance(rec, dict) and rec.get("type") == "assistant"):
            continue
        msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
        mid = msg.get("id")
        key = ("id", mid) if mid else ("ts_role", rec.get("timestamp"), rec.get("type"))
        if key not in usage_by_key:
            c = _usage_ctx(msg)
            if c is not None:
                usage_by_key[key] = c
    cutoff = selected[0] if selected else len(records)
    ctxs, stamps, growth = [], [], {}
    saw_listing = False
    _listing = _first_listing_len(records)
    if _listing is not None:
        growth["boot:skill_listing"] = _listing
        saw_listing = True  # windowed scan must not double-count it
    block_sigs = {}
    id_to_name = {}
    # Map tool_use ids over the whole file so results after the cutoff can
    # still be attributed even if their call predates the window.
    for rec in records:
        msg = rec.get("message") or {}
        content = msg.get("content") if isinstance(msg, dict) else None
        for b in (content if isinstance(content, list) else []):
            if isinstance(b, dict) and b.get("type") == "tool_use" and b.get("id") and b.get("name"):
                id_to_name[b["id"]] = b["name"]
    for i, rec in enumerate(records):
        if i < cutoff:
            continue
        if rec.get("type") == "assistant" and i not in duplicate_idx:
            t = _ts(rec.get("timestamp"))
            if t:
                stamps.append(t)
            msg = rec.get("message") or {}
            c = usage_by_key.get(key_by_idx[i]) if isinstance(msg, dict) else None
            if c is not None:
                ctxs.append(c)
        # Duplicates count as no call (no ctx/stamp above), but their
        # distinct content blocks still count toward growth_by_source.
        if rec.get("type") == "assistant" and i in duplicate_idx:
            if key_by_idx.get(i) not in selected_keys:
                continue
            dedup_key = key_by_idx[i]
        elif rec.get("type") == "assistant":
            dedup_key = key_by_idx.get(i)
        else:
            dedup_key = None
        msg = rec.get("message") or {}
        content = msg.get("content") if isinstance(msg, dict) else None
        if isinstance(content, str):
            if dedup_key is not None:
                sig = ("__str__", content)
                seen = block_sigs.setdefault(dedup_key, set())
                if sig in seen:
                    continue
                seen.add(sig)
            if "skills are available" in content:
                # Skill-listing content: already counted as boot:skill_listing
                # by _first_listing_len; never also count it as ordinary text.
                if not saw_listing:
                    growth["boot:skill_listing"] = growth.get("boot:skill_listing", 0) + len(content)
                    saw_listing = True
                continue
            key = "text:" + str(rec.get("type") or "unknown")
            growth[key] = growth.get(key, 0) + len(content)
            continue
        blocks = content if isinstance(content, list) else []
        for b in blocks:
            if not isinstance(b, dict):
                continue
            if dedup_key is not None:
                try:
                    sig = json.dumps(b, sort_keys=True, ensure_ascii=False)
                except Exception:
                    sig = repr(b)
                seen = block_sigs.setdefault(dedup_key, set())
                if sig in seen:
                    continue
                seen.add(sig)
            if b.get("type") == "tool_result":
                key = "tool-result:" + id_to_name.get(b.get("tool_use_id"), "unknown")
                txt = b.get("content")
                if isinstance(txt, list):
                    txt = "".join(x.get("text", "") for x in txt if isinstance(x, dict))
                growth[key] = growth.get(key, 0) + len(str(txt or ""))
            elif b.get("type") == "text" and "skills are available" in str(b.get("text", "")):
                # Skill-listing content: already counted as boot:skill_listing
                # by _first_listing_len; never also count it as ordinary text.
                if not saw_listing:
                    growth["boot:skill_listing"] = growth.get("boot:skill_listing", 0) + len(str(b.get("text", "")))
                    saw_listing = True
            elif b.get("type") == "text":
                key = "text:" + str(rec.get("type") or "unknown")
                growth[key] = growth.get(key, 0) + len(str(b.get("text", "")))
    span_h = (stamps[-1] - stamps[0]).total_seconds() / 3600 if len(stamps) >= 2 else 0.0
    return {
        "file": path,
        "window": window,
        "calls": len(ctxs),
        "ctx_len_median": statistics.median(ctxs) if ctxs else None,
        "calls_per_hour_span": round(len(stamps) / span_h, 4) if span_h > 0 else None,
        "growth_by_source": dict(sorted(growth.items(), key=lambda kv: -kv[1])),
    }

def self_test():
    with tempfile.TemporaryDirectory(prefix="reread-stats-selftest-") as d:
        p = os.path.join(d, "fixture.jsonl")
        rows = []
        for i in range(3):
            rows.append({"type": "assistant", "timestamp": f"2026-12-28T00:0{i}:00Z",
                         "message": {"usage": {"input_tokens": 10, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 0},
                                     "content": [{"type": "text", "text": "hi"}]}})
        rows.append({"type": "user", "message": {"content": [
            {"type": "text", "text": "The following skills are available: " + "x" * 100}]}})
        with open(p, "w", encoding="utf-8") as fh:
            fh.write("\n".join(json.dumps(r) for r in rows) + "\n")
        r = analyze(p, window=100)
        assert r["calls"] == 3 and r["ctx_len_median"] == 110, r
        assert r["calls_per_hour_span"] == 90.0, r  # 3 calls over 2 minutes
        assert r["growth_by_source"]["boot:skill_listing"] > 100, r
        # In-window listing counted once as boot, not also as text:user.
        assert "text:user" not in r["growth_by_source"], r
        # Duplicate message.id = one call; string content = ordinary text.
        p2 = os.path.join(d, "dup.jsonl")
        rows2 = [
            {"type": "assistant", "timestamp": "2026-12-28T00:00:00Z",
             "message": {"id": "msg_1", "usage": {"input_tokens": 100, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
                         "content": [{"type": "text", "text": "a"}]}},
            {"type": "assistant", "timestamp": "2026-12-28T00:01:00Z",
             "message": {"id": "msg_1", "usage": {"input_tokens": 200, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
                         "content": [{"type": "text", "text": "b"}]}},
            {"type": "user", "timestamp": "2026-12-28T00:02:00Z", "message": {"content": "hello"}},
        ]
        with open(p2, "w", encoding="utf-8") as fh:
            fh.write("\n".join(json.dumps(r) for r in rows2) + "\n")
        r2 = analyze(p2, window=100)
        assert r2["calls"] == 1 and r2["ctx_len_median"] == 100, r2
        assert r2["growth_by_source"]["text:user"] == 5, r2
        # Distinct blocks from the duplicate-id record still count: 1 + 1.
        assert r2["growth_by_source"]["text:assistant"] == 2, r2
        # Boot listing before the first selected call (window=1) still counts.
        p3 = os.path.join(d, "boot.jsonl")
        rows3 = [{"type": "user", "message": {"content": [
            {"type": "text", "text": "The following skills are available: " + "x" * 100}]}}] + [
            {"type": "assistant", "timestamp": f"2026-12-28T00:0{i}:00Z",
             "message": {"usage": {"input_tokens": 10, "cache_read_input_tokens": 0,
                                   "cache_creation_input_tokens": 0},
                         "content": [{"type": "text", "text": "hi"}]}} for i in range(2)]
        with open(p3, "w", encoding="utf-8") as fh:
            fh.write("\n".join(json.dumps(r) for r in rows3) + "\n")
        r3 = analyze(p3, window=1)
        assert r3["growth_by_source"]["boot:skill_listing"] == 136, r3
        # Omitted cache-token fields count as zero when input_tokens present.
        p4 = os.path.join(d, "omitted.jsonl")
        with open(p4, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "assistant", "timestamp": "2026-12-28T00:00:00Z",
                                 "message": {"usage": {"input_tokens": 100},
                                             "content": [{"type": "text", "text": "x"}]}}) + "\n")
        r4 = analyze(p4)
        assert r4["calls"] == 1 and r4["ctx_len_median"] == 100, r4
        # Fix6-3: first record of an id has no usage; second has usage 100.
        p5 = os.path.join(d, "dup-late-usage.jsonl")
        with open(p5, "w", encoding="utf-8") as fh:
            fh.write(json.dumps({"type": "assistant", "timestamp": "2026-12-28T00:00:00Z",
                                 "message": {"id": "msg_late",
                                             "content": [{"type": "text", "text": "a"}]}}) + "\n")
            fh.write(json.dumps({"type": "assistant", "timestamp": "2026-12-28T00:01:00Z",
                                 "message": {"id": "msg_late", "usage": {"input_tokens": 100},
                                             "content": [{"type": "text", "text": "b"}]}}) + "\n")
        r5 = analyze(p5)
        assert r5["calls"] == 1 and r5["ctx_len_median"] == 100, r5
    print("self-test: ok")

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--window", type=int, default=100)
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("files", nargs="*")
    args = ap.parse_args(argv)
    if args.self_test:
        self_test()
        return 0
    if not args.files:
        ap.error("need at least one transcript file (or --self-test)")
    for f in args.files:
        print(json.dumps(analyze(f, args.window)))
    return 0

if __name__ == "__main__":
    sys.exit(main())
