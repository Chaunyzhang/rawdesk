#!/usr/bin/env python3
"""Component & hook inventory for "search before create".

Zero third-party dependencies. Scans source trees and reports:
  - every component / hook definition (name, kind, file:line)
  - duplicate groups: the same normalized name defined in more than one place
    (e.g. Card / CardNew / Card2 / LegacyCard  ->  "card")
  - version-marker names (V2 / New / Old / Copy / Legacy / Temp / trailing digits)
  - --query: fuzzy search before creating a new component or hook

Supported: .tsx .jsx .ts .js .vue .svelte .swift .kt .dart
  - React: PascalCase function / const / class declarations in .tsx/.jsx
  - styled-components / emotion: `const Name = styled.x` / `styled(X)` in any JS/TS file
  - Vue / Svelte: PascalCase file name
  - SwiftUI: `struct Name: View`
  - Jetpack Compose: `@Composable fun Name(`
  - Flutter: `class Name extends StatelessWidget / StatefulWidget / ...`
  - Hooks: `useXxx` function / const declarations in any JS/TS file

Usage:
  python3 -I component-inventory.py <path...> [--query NAME] [--list] [--json] [--strict]
Exit code: 0 normally; 1 with --strict when duplicate groups or version markers exist.
"""
from __future__ import annotations

import argparse
import difflib
import json
import os
import re
import sys
from collections import defaultdict
from pathlib import Path

SKIP_DIRS = {"node_modules", "dist", "build", "out", ".git", "coverage", ".next", ".nuxt",
             ".svelte-kit", ".turbo", ".cache", "DerivedData", "Pods", "vendor", "__snapshots__"}
SKIP_FILE = re.compile(r"\.(test|spec|stories|story|d)\.[a-z]+$|\.d\.ts$")
EXTS = {".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte", ".swift", ".kt", ".dart"}

PASCAL = r"[A-Z][A-Za-z0-9]*"
RE_REACT = [
    re.compile(r"^\s*(?:export\s+)?(?:default\s+)?function\s+(" + PASCAL + r")\s*[(<]", re.M),
    re.compile(r"^\s*(?:export\s+)?(?:const|let)\s+(" + PASCAL + r")\s*(?::[^=]+)?=\s*(?:React\.)?(?:memo|forwardRef)?\s*\(?\s*(?:async\s*)?(?:function\b|\(|[a-z_]\w*\s*=>|<)", re.M),
    re.compile(r"^\s*(?:export\s+)?(?:default\s+)?class\s+(" + PASCAL + r")\s+extends\s+(?:React\.)?(?:Pure)?Component\b", re.M),
]
RE_HOOK = [
    re.compile(r"^\s*(?:export\s+)?(?:default\s+)?function\s+(use[A-Z]\w*)\s*[(<]", re.M),
    re.compile(r"^\s*(?:export\s+)?(?:const|let)\s+(use[A-Z]\w*)\s*(?::[^=]+)?=", re.M),
]
RE_STYLED = re.compile(r"^\s*(?:export\s+)?(?:const|let)\s+(" + PASCAL + r")\s*(?::[^=]+)?=\s*styled\s*[.(]", re.M)
RE_COMPOSE = re.compile(r"@Composable\s+(?:(?:public|internal|private)\s+)?fun\s+(" + PASCAL + r")\s*\(", re.M)
RE_FLUTTER = re.compile(r"^\s*class\s+(" + PASCAL + r")\s+extends\s+(?:StatelessWidget|StatefulWidget|HookWidget|ConsumerWidget|ConsumerStatefulWidget)\b", re.M)
RE_SWIFT = re.compile(r"^\s*(?:public\s+|internal\s+|private\s+|fileprivate\s+)?struct\s+(" + PASCAL + r")\s*:\s*[^{]*\bView\b", re.M)

MARKER_SUFFIX = re.compile(
    r"(?:V\d+|New|Old|Copy|Legacy|Temp|Tmp|Backup|Bak|Alt|Final|Fixed|Updated|Improved|Modern|Enhanced|Next|Clone|\d+)$")
MARKER_PREFIX = re.compile(r"^(?:New|Old|My|Legacy|Temp|Tmp|Copy)(?=[A-Z])")


def split_words(name: str) -> list[str]:
    return [w.lower() for w in re.findall(r"[A-Z]+(?=[A-Z][a-z]|\d|$)|[A-Z]?[a-z]+|\d+", name)]


def normalize(name: str) -> tuple[str, bool]:
    """Strip version markers repeatedly. Returns (normalized_lower, had_marker)."""
    core = name
    hook = core.startswith("use") and len(core) > 3 and core[3].isupper()
    if hook:
        core = core[3:]
    had = False
    for _ in range(4):
        new = MARKER_PREFIX.sub("", core)
        new2 = MARKER_SUFFIX.sub("", new) if len(MARKER_SUFFIX.sub("", new)) >= 2 else new
        if new2 == core:
            break
        had = True
        core = new2
    return (("use:" if hook else "") + core.lower(), had)


def line_of(text: str, idx: int) -> int:
    return text.count("\n", 0, idx) + 1


def scan_file(p: Path) -> list[dict]:
    try:
        text = p.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return []
    out: list[dict] = []
    ext = p.suffix
    if ext in (".vue", ".svelte"):
        stem = p.stem
        if re.fullmatch(PASCAL, stem):
            out.append({"name": stem, "kind": "component", "line": 1})
    if ext in (".tsx", ".jsx"):
        for rx in RE_REACT:
            for m in rx.finditer(text):
                out.append({"name": m.group(1), "kind": "component", "line": line_of(text, m.start(1))})
    if ext in (".tsx", ".jsx", ".ts", ".js"):
        for m in RE_STYLED.finditer(text):
            out.append({"name": m.group(1), "kind": "component", "line": line_of(text, m.start(1))})
    if ext == ".kt":
        for m in RE_COMPOSE.finditer(text):
            out.append({"name": m.group(1), "kind": "component", "line": line_of(text, m.start(1))})
    if ext == ".dart":
        for m in RE_FLUTTER.finditer(text):
            out.append({"name": m.group(1), "kind": "component", "line": line_of(text, m.start(1))})
    if ext in (".tsx", ".jsx", ".ts", ".js", ".vue", ".svelte"):
        for rx in RE_HOOK:
            for m in rx.finditer(text):
                out.append({"name": m.group(1), "kind": "hook", "line": line_of(text, m.start(1))})
    if ext == ".swift":
        for m in RE_SWIFT.finditer(text):
            out.append({"name": m.group(1), "kind": "component", "line": line_of(text, m.start(1))})
    seen = set()
    uniq = []
    for d in out:
        key = (d["name"], d["line"])
        if d["kind"] == "component" and d["name"].upper() == d["name"]:
            continue  # ALL_CAPS constants are not components
        if key not in seen:
            seen.add(key)
            uniq.append(d)
    return uniq


def iter_files(paths: list[str]):
    for raw in paths:
        root = Path(raw)
        if root.is_file():
            if root.suffix in EXTS and not SKIP_FILE.search(root.name):
                yield root
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")]
            for fn in filenames:
                fp = Path(dirpath) / fn
                if fp.suffix in EXTS and not SKIP_FILE.search(fn):
                    yield fp


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Component & hook inventory / duplicate finder")
    ap.add_argument("paths", nargs="+", help="Source directories or files")
    ap.add_argument("--query", default=None, help="Name or keyword you are about to create")
    ap.add_argument("--list", action="store_true", help="Print the full inventory")
    ap.add_argument("--json", action="store_true", help="Machine-readable output")
    ap.add_argument("--strict", action="store_true", help="Exit 1 if duplicates or version markers exist")
    ap.add_argument("--top", type=int, default=10, help="Max query matches to show")
    args = ap.parse_args(argv)

    items: list[dict] = []
    for fp in iter_files(args.paths):
        for d in scan_file(fp):
            norm, marker = normalize(d["name"])
            d.update({"file": str(fp), "norm": norm, "marker": marker})
            items.append(d)

    # 基础版和每套 extensions/<名字> 各查各的：两套界面都留、各有一套部件是定下的（老板 2026-12-11
    # 「还是Pro是Pro，基础是基础」），同名不算重复；同一套里重名照样报。
    def scope(file: str) -> str:
        m = re.search(r"(?:^|/)extensions/([^/]+)/", file.replace("\\", "/"))
        return f"{m.group(1)}/" if m else ""

    groups: dict[str, list[dict]] = defaultdict(list)
    for it in items:
        groups[scope(it["file"]) + it["norm"]].append(it)
    dup_groups = {k: v for k, v in groups.items()
                  if len({(x["file"], x["name"]) for x in v}) > 1}
    markers = [it for it in items if it["marker"]]

    matches: list[dict] = []
    if args.query:
        qn, _ = normalize(args.query)
        qn_core = qn.split(":", 1)[-1]
        qwords = set(split_words(args.query)) - {"use"}
        for it in items:
            core = it["norm"].split(":", 1)[-1]
            ratio = difflib.SequenceMatcher(None, qn_core, core).ratio()
            words = set(split_words(it["name"])) - {"use"}
            overlap = len(qwords & words) / max(1, len(qwords))
            score = max(ratio, overlap * 0.9, 0.85 if qn_core and core and (qn_core in core or core in qn_core) else 0)
            if score >= 0.6:
                matches.append({**it, "score": round(score, 2), "_r": ratio})
        matches.sort(key=lambda x: (-x["score"], -x["_r"], x["name"]))
        for m in matches:
            m.pop("_r", None)
        matches = matches[: args.top]

    n_comp = sum(1 for i in items if i["kind"] == "component")
    n_hook = sum(1 for i in items if i["kind"] == "hook")

    if args.json:
        print(json.dumps({
            "summary": {"components": n_comp, "hooks": n_hook,
                        "duplicate_groups": len(dup_groups), "version_markers": len(markers)},
            "duplicate_groups": {k: [{"name": x["name"], "file": x["file"], "line": x["line"]} for x in v]
                                 for k, v in sorted(dup_groups.items())},
            "version_markers": [{"name": x["name"], "file": x["file"], "line": x["line"]} for x in markers],
            "query_matches": matches,
            "inventory": [{"name": x["name"], "kind": x["kind"], "file": x["file"], "line": x["line"]}
                          for x in sorted(items, key=lambda i: (i["kind"], i["name"]))] if args.list else None,
        }, ensure_ascii=False, indent=2))
    else:
        print(f"[inventory] components={n_comp} hooks={n_hook} "
              f"duplicate_groups={len(dup_groups)} version_markers={len(markers)}")
        if args.query:
            print(f"\n[query] '{args.query}' -> {len(matches)} candidate(s) (reuse / extend before creating):")
            for m in matches:
                print(f"  {m['score']:.2f}  {m['name']:<32} {m['kind']:<9} {m['file']}:{m['line']}")
            if not matches:
                print("  (none) -> creating is allowed; record it in IMPLEMENTATION-STRUCTURE.md")
        if dup_groups:
            print("\n[duplicate groups] same normalized name defined in multiple places:")
            for k, v in sorted(dup_groups.items()):
                print(f"  {k}:")
                for x in v:
                    print(f"    {x['name']:<32} {x['file']}:{x['line']}")
        if markers:
            print("\n[version markers] rename after merging, or delete the superseded one:")
            for x in markers:
                print(f"  {x['name']:<32} {x['file']}:{x['line']}")
        if args.list:
            print("\n[full inventory]")
            for x in sorted(items, key=lambda i: (i["kind"], i["name"])):
                print(f"  {x['kind']:<9} {x['name']:<32} {x['file']}:{x['line']}")

    if args.strict and (dup_groups or markers):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
