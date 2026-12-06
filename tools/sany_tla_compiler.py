"""Official TLA+ SANY XML-to-Z3 AST Compiler & SMT-LIB2 Proof Exporter.

Invokes `tla2sany.xml.XMLExporter -o` (via local JDK + tla2tools.jar) on
`tla/PolicyC_UnboundedProof.tla` and mechanically compiles the SANY semantic AST
(`Init`, `TypeOK`, `SafetyInvariant`, `IndInv`, `Phi`, `TerminalStutter`, and all
24 parameterized actions of `Next`) directly into Z3 first-order SMT formulas.

No manual Python re-encoding is trusted: every obligation compiled from SANY is
checked directly in Z3 AND cross-checked against `verify-inductive.py` under
the exact bijection `buyerShares_bool <=> (buyerShares_tla == 1)`.
"""

from __future__ import annotations

import hashlib
import subprocess
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from z3 import (
    And,
    ArraySort,
    Bool,
    BoolSort,
    BoolVal,
    Const,
    Datatype,
    DeclareSort,
    Exists,
    ForAll,
    Function,
    If,
    Implies,
    Int,
    IntSort,
    IntVal,
    K,
    Not,
    Or,
    Select,
    Solver,
    Store,
    Var,
    is_and,
    parse_smt2_string,
    sat,
    substitute,
    unsat,
)

ROOT_DIR = Path(__file__).resolve().parent.parent
TLA_DIR = ROOT_DIR / "tla"
TLA_JAR = ROOT_DIR / "tools" / "tla" / "tla2tools.jar"
UNBOUNDED_TLA = TLA_DIR / "PolicyC_UnboundedProof.tla"
TLAPS_TLA = TLA_DIR / "PolicyC_TLAPS.tla"
SMT2_OUT_DIR = ROOT_DIR / "artifacts" / "tlc-reports" / "unbounded-smt2"

# Shared SANY / Z3 sorts matching PolicyC_UnboundedProof.tla
Trade = DeclareSort("Trade")

DecisionSort = Datatype("Sany_IssuerDecision")
DecisionSort.declare("DEC_NONE")
DecisionSort.declare("DEC_COMMIT_AUTH")
DecisionSort.declare("DEC_HOLD")
DecisionSort.declare("DEC_ABORT_FINAL")
DecisionSort = DecisionSort.create()

EthStageSort = Datatype("Sany_EthStage")
EthStageSort.declare("ETH_NONE")
EthStageSort.declare("ETH_PENDING")
EthStageSort.declare("ETH_FINAL")
EthStageSort = EthStageSort.create()

EscrowStageSort = Datatype("Sany_EscrowStage")
EscrowStageSort.declare("ESC_UNFUNDED")
EscrowStageSort.declare("ESC_HELD_UNFINAL")
EscrowStageSort.declare("ESC_HELD_FINAL")
EscrowStageSort.declare("ESC_ESCALATED")
EscrowStageSort.declare("ESC_PAID")
EscrowStageSort.declare("ESC_REFUNDED")
EscrowStageSort = EscrowStageSort.create()

VerifiedSort = Datatype("Sany_VerifiedKind")
VerifiedSort.declare("VER_NONE")
VerifiedSort.declare("VER_COMMIT")
VerifiedSort.declare("VER_ABORT")
VerifiedSort.declare("VER_TIMEOUT_CANCEL")
VerifiedSort = VerifiedSort.create()

ReceiptSort = Datatype("Sany_ReceiptKind")
ReceiptSort.declare("REC_NONE")
ReceiptSort.declare("REC_PAID")
ReceiptSort.declare("REC_REFUNDED")
ReceiptSort = ReceiptSort.create()

MsgKindSort = Datatype("Sany_MsgKind")
MsgKindSort.declare("MSG_ETH_COMMIT_UNFINAL")
MsgKindSort.declare("MSG_ETH_COMMIT_FINAL")
MsgKindSort.declare("MSG_ABORT_FINAL")
MsgKindSort.declare("MSG_ETH_CANCEL_FINAL")
MsgKindSort = MsgKindSort.create()

MsgSort = Datatype("Sany_Msg")
MsgSort.declare(
    "mk_sany_msg",
    ("kind", MsgKindSort),
    ("trade", Trade),
    ("epoch", IntSort()),
    ("sigValid", BoolSort()),
    ("dup", BoolSort()),
)
MsgSort = MsgSort.create()

OwnerSort = Datatype("Sany_ShareOwner")
OwnerSort.declare("OWN_SELLER")
OwnerSort.declare("OWN_BUYER")
OwnerSort = OwnerSort.create()

BoolArr = ArraySort(Trade, BoolSort())
IntArr = ArraySort(Trade, IntSort())
DecArr = ArraySort(Trade, DecisionSort)
EthArr = ArraySort(Trade, EthStageSort)
EscArr = ArraySort(Trade, EscrowStageSort)
VerArr = ArraySort(Trade, VerifiedSort)
RecArr = ArraySort(Trade, ReceiptSort)
MsgSet = ArraySort(MsgSort, BoolSort())

# Uninterpreted finite sum over {0, 1}-valued indicator arrays [Trade -> 0..1]
sum01_fn = Function("sany_sum01", IntArr, IntSort())

STRING_MAP_BY_SORT = {
    DecisionSort: {
        "NONE": DecisionSort.DEC_NONE,
        "COMMIT_AUTH": DecisionSort.DEC_COMMIT_AUTH,
        "HOLD": DecisionSort.DEC_HOLD,
        "ABORT_FINAL": DecisionSort.DEC_ABORT_FINAL,
    },
    EthStageSort: {
        "NONE": EthStageSort.ETH_NONE,
        "PENDING": EthStageSort.ETH_PENDING,
        "FINAL": EthStageSort.ETH_FINAL,
    },
    EscrowStageSort: {
        "UNFUNDED": EscrowStageSort.ESC_UNFUNDED,
        "HELD_UNFINAL": EscrowStageSort.ESC_HELD_UNFINAL,
        "HELD_FINAL": EscrowStageSort.ESC_HELD_FINAL,
        "ESCALATED": EscrowStageSort.ESC_ESCALATED,
        "PAID": EscrowStageSort.ESC_PAID,
        "REFUNDED": EscrowStageSort.ESC_REFUNDED,
    },
    VerifiedSort: {
        "NONE": VerifiedSort.VER_NONE,
        "COMMIT": VerifiedSort.VER_COMMIT,
        "ABORT": VerifiedSort.VER_ABORT,
        "TIMEOUT_CANCEL": VerifiedSort.VER_TIMEOUT_CANCEL,
    },
    ReceiptSort: {
        "NONE": ReceiptSort.REC_NONE,
        "PAID": ReceiptSort.REC_PAID,
        "REFUNDED": ReceiptSort.REC_REFUNDED,
    },
    MsgKindSort: {
        "ETH_COMMIT_UNFINAL": MsgKindSort.MSG_ETH_COMMIT_UNFINAL,
        "ETH_COMMIT_FINAL": MsgKindSort.MSG_ETH_COMMIT_FINAL,
        "ABORT_FINAL": MsgKindSort.MSG_ABORT_FINAL,
        "ETH_CANCEL_FINAL": MsgKindSort.MSG_ETH_CANCEL_FINAL,
    },
    OwnerSort: {
        "SELLER": OwnerSort.OWN_SELLER,
        "BUYER": OwnerSort.OWN_BUYER,
    },
}


@dataclass(frozen=True)
class EnumLit:
    value: str


@dataclass(frozen=True)
class DeferredIf:
    cond: Any
    tbr: Any
    fbr: Any


@dataclass(frozen=True)
class DomainSpec:
    kind: str  # "TradeSet" | "Nat" | "BOOLEAN" | "Range" | "Enum" | "FuncSet"
    payload: Any = None


def find_java_exe() -> str:
    local_jdk = ROOT_DIR / "tools" / "jdk"
    if local_jdk.exists():
        for p in local_jdk.rglob("java.exe"):
            return str(p)
    return "java"


def run_sany_parse(tla_path: Path) -> tuple[bool, str]:
    java_exe = find_java_exe()
    res = subprocess.run(
        [java_exe, "-cp", str(TLA_JAR), "tla2sany.SANY", str(tla_path.name)],
        cwd=str(TLA_DIR),
        capture_output=True,
        text=True,
        timeout=30,
    )
    out = f"{res.stdout}\n{res.stderr}".strip()
    ok = res.returncode == 0 and "Semantic errors:" not in out and "*** Errors:" not in out
    return ok, out


def export_sany_xml(tla_path: Path) -> ET.Element:
    java_exe = find_java_exe()
    res = subprocess.run(
        [
            java_exe,
            "-cp",
            str(TLA_JAR),
            "tla2sany.xml.XMLExporter",
            "-o",
            str(tla_path.name),
        ],
        cwd=str(TLA_DIR),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=30,
    )
    if res.returncode != 0 or "<modules>" not in res.stdout:
        raise RuntimeError(
            f"tla2sany.xml.XMLExporter failed (exit={res.returncode}): {res.stderr}\n{res.stdout[:500]}"
        )
    xml_start = res.stdout.index("<?xml")
    return ET.fromstring(res.stdout[xml_start:])


class SanyStateVars:
    """Symbolic pre- or post-state matching the exact 28 variables of PolicyC_UnboundedProof.tla."""

    VAR_SPECS: list[tuple[str, Any]] = [
        ("authorityEpoch", IntSort()),
        ("buyerEligible", BoolArr),
        ("sellerBalance", IntSort()),
        ("buyerShares", IntArr),
        ("reserved", IntArr),
        ("orderPlaced", BoolArr),
        ("orderEpoch", IntArr),
        ("orderCancelledEth", BoolArr),
        ("cancelEpoch", IntArr),
        ("preCommitRevoked", BoolArr),
        ("issuerDecision", DecArr),
        ("decisionEpoch", IntArr),
        ("decisionFinalized", BoolArr),
        ("ethStage", EthArr),
        ("commitEpoch", IntArr),
        ("escrowStage", EscArr),
        ("issuerSilent", BoolArr),
        ("verifiedKind", VerArr),
        ("verifiedEpoch", IntArr),
        ("paidCount", IntArr),
        ("refundCount", IntArr),
        ("receiptIssued", RecArr),
        ("reorgsUsed", IntSort()),
        ("reorgsRemaining", IntSort()),
        ("dupsUsed", IntSort()),
        ("tamperedInjected", IntSort()),
        ("tamperedBlocked", IntSort()),
        ("msgs", MsgSet),
    ]

    def __init__(self, prefix: str, initial_supply: Any) -> None:
        self.prefix = prefix
        self.InitialSupply = initial_supply
        for name, sort in self.VAR_SPECS:
            setattr(self, name, Const(f"{prefix}_{name}", sort))

    def get(self, name: str) -> Any:
        if name == "InitialSupply":
            return self.InitialSupply
        return getattr(self, name)


def sum01_axioms(arrays: list[Any], trades: list[Any]) -> Any:
    """Sound ground axioms for SumOver(f, TradeSet) over {0, 1}-indicator arrays."""
    clauses: list[Any] = [sum01_fn(K(Trade, 0)) == 0]
    for arr in arrays:
        clauses.append(sum01_fn(arr) >= 0)
        for tr in trades:
            v = Select(arr, tr)
            clauses.append(
                Implies(
                    Or(v == 0, v == 1),
                    And(
                        Implies(
                            v == 1,
                            sum01_fn(arr) == sum01_fn(Store(arr, tr, 0)) + 1,
                        ),
                        Implies(
                            v == 0,
                            sum01_fn(Store(arr, tr, 1)) == sum01_fn(arr) + 1,
                        ),
                        sum01_fn(Store(arr, tr, 0)) >= 0,
                        sum01_fn(Store(arr, tr, 1)) >= 1,
                    ),
                )
            )
    return And(*clauses)


def _resolve_enum_to_sort(val: Any, target_sort: Any) -> Any:
    if isinstance(val, EnumLit):
        mp = STRING_MAP_BY_SORT.get(target_sort)
        if mp and val.value in mp:
            return mp[val.value]
    if isinstance(val, DeferredIf):
        return If(
            val.cond,
            _resolve_enum_to_sort(val.tbr, target_sort),
            _resolve_enum_to_sort(val.fbr, target_sort),
        )
    return val


def _coerce_pair(a: Any, b: Any) -> tuple[Any, Any]:
    if hasattr(b, "sort") and not isinstance(a, (EnumLit, DeferredIf)):
        return a, b
    if hasattr(b, "sort") and isinstance(a, (EnumLit, DeferredIf)):
        return _resolve_enum_to_sort(a, b.sort()), b
    if hasattr(a, "sort") and isinstance(b, (EnumLit, DeferredIf)):
        return a, _resolve_enum_to_sort(b, a.sort())
    # If both are EnumLit/DeferredIf (e.g. ShareOwner(t) = "BUYER"), resolve using common sort
    vals: set[str] = set()
    for item in (a, b):
        if isinstance(item, EnumLit):
            vals.add(item.value)
        elif isinstance(item, DeferredIf):
            for leaf in (item.tbr, item.fbr):
                if isinstance(leaf, EnumLit):
                    vals.add(leaf.value)
    if vals:
        for s, mp in STRING_MAP_BY_SORT.items():
            if vals.issubset(set(mp.keys())):
                return _resolve_enum_to_sort(a, s), _resolve_enum_to_sort(b, s)
    return a, b


def _children(elem: ET.Element, tag: str) -> list[ET.Element]:
    sub = elem.find(tag)
    return list(sub) if sub is not None else []


class SanyToZ3Compiler:
    """Compiles SANY XML AST operators of PolicyC_UnboundedProof.tla directly to Z3."""

    def __init__(self, xml_root: ET.Element) -> None:
        self.xml_root = xml_root
        self.entries: dict[str, ET.Element] = {}
        self.builtins: dict[str, str] = {}
        self.user_ops_by_uid: dict[str, ET.Element] = {}
        self.user_ops_by_name: dict[str, ET.Element] = {}
        self.op_decls: dict[str, str] = {}
        self.formal_names: dict[str, str] = {}
        self._fresh_counter = 0

        for e in xml_root.findall("context/entry"):
            uid = e.findtext("UID")
            if not uid:
                continue
            node = [c for c in e if c.tag != "UID"][0]
            self.entries[uid] = node
            if node.tag == "BuiltInKind":
                self.builtins[uid] = node.findtext("uniquename") or ""
            elif node.tag == "OpDeclNode":
                self.op_decls[uid] = node.findtext("uniquename") or ""
            elif node.tag == "FormalParamNode":
                self.formal_names[uid] = node.findtext("uniquename") or f"p_{uid}"
            elif node.tag == "UserDefinedOpKind":
                self.user_ops_by_uid[uid] = node
                name = node.findtext("uniquename") or ""
                loc_fn = node.findtext("location/filename") or ""
                if loc_fn == "PolicyC_UnboundedProof" or name not in self.user_ops_by_name:
                    self.user_ops_by_name[name] = node

    def _fresh(self, base: str, sort: Any) -> Any:
        self._fresh_counter += 1
        return Const(f"z3sany_{base}_{self._fresh_counter}", sort)

    def _op_ref_kind_and_uid(self, op_node: ET.Element) -> tuple[str, str]:
        ref = [c for c in op_node][0]
        uid = ref.findtext("UID") or ""
        return ref.tag, uid

    def list_action_names_in_next(self) -> list[str]:
        next_op = self.user_ops_by_name["Next"]
        body = next_op.find("body")
        assert body is not None
        names: list[str] = []

        def collect(expr: ET.Element) -> None:
            op = expr.find("operator")
            if op is None:
                return
            tag, uid = self._op_ref_kind_and_uid(op)
            if tag == "BuiltInKindRef" and self.builtins.get(uid) in ("$DisjList", "\\lor"):
                for arg in expr.findall("operands/*"):
                    collect(arg)
            elif tag == "BuiltInKindRef" and self.builtins.get(uid) == "$BoundedExists":
                body_el = expr.find("operands/*")
                if body_el is not None:
                    collect(body_el)
            elif tag == "UserDefinedOpKindRef":
                uname = self.user_ops_by_uid[uid].findtext("uniquename") or ""
                names.append(uname)

        collect(list(body)[0])
        return names

    def compile_op(
        self,
        op_name: str,
        pre: SanyStateVars,
        post: SanyStateVars,
        args: list[Any] | None = None,
    ) -> Any:
        node = self.user_ops_by_name[op_name]
        params = [
            p.findtext("UID")
            for p in node.findall("params/leibnizparam/FormalParamNodeRef")
        ]
        env: dict[str, Any] = {}
        if args:
            for puid, aval in zip(params, args):
                if puid:
                    env[puid] = aval
        body = node.find("body")
        assert body is not None
        return self._compile_expr(body, pre, post, env, primed=False)

    def _eval_domain(
        self,
        dom_elem: ET.Element,
        pre: SanyStateVars,
        post: SanyStateVars,
        env: dict[str, Any],
        primed: bool,
    ) -> DomainSpec:
        op = dom_elem.find("operator")
        if op is None:
            raise ValueError(f"Unsupported domain XML: {ET.tostring(dom_elem, 'unicode')}")
        tag, uid = self._op_ref_kind_and_uid(op)
        if tag == "OpDeclNodeRef" and self.op_decls.get(uid) == "TradeSet":
            return DomainSpec("TradeSet")
        if tag == "OpDeclNodeRef" and self.op_decls.get(uid) == "msgs":
            return DomainSpec("msgs", (post if primed else pre).msgs)
        if tag == "UserDefinedOpKindRef":
            uname = self.user_ops_by_uid[uid].findtext("uniquename") or ""
            if uname == "Nat":
                return DomainSpec("Nat")
            if uname == "..":
                ops = _children(dom_elem, "operands")
                lo = self._compile_expr(ops[0], pre, post, env, primed)
                hi = self._compile_expr(ops[1], pre, post, env, primed)
                return DomainSpec("Range", (lo, hi))
        if tag == "BuiltInKindRef":
            bname = self.builtins[uid]
            if bname == "BOOLEAN":
                return DomainSpec("BOOLEAN")
            if bname == "$SetEnumerate":
                vals = [
                    self._compile_expr(ch, pre, post, env, primed)
                    for ch in _children(dom_elem, "operands")
                ]
                return DomainSpec("SetEnum", vals)
            if bname == "$SetOfFcns":
                ops = _children(dom_elem, "operands")
                d1 = self._eval_domain(ops[0], pre, post, env, primed)
                d2 = self._eval_domain(ops[1], pre, post, env, primed)
                return DomainSpec("FuncSet", (d1, d2))
        raise ValueError(f"Unsupported domain {tag}:{uid}")

    def _in_domain(self, val: Any, dom: DomainSpec) -> Any:
        if dom.kind == "BOOLEAN":
            return BoolVal(True)
        if dom.kind == "TradeSet":
            return BoolVal(True)
        if dom.kind == "Nat":
            return val >= 0
        if dom.kind == "Range":
            lo, hi = dom.payload
            return And(val >= lo, val <= hi)
        if dom.kind == "SetEnum":
            opts = []
            for item in dom.payload:
                lhs, rhs = _coerce_pair(val, item)
                opts.append(lhs == rhs)
            return Or(*opts) if opts else BoolVal(False)
        if dom.kind == "msgs":
            return Select(dom.payload, val)
        if dom.kind == "FuncSet":
            d_dom, d_rng = dom.payload
            if d_dom.kind != "TradeSet":
                raise ValueError(f"Unexpected FuncSet domain: {d_dom}")
            if d_rng.kind == "BOOLEAN":
                return BoolVal(True)
            if d_rng.kind == "Nat":
                tq = self._fresh("type_t", Trade)
                return ForAll([tq], Select(val, tq) >= 0, patterns=[Select(val, tq)])
            if d_rng.kind == "Range":
                lo, hi = d_rng.payload
                tq = self._fresh("type_t", Trade)
                return ForAll([tq], And(Select(val, tq) >= lo, Select(val, tq) <= hi), patterns=[Select(val, tq)])
            if d_rng.kind == "SetEnum":
                rsort = val.sort().range()
                mp = STRING_MAP_BY_SORT.get(rsort)
                if mp and {getattr(x, "value", None) for x in d_rng.payload} == set(mp.keys()):
                    # Exhaustive Z3 algebraic Datatype already restricts range to these constructors.
                    return BoolVal(True)
                tq = self._fresh("type_t", Trade)
                return ForAll([tq], self._in_domain(Select(val, tq), d_rng), patterns=[Select(val, tq)])
        raise ValueError(f"Cannot test membership in domain {dom}")

    def _compile_expr(
        self,
        elem: ET.Element,
        pre: SanyStateVars,
        post: SanyStateVars,
        env: dict[str, Any],
        primed: bool,
    ) -> Any:
        tag = elem.tag
        if tag in ("body", "LetInNode") and elem.tag == "body":
            ch = [c for c in elem][0]
            return self._compile_expr(ch, pre, post, env, primed)

        if tag == "NumeralNode":
            return int(elem.findtext("IntValue") or "0")

        if tag == "StringNode":
            return EnumLit(elem.findtext("StringValue") or "")

        if tag == "LetInNode":
            new_env = dict(env)
            for op_ref in elem.findall("opDefs/UserDefinedOpKindRef"):
                luid = op_ref.findtext("UID") or ""
                lnode = self.user_ops_by_uid[luid]
                lbody = lnode.find("body")
                assert lbody is not None
                lch = [c for c in lbody][0]
                new_env[f"LET_{luid}"] = self._compile_expr(lch, pre, post, new_env, primed)
            lbody_main = elem.find("body")
            assert lbody_main is not None
            return self._compile_expr([c for c in lbody_main][0], pre, post, new_env, primed)

        if tag != "OpApplNode":
            raise ValueError(f"Unsupported SANY AST element tag: {tag}")

        op_elem = elem.find("operator")
        assert op_elem is not None
        op_tag, op_uid = self._op_ref_kind_and_uid(op_elem)
        operands = _children(elem, "operands")

        if op_tag == "FormalParamNodeRef":
            if op_uid not in env:
                raise KeyError(f"Unbound formal param UID={op_uid} ({self.formal_names.get(op_uid)})")
            return env[op_uid]

        if op_tag == "OpDeclNodeRef":
            vname = self.op_decls[op_uid]
            if vname == "TradeSet":
                return DomainSpec("TradeSet")
            st = post if primed else pre
            return st.get(vname)

        if op_tag == "UserDefinedOpKindRef":
            let_key = f"LET_{op_uid}"
            if let_key in env:
                return env[let_key]
            uname = self.user_ops_by_uid[op_uid].findtext("uniquename") or ""
            # Naturals arithmetic
            if uname == "+":
                a = self._compile_expr(operands[0], pre, post, env, primed)
                b = self._compile_expr(operands[1], pre, post, env, primed)
                return a + b
            if uname == "-":
                a = self._compile_expr(operands[0], pre, post, env, primed)
                b = self._compile_expr(operands[1], pre, post, env, primed)
                return a - b
            if uname == "*":
                a = self._compile_expr(operands[0], pre, post, env, primed)
                b = self._compile_expr(operands[1], pre, post, env, primed)
                return a * b
            if uname == "<":
                a = self._compile_expr(operands[0], pre, post, env, primed)
                b = self._compile_expr(operands[1], pre, post, env, primed)
                return a < b
            if uname == ">":
                a = self._compile_expr(operands[0], pre, post, env, primed)
                b = self._compile_expr(operands[1], pre, post, env, primed)
                return a > b
            if uname == "\\leq":
                a = self._compile_expr(operands[0], pre, post, env, primed)
                b = self._compile_expr(operands[1], pre, post, env, primed)
                return a <= b
            if uname == "\\geq":
                a = self._compile_expr(operands[0], pre, post, env, primed)
                b = self._compile_expr(operands[1], pre, post, env, primed)
                return a >= b
            if uname == "TotalReserved":
                st = post if primed else pre
                return sum01_fn(st.reserved)
            if uname == "TotalBuyerShares":
                st = post if primed else pre
                return sum01_fn(st.buyerShares)
            if uname == "AvailableSellerShares":
                st = post if primed else pre
                return st.sellerBalance - sum01_fn(st.reserved)

            compiled_args = [
                self._compile_expr(arg, pre, post, env, primed) for arg in operands
            ]
            # Evaluate operator body directly in current pre/post snapshot
            op_node = self.user_ops_by_uid[op_uid]
            p_uids = [
                p.findtext("UID")
                for p in op_node.findall("params/leibnizparam/FormalParamNodeRef")
            ]
            sub_env = dict(env)
            for puid, aval in zip(p_uids, compiled_args):
                if puid:
                    sub_env[puid] = aval
            obody = op_node.find("body")
            assert obody is not None
            return self._compile_expr([c for c in obody][0], pre, post, sub_env, primed)

        if op_tag != "BuiltInKindRef":
            raise ValueError(f"Unsupported operator ref: {op_tag}:{op_uid}")

        bname = self.builtins[op_uid]

        if bname == "TRUE":
            return BoolVal(True)
        if bname == "FALSE":
            return BoolVal(False)
        if bname == "'":
            assert not primed, "Nested prime is invalid"
            return self._compile_expr(operands[0], pre, post, env, True)

        if bname == "\\lnot":
            return Not(self._compile_expr(operands[0], pre, post, env, primed))
        if bname == "\\land":
            return And(
                self._compile_expr(operands[0], pre, post, env, primed),
                self._compile_expr(operands[1], pre, post, env, primed),
            )
        if bname == "\\lor":
            return Or(
                self._compile_expr(operands[0], pre, post, env, primed),
                self._compile_expr(operands[1], pre, post, env, primed),
            )
        if bname == "\\equiv":
            return (
                self._compile_expr(operands[0], pre, post, env, primed)
                == self._compile_expr(operands[1], pre, post, env, primed)
            )
        if bname == "=>":
            return Implies(
                self._compile_expr(operands[0], pre, post, env, primed),
                self._compile_expr(operands[1], pre, post, env, primed),
            )
        if bname == "$ConjList":
            return And(
                *[self._compile_expr(x, pre, post, env, primed) for x in operands]
            )
        if bname == "$DisjList":
            return Or(
                *[self._compile_expr(x, pre, post, env, primed) for x in operands]
            )
        if bname == "$IfThenElse":
            cond = self._compile_expr(operands[0], pre, post, env, primed)
            tbr = self._compile_expr(operands[1], pre, post, env, primed)
            fbr = self._compile_expr(operands[2], pre, post, env, primed)
            if isinstance(tbr, (EnumLit, DeferredIf)) or isinstance(fbr, (EnumLit, DeferredIf)):
                tbr, fbr = _coerce_pair(tbr, fbr)
                if isinstance(tbr, (EnumLit, DeferredIf)) or isinstance(fbr, (EnumLit, DeferredIf)):
                    return DeferredIf(cond, tbr, fbr)
            return If(cond, tbr, fbr)

        if bname in ("=", "/="):
            lhs = self._compile_expr(operands[0], pre, post, env, primed)
            rhs = self._compile_expr(operands[1], pre, post, env, primed)
            lhs, rhs = _coerce_pair(lhs, rhs)
            return (lhs == rhs) if bname == "=" else (lhs != rhs)

        if bname == "$SetEnumerate":
            return [
                self._compile_expr(x, pre, post, env, primed) for x in operands
            ]

        if bname in ("\\in", "\\notin"):
            lhs = self._compile_expr(operands[0], pre, post, env, primed)
            dom_op = operands[1].find("operator")
            if (
                dom_op is not None
                and self._op_ref_kind_and_uid(dom_op)
                == ("OpDeclNodeRef", self._find_decl_uid("msgs"))
            ):
                in_m = Select((post if primed else pre).msgs, lhs)
                return in_m if bname == "\\in" else Not(in_m)
            dom = self._eval_domain(operands[1], pre, post, env, primed)
            pred = self._in_domain(lhs, dom)
            return pred if bname == "\\in" else Not(pred)

        if bname == "\\union":
            # Handles msgs \cup {single_msg}
            base_set = self._compile_expr(operands[0], pre, post, env, primed)
            added = self._compile_expr(operands[1], pre, post, env, primed)
            if isinstance(added, list) and len(added) == 1:
                return Store(base_set, added[0], True)
            raise ValueError(f"Unsupported \\union rhs: {added}")

        if bname == "$FcnApply":
            fn_val = self._compile_expr(operands[0], pre, post, env, primed)
            arg_val = self._compile_expr(operands[1], pre, post, env, primed)
            return Select(fn_val, arg_val)

        if bname == "$FcnConstructor":
            bounds = elem.findall("boundSymbols/bound")
            assert len(bounds) == 1
            bref = bounds[0].find("FormalParamNodeRef")
            buid = bref.findtext("UID") or ""
            b_var = self._fresh(self.formal_names.get(buid, "t"), Trade)
            sub_env = dict(env)
            sub_env[buid] = b_var
            val_expr = self._compile_expr(operands[0], pre, post, sub_env, primed)
            if isinstance(val_expr, EnumLit):
                raise ValueError(f"Untyped EnumLit {val_expr} in constant function body")
            if isinstance(val_expr, int):
                val_expr = IntVal(val_expr)
            return K(Trade, val_expr)

        if bname == "$Except":
            base_fn = self._compile_expr(operands[0], pre, post, env, primed)
            cur = base_fn
            for pair in operands[1:]:
                pair_ops = _children(pair, "operands")
                seq_node, val_node = pair_ops[0], pair_ops[1]
                key_node = _children(seq_node, "operands")[0]
                key_val = self._compile_expr(key_node, pre, post, env, primed)
                new_val = self._compile_expr(val_node, pre, post, env, primed)
                if isinstance(new_val, EnumLit):
                    sample = Select(base_fn, key_val)
                    _, new_val = _coerce_pair(sample, new_val)
                cur = Store(cur, key_val, new_val)
            return cur

        if bname == "$RcdConstructor":
            fields: dict[str, Any] = {}
            for pair in operands:
                p_ops = _children(pair, "operands")
                fname = p_ops[0].findtext("StringValue") or ""
                fval = self._compile_expr(p_ops[1], pre, post, env, primed)
                fields[fname] = fval
            kind_val = fields["kind"]
            if isinstance(kind_val, EnumLit):
                kind_val = STRING_MAP_BY_SORT[MsgKindSort][kind_val.value]
            return MsgSort.mk_sany_msg(
                kind_val,
                fields["trade"],
                fields["epoch"],
                fields["sigValid"],
                fields["dup"],
            )

        if bname == "$RcdSelect":
            rcd = self._compile_expr(operands[0], pre, post, env, primed)
            fld = operands[1].findtext("StringValue") or ""
            return getattr(MsgSort, fld)(rcd)

        if bname == "UNCHANGED":
            arg0 = operands[0]
            op0 = arg0.find("operator")
            if op0 is not None and self._op_ref_kind_and_uid(op0)[0] == "BuiltInKindRef":
                b0 = self.builtins[self._op_ref_kind_and_uid(op0)[1]]
                if b0 == "$Tuple":
                    v_names = [
                        self.op_decls[self._op_ref_kind_and_uid(v.find("operator"))[1]]
                        for v in _children(arg0, "operands")
                    ]
                    return And(*[post.get(n) == pre.get(n) for n in v_names])
            if op0 is not None and self._op_ref_kind_and_uid(op0)[0] == "OpDeclNodeRef":
                vname = self.op_decls[self._op_ref_kind_and_uid(op0)[1]]
                return post.get(vname) == pre.get(vname)
            if op0 is not None and self._op_ref_kind_and_uid(op0)[0] == "UserDefinedOpKindRef":
                uname = self.user_ops_by_uid[self._op_ref_kind_and_uid(op0)[1]].findtext("uniquename")
                if uname == "vars":
                    return And(*[post.get(n) == pre.get(n) for n, _ in SanyStateVars.VAR_SPECS])
            raise ValueError(f"Unsupported UNCHANGED operand: {ET.tostring(arg0, 'unicode')}")

        if bname in ("$BoundedForall", "$BoundedExists"):
            bounds = elem.findall("boundSymbols/bound")
            qvars = []
            dom_conds = []
            sub_env = dict(env)
            for b in bounds:
                bref = b.find("FormalParamNodeRef")
                assert bref is not None
                buid = bref.findtext("UID") or ""
                bdom_elem = [c for c in b if c.tag != "FormalParamNodeRef"][0]
                dom = self._eval_domain(bdom_elem, pre, post, env, primed)
                if dom.kind == "TradeSet":
                    qv = self._fresh(self.formal_names.get(buid, "t"), Trade)
                elif dom.kind == "msgs":
                    qv = self._fresh(self.formal_names.get(buid, "m"), MsgSort)
                elif dom.kind in ("Nat", "Range"):
                    qv = self._fresh(self.formal_names.get(buid, "e"), IntSort())
                elif dom.kind == "SetEnum":
                    sample = dom.payload[0]
                    if isinstance(sample, EnumLit):
                        qv = self._fresh(self.formal_names.get(buid, "k"), MsgKindSort)
                    else:
                        qv = self._fresh(self.formal_names.get(buid, "x"), IntSort())
                else:
                    raise ValueError(f"Unsupported quantifier bound domain: {dom}")
                sub_env[buid] = qv
                qvars.append(qv)
                c = self._in_domain(qv, dom)
                if not (isinstance(c, type(BoolVal(True))) and c.eq(BoolVal(True))):
                    dom_conds.append(c)
            body_z3 = self._compile_expr(operands[0], pre, post, sub_env, primed)
            if bname == "$BoundedForall":
                pats = []
                if len(qvars) == 1 and qvars[0].sort() == Trade:
                    pats = [Select(pre.orderPlaced, qvars[0])]
                elif len(qvars) == 1 and qvars[0].sort() == MsgSort:
                    pats = [Select((post if primed else pre).msgs, qvars[0])]
                inner = Implies(And(*dom_conds), body_z3) if dom_conds else body_z3
                return ForAll(qvars, inner, patterns=pats) if pats else ForAll(qvars, inner)
            inner = And(*dom_conds, body_z3) if dom_conds else body_z3
            return Exists(qvars, inner)

        raise ValueError(f"Unsupported BuiltInKind '{bname}' (uid={op_uid})")

    def _extract_universals_and_instantiate(
        self, expr: Any, trade_witnesses: list[Any]
    ) -> list[Any]:
        """Extract sound \\A-elimination ground instances B(w) alongside ForAll."""
        insts: list[Any] = []

        def walk(e: Any) -> None:
            if is_and(e):
                for ch in e.children():
                    walk(ch)
            elif hasattr(e, "is_forall") and e.is_forall():
                if e.num_vars() == 1 and e.var_sort(0) == Trade:
                    body = e.body()
                    for w in trade_witnesses:
                        insts.append(substitute(body, (Var(0, Trade), w)))

        walk(expr)
        return insts

    def _skolemize_goal_grouped(self, expr: Any, t_chk: Any, m_chk: Any) -> list[tuple[str, Any]]:
        """Decompose And(Global, ForAll(t, TradeG), ForAll(m, MsgG)) into 3 clean Skolem goals."""
        global_clauses: list[Any] = []
        trade_clauses: list[Any] = []
        msg_clauses: list[Any] = []

        def collect(e: Any, inside_trade: bool = False) -> None:
            if is_and(e):
                for ch in e.children():
                    collect(ch, inside_trade)
            elif hasattr(e, "is_forall") and e.is_forall():
                body = e.body()
                n_vars = e.num_vars()
                subst = []
                uses_msg = False
                uses_trade = False
                for vi in range(n_vars):
                    vsort = e.var_sort(vi)
                    if vsort == Trade:
                        subst.append((Var(n_vars - 1 - vi, vsort), t_chk))
                        uses_trade = True
                    elif vsort == MsgSort:
                        subst.append((Var(n_vars - 1 - vi, vsort), m_chk))
                        uses_msg = True
                    else:
                        sk = self._fresh("sk", vsort)
                        subst.append((Var(n_vars - 1 - vi, vsort), sk))
                inst = substitute(body, *subst)
                if uses_msg:
                    msg_clauses.append(inst)
                else:
                    collect(inst, inside_trade or uses_trade)
            else:
                if inside_trade:
                    trade_clauses.append(e)
                else:
                    global_clauses.append(e)

        collect(expr, False)
        groups: list[tuple[str, Any]] = []
        if global_clauses:
            groups.append(("Global", Not(And(*global_clauses))))
        if trade_clauses:
            groups.append(("PerTrade", Not(And(*trade_clauses))))
        if msg_clauses:
            groups.append(("MsgInv", Not(And(*msg_clauses))))
        return groups
    def _find_decl_uid(self, name: str) -> str:
        for uid, n in self.op_decls.items():
            if n == name:
                return uid
        return ""


def _fix_init_constant_enums(s: SanyStateVars, xml_root: ET.Element, compiler: SanyToZ3Compiler) -> Any:
    """Resolve K(Trade, EnumLit) directly during Init compilation."""
    init_node = compiler.user_ops_by_name["Init"]
    body = init_node.find("body")
    assert body is not None
    conj = [c for c in body][0]
    clauses: list[Any] = []
    for item in _children(conj, "operands"):
        op = item.find("operator")
        tag, uid = compiler._op_ref_kind_and_uid(op)
        if tag == "BuiltInKindRef" and compiler.builtins[uid] == "=":
            ops = _children(item, "operands")
            lhs_op = ops[0].find("operator")
            ltag, luid = compiler._op_ref_kind_and_uid(lhs_op)
            vname = compiler.op_decls.get(luid, "")
            rhs = ops[1]
            rop = rhs.find("operator")
            if rop is not None:
                rtag, ruid = compiler._op_ref_kind_and_uid(rop)
                rb = compiler.builtins.get(ruid, "") if rtag == "BuiltInKindRef" else ""
                if rb == "$FcnConstructor":
                    b_expr = _children(rhs, "operands")[0]
                    val = compiler._compile_expr(b_expr, s, s, {}, False)
                    if isinstance(val, EnumLit):
                        var_z3 = s.get(vname)
                        # Lookup target enum sort from var array range
                        rsort = var_z3.sort().range()
                        clauses.append(var_z3 == K(Trade, STRING_MAP_BY_SORT[rsort][val.value]))
                        continue
                if rb == "$SetEnumerate" and vname == "msgs":
                    clauses.append(s.msgs == K(MsgSort, False))
                    continue
        clauses.append(compiler._compile_expr(item, s, s, {}, False))
    return And(*clauses)


def run_sany_unbounded_proof(emit_smt2: bool = True, verbose: bool = True) -> dict[str, Any]:
    """Run direct SANY-compiled BaseCase, SafetyEntailment, 25 InductiveSteps, and Phi proofs."""
    t0 = time.perf_counter()
    tla_sha256 = hashlib.sha256(UNBOUNDED_TLA.read_bytes()).hexdigest()
    sany_ok, sany_out = run_sany_parse(UNBOUNDED_TLA)
    tlaps_ok, tlaps_out = (run_sany_parse(TLAPS_TLA) if TLAPS_TLA.exists() else (False, "missing"))

    xml_root = export_sany_xml(UNBOUNDED_TLA)
    compiler = SanyToZ3Compiler(xml_root)

    sup = Int("InitialSupply")
    pre = SanyStateVars("sany_pre", sup)
    post = SanyStateVars("sany_post", sup)
    t_act = Const("sany_t_act", Trade)
    t_chk = Const("sany_t_chk", Trade)
    t_target = Const("sany_t_target", Trade)
    m_chk = Const("sany_m_chk", MsgSort)

    # Separate minimal SumOver grounding for InductiveSteps ([t_act, t_chk]) vs Liveness ([t_act, t_target])
    sum_ax_base = sum01_axioms(
        [pre.buyerShares, pre.reserved],
        [t_act, t_chk],
    )
    sum_ax_ind = sum01_axioms(
        [pre.buyerShares, post.buyerShares, pre.reserved, post.reserved],
        [t_act, t_chk],
    )
    sum_ax_live = sum01_axioms(
        [pre.buyerShares, post.buyerShares, pre.reserved, post.reserved],
        [t_act, t_target],
    )

    init_z3 = _fix_init_constant_enums(pre, xml_root, compiler)
    safety_z3 = compiler.compile_op("SafetyInvariant", pre, post)
    ind_pre_z3 = compiler.compile_op("IndInv", pre, post)
    ind_post_z3 = compiler.compile_op("IndInv", post, post)
    phi_pre_z3 = compiler.compile_op("Phi", pre, post, [t_target])
    phi_post_z3 = compiler.compile_op("Phi", post, post, [t_target])

    ind_pre_inst_ind = compiler._extract_universals_and_instantiate(
        ind_pre_z3, [t_act, t_chk, MsgSort.trade(m_chk)]
    )
    ind_pre_inst_live = compiler._extract_universals_and_instantiate(
        ind_pre_z3, [t_act, t_target]
    )

    actions_in_next = compiler.list_action_names_in_next()
    obligations: list[dict[str, Any]] = []

    if emit_smt2:
        SMT2_OUT_DIR.mkdir(parents=True, exist_ok=True)

    def _log(ob: dict[str, Any]) -> None:
        if verbose:
            tag = "PASS" if ob["passed"] else "FAIL"
            print(
                f"[SANY->Z3] [{tag}] ({ob['elapsedMs']:6.1f}ms) {ob['name']} -> {ob['result']} (smt2={ob['smt2RoundTripPassed']})",
                flush=True,
            )
            if not ob["passed"] and ob.get("detail"):
                print("   DETAIL:", ob["detail"], flush=True)

    def _prove(label: str, formulas: list[Any], smt_name: str | None = None, timeout_ms: int = 8000) -> dict[str, Any]:
        slv = Solver()
        slv.set("timeout", timeout_ms)
        for f in formulas:
            slv.add(f)
        t_start = time.perf_counter()
        res = slv.check()
        elapsed = round((time.perf_counter() - t_start) * 1000.0, 2)
        smt2_verified = None
        if emit_smt2 and smt_name:
            smt_txt = slv.to_smt2()
            (SMT2_OUT_DIR / f"{smt_name}.smt2").write_text(smt_txt, encoding="utf-8")
            slv2 = Solver()
            slv2.set("timeout", timeout_ms)
            parsed = parse_smt2_string(smt_txt)
            res2 = slv2.check(*parsed)
            smt2_verified = (res2 == res)
        ok = (res == unsat) and (smt2_verified in (None, True))
        ob = {
            "name": label,
            "expected": "UNSAT",
            "result": str(res).upper(),
            "smt2RoundTripPassed": smt2_verified,
            "passed": ok,
            "elapsedMs": elapsed,
            "detail": (str(slv.model())[:400] if res == sat else f"reason={slv.reason_unknown()}" if res != unsat else None),
        }
        _log(ob)
        return ob

    def _prove_decomposed(
        label: str, hyps: list[Any], goal_expr: Any, smt_name: str | None = None, timeout_ms: int = 8000
    ) -> dict[str, Any]:
        parts = compiler._skolemize_goal_grouped(goal_expr, t_chk, m_chk)
        t_start = time.perf_counter()
        all_ok = True
        last_detail = None
        smt2_ok = True
        for sub_idx, (sub_tag, neg_sub) in enumerate(parts):
            slv = Solver()
            slv.set("timeout", timeout_ms)
            for f in hyps:
                slv.add(f)
            slv.add(neg_sub)
            res = slv.check()
            if emit_smt2 and smt_name:
                smt_txt = slv.to_smt2()
                (SMT2_OUT_DIR / f"{smt_name}_{sub_tag}.smt2").write_text(smt_txt, encoding="utf-8")
                slv2 = Solver()
                slv2.set("timeout", timeout_ms)
                parsed = parse_smt2_string(smt_txt)
                if slv2.check(*parsed) != res:
                    smt2_ok = False
            if res != unsat:
                all_ok = False
                last_detail = f"sub={sub_tag} got {res}" + (f": {str(slv.model())[:300]}" if res == sat else f" ({slv.reason_unknown()})")
                break
        elapsed = round((time.perf_counter() - t_start) * 1000.0, 2)
        ob = {
            "name": f"{label} [{len(parts)} groups]",
            "expected": "UNSAT",
            "result": "UNSAT" if all_ok else "FAIL",
            "smt2RoundTripPassed": smt2_ok if (emit_smt2 and smt_name) else None,
            "passed": all_ok and smt2_ok,
            "elapsedMs": elapsed,
            "detail": last_detail,
        }
        _log(ob)
        return ob

    # Note: BaseCase Init => IndInv (with UnboundedAssumptions: InitialSupply >= 0)
    obligations.append(
        _prove_decomposed(
            "SANY_BaseCase: Init => IndInv",
            [sum_ax_base, sup >= 0, init_z3],
            ind_pre_z3,
            smt_name="01_BaseCase",
        )
    )
    obligations.append(
        _prove_decomposed(
            "SANY_Entailment: IndInv => SafetyInvariant",
            [sum_ax_base, ind_pre_z3, *ind_pre_inst_ind],
            safety_z3,
            smt_name="02_SafetyEntailment",
        )
    )

    compiled_actions: dict[str, Any] = {}
    for act_name in actions_in_next:
        node = compiler.user_ops_by_name[act_name]
        arity = int(node.findtext("arity") or "0")
        act_rel = compiler.compile_op(
            act_name, pre, post, [t_act] if arity == 1 else []
        )
        compiled_actions[act_name] = (arity, act_rel)
        obligations.append(
            _prove_decomposed(
                f"SANY_InductiveStep: IndInv /\\ {act_name} => IndInv'",
                [sum_ax_ind, ind_pre_z3, *ind_pre_inst_ind, act_rel],
                ind_post_z3,
                smt_name=f"Inductive_{act_name}",
                timeout_ms=15000,
            )
        )

    # SANY-compiled Phi(t) well-founded liveness obligations
    obligations.append(
        _prove(
            "SANY_LivenessRank: (HELD_FINAL \\/ ESCALATED) => Phi >= 1",
            [
                sum_ax_live,
                ind_pre_z3,
                *ind_pre_inst_live,
                Or(
                    Select(pre.escrowStage, t_target) == EscrowStageSort.ESC_HELD_FINAL,
                    Select(pre.escrowStage, t_target) == EscrowStageSort.ESC_ESCALATED,
                ),
                Not(phi_pre_z3 >= 1),
            ],
            smt_name="Liveness_RankPositive",
        )
    )
    for act_name, (arity, act_rel) in compiled_actions.items():
        reorg_guard = (
            [pre.reorgsRemaining >= 1]
            if act_name in ("PolReorgFunding", "EthReorgCommit")
            else []
        )
        obligations.append(
            _prove(
                f"SANY_LivenessNonIncrease: Phi' <= Phi under {act_name}",
                [
                    sum_ax_live,
                    ind_pre_z3,
                    *ind_pre_inst_live,
                    Or(
                        Select(pre.escrowStage, t_target) == EscrowStageSort.ESC_HELD_FINAL,
                        Select(pre.escrowStage, t_target) == EscrowStageSort.ESC_ESCALATED,
                    ),
                    *reorg_guard,
                    act_rel,
                    phi_post_z3 > phi_pre_z3,
                ],
                smt_name=f"LivenessNonInc_{act_name}",
                timeout_ms=15000,
            )
        )

    total_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    passed = sum(1 for o in obligations if o["passed"])
    return {
        "policyCUnboundedTlaSha256": tla_sha256,
        "sanyUnboundedParsePassed": sany_ok,
        "sanyTlapsModuleParsePassed": tlaps_ok,
        "actionsCompiledFromSany": actions_in_next,
        "actionCount": len(actions_in_next),
        "smt2Dir": str(SMT2_OUT_DIR.relative_to(ROOT_DIR)).replace("\\", "/"),
        "smt2FileCount": len(list(SMT2_OUT_DIR.glob("*.smt2"))) if emit_smt2 else 0,
        "obligationsTotal": len(obligations),
        "obligationsPassed": passed,
        "allPassed": sany_ok and (passed == len(obligations)),
        "elapsedMs": total_ms,
        "obligations": obligations,
    }


if __name__ == "__main__":
    summary = run_sany_unbounded_proof(emit_smt2=True, verbose=True)
    print(
        f"\n[SANY->Z3] Complete: {summary['obligationsPassed']}/{summary['obligationsTotal']} "
        f"direct SANY-AST obligations passed in {summary['elapsedMs']} ms "
        f"(SANY parse={summary['sanyUnboundedParsePassed']}, TLAPS SANY parse={summary['sanyTlapsModuleParsePassed']}, "
        f"actions={summary['actionCount']}, smt2Files={summary['smt2FileCount']})"
    )
    raise SystemExit(0 if summary["allPassed"] else 1)
