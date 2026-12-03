"""Static integrity validator for paper/main.tex against references.bib, tables, and figures.

Checks:
1. Balanced curly braces `{}` (ignoring escaped `\\{`, `\\}`, comments `%`) and matched `\\begin{...}` / `\\end{...}` environments.
2. Every `\\cite{k1,k2}` resolves to keys in paper/references.bib.
3. Every `\\label{...}` is unique across paper/main.tex + included artifacts, and every `\\ref{...}`/`\\eqref{...}` resolves to a declared label.
4. Every `\\includegraphics{...}` exists under artifacts/figures/ (or paper/).
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAPER_DIR = ROOT / "paper"
MAIN_TEX = PAPER_DIR / "main.tex"
BIB_FILE = PAPER_DIR / "references.bib"
TABLES_TEX = ROOT / "artifacts" / "experiment-reports" / "latex-tables.tex"
FIGS_TEX = ROOT / "artifacts" / "figures" / "ieee-figures.tex"
FIGURES_DIR = ROOT / "artifacts" / "figures"


def strip_comments(text: str) -> str:
    out_lines: list[str] = []
    for line in text.splitlines():
        buf: list[str] = []
        i = 0
        while i < len(line):
            ch = line[i]
            if ch == "\\" and i + 1 < len(line):
                buf.append(line[i : i + 2])
                i += 2
                continue
            if ch == "%":
                break
            buf.append(ch)
            i += 1
        out_lines.append("".join(buf))
    return "\n".join(out_lines)


def check_braces_and_envs(name: str, cleaned: str, errors: list[str]) -> None:
    depth = 0
    i = 0
    while i < len(cleaned):
        ch = cleaned[i]
        if ch == "\\" and i + 1 < len(cleaned):
            i += 2
            continue
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth < 0:
                errors.append(f"{name}: unmatched closing brace '}}' near offset {i}")
                return
        i += 1
    if depth != 0:
        errors.append(f"{name}: {depth} unclosed opening brace(s) '{{'")

    stack: list[str] = []
    for m in re.finditer(r"\\(begin|end)\{([^}]+)\}", cleaned):
        kind, env = m.group(1), m.group(2).strip()
        if kind == "begin":
            stack.append(env)
        else:
            if not stack:
                errors.append(f"{name}: unmatched \\end{{{env}}}")
            elif stack[-1] != env:
                errors.append(f"{name}: mismatched \\end{{{env}}} inside open \\begin{{{stack[-1]}}}")
            else:
                stack.pop()
    if stack:
        errors.append(f"{name}: unclosed environment(s): {', '.join(stack)}")


def main() -> int:
    errors: list[str] = []
    for path in (MAIN_TEX, BIB_FILE, TABLES_TEX, FIGS_TEX):
        if not path.exists():
            print(f"ERROR: Missing required file: {path}", file=sys.stderr)
            return 1

    sources = {
        "paper/main.tex": MAIN_TEX.read_text(encoding="utf-8"),
        "artifacts/experiment-reports/latex-tables.tex": TABLES_TEX.read_text(encoding="utf-8"),
        "artifacts/figures/ieee-figures.tex": FIGS_TEX.read_text(encoding="utf-8"),
    }

    all_cleaned: dict[str, str] = {}
    for label_name, raw in sources.items():
        cleaned = strip_comments(raw)
        all_cleaned[label_name] = cleaned
        check_braces_and_envs(label_name, cleaned, errors)

    bib_text = BIB_FILE.read_text(encoding="utf-8")
    bib_keys = set(re.findall(r"@\w+\{\s*([^,\s]+)\s*,", bib_text))

    labels_seen: dict[str, str] = {}
    refs_used: list[tuple[str, str]] = []
    cites_used: list[tuple[str, str]] = []
    graphics_used: list[tuple[str, str]] = []

    for fname, cleaned in all_cleaned.items():
        # Flag unescaped '&' outside tabular/align environments
        outside_tabular = re.sub(
            r"\\begin\{(?:tabular\*?|align\*?|array)\}[\s\S]*?\\end\{(?:tabular\*?|align\*?|array)\}",
            "",
            cleaned,
        )
        for line_no, line_txt in enumerate(outside_tabular.splitlines(), start=1):
            if re.search(r"(?<!\\)&", line_txt):
                errors.append(f"{fname}:{line_no}: unescaped '&' outside table/align environment")

        for lbl in re.findall(r"\\label\{([^}]+)\}", cleaned):
            if lbl in labels_seen:
                errors.append(f"Duplicate \\label{{{lbl}}} in {fname} and {labels_seen[lbl]}")
            labels_seen[lbl] = fname
        for ref_grp in re.findall(r"\\(?:eq)?ref\{([^}]+)\}", cleaned):
            refs_used.append((fname, ref_grp.strip()))
        for cite_grp in re.findall(r"\\cite(?:\[[^\]]*\])?\{([^}]+)\}", cleaned):
            for key in cite_grp.split(","):
                cites_used.append((fname, key.strip()))
        for gfx in re.findall(r"\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}", cleaned):
            graphics_used.append((fname, gfx.strip()))

    for fname, ref_key in refs_used:
        if ref_key not in labels_seen:
            errors.append(f"{fname}: unresolved reference \\ref{{{ref_key}}}")

    for fname, cite_key in cites_used:
        if cite_key not in bib_keys:
            errors.append(f"{fname}: missing bibliography entry \\cite{{{cite_key}}}")

    for fname, gfx in graphics_used:
        candidate_fig = FIGURES_DIR / gfx
        candidate_paper = PAPER_DIR / gfx
        if not candidate_fig.exists() and not candidate_paper.exists():
            errors.append(f"{fname}: missing figure asset '{gfx}' under {FIGURES_DIR}")

    if errors:
        print("LaTeX validation FAILED:")
        for e in errors:
            print(f"  - {e}")
        return 1

    print(
        f"LaTeX check PASSED: {len(labels_seen)} unique labels, {len(refs_used)} resolved refs, "
        f"{len(cites_used)} citations across {len(bib_keys)} bib keys, {len(graphics_used)} figure assets verified."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
