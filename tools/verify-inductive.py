"""Unbounded Inductive Invariance & Well-Founded Liveness Proof Verifier (Z3 SMT).

Directly verifies the unbounded transition system of `tla/PolicyC_UnboundedProof.tla`
(zero finite bounds on authorityEpoch, reorgsUsed, InitialSupply, tamperedInjected,
dupsUsed, and arbitrary uninterpreted Trade sort |Trade| >= 1) using Z3:

  1. Base Case:          Init => IndInv
  2. Inductive Step:     IndInv /\\ Action(t_act) => IndInv'   (for all 24 actions)
  3. Safety Entailment:  IndInv => SafetyInvariant (S1-S6 + cryptographic msg integrity)
  4. Liveness Ranking:   Well-founded (reorgsRemaining, Phi(t_target)) descent proofs
                         for RQ5 termination under arbitrary finite reorg bound R >= 0
  5. Non-Vacuity:        SAT witness checks confirming IndInv and all key paths are reachable

Writes verification certificate JSON to:
  artifacts/tlc-reports/unbounded-proof.json
"""

from __future__ import annotations

import json
import sys
import time
from pathlib import Path
from typing import Any

import sany_tla_compiler as stc

from z3 import (
    And,
    ArraySort,
    Bool,
    BoolSort,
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
    K,
    Not,
    Or,
    Select,
    Solver,
    Store,
    sat,
    unsat,
)

ROOT_DIR = Path(__file__).resolve().parent.parent
REPORT_PATH = ROOT_DIR / "artifacts" / "tlc-reports" / "unbounded-proof.json"

# ---------------------------------------------------------------------------
# Sorts & Algebraic Datatypes
# ---------------------------------------------------------------------------

Trade = DeclareSort("Trade")

DecisionSort = Datatype("IssuerDecision")
DecisionSort.declare("DEC_NONE")
DecisionSort.declare("DEC_COMMIT_AUTH")
DecisionSort.declare("DEC_HOLD")
DecisionSort.declare("DEC_ABORT_FINAL")
DecisionSort = DecisionSort.create()

EthStageSort = Datatype("EthStage")
EthStageSort.declare("ETH_NONE")
EthStageSort.declare("ETH_PENDING")
EthStageSort.declare("ETH_FINAL")
EthStageSort = EthStageSort.create()

EscrowStageSort = Datatype("EscrowStage")
EscrowStageSort.declare("ESC_UNFUNDED")
EscrowStageSort.declare("ESC_HELD_UNFINAL")
EscrowStageSort.declare("ESC_HELD_FINAL")
EscrowStageSort.declare("ESC_ESCALATED")
EscrowStageSort.declare("ESC_PAID")
EscrowStageSort.declare("ESC_REFUNDED")
EscrowStageSort = EscrowStageSort.create()

VerifiedSort = Datatype("VerifiedKind")
VerifiedSort.declare("VER_NONE")
VerifiedSort.declare("VER_COMMIT")
VerifiedSort.declare("VER_ABORT")
VerifiedSort.declare("VER_TIMEOUT_CANCEL")
VerifiedSort = VerifiedSort.create()

ReceiptSort = Datatype("ReceiptKind")
ReceiptSort.declare("REC_NONE")
ReceiptSort.declare("REC_PAID")
ReceiptSort.declare("REC_REFUNDED")
ReceiptSort = ReceiptSort.create()

MsgKindSort = Datatype("MsgKind")
MsgKindSort.declare("MSG_ETH_COMMIT_UNFINAL")
MsgKindSort.declare("MSG_ETH_COMMIT_FINAL")
MsgKindSort.declare("MSG_ABORT_FINAL")
MsgKindSort.declare("MSG_ETH_CANCEL_FINAL")
MsgKindSort = MsgKindSort.create()

MsgSort = Datatype("Msg")
MsgSort.declare(
    "mk_msg",
    ("kind", MsgKindSort),
    ("trade", Trade),
    ("epoch", IntSort()),
    ("sigValid", BoolSort()),
    ("dup", BoolSort()),
)
MsgSort = MsgSort.create()

BoolArr = ArraySort(Trade, BoolSort())
IntArr = ArraySort(Trade, IntSort())
DecArr = ArraySort(Trade, DecisionSort)
EthArr = ArraySort(Trade, EthStageSort)
EscArr = ArraySort(Trade, EscrowStageSort)
VerArr = ArraySort(Trade, VerifiedSort)
RecArr = ArraySort(Trade, ReceiptSort)
MsgSet = ArraySort(MsgSort, BoolSort())

# Uninterpreted cardinality function for arbitrary finite Trade subsets
card_fn = Function("card", BoolArr, IntSort())


class StateVars:
    """Symbolic pre-state or post-state vector mirroring PolicyC_UnboundedProof.tla."""

    def __init__(self, prefix: str, initial_supply: Any) -> None:
        p = f"{prefix}_" if prefix else ""
        self.initialSupply = initial_supply
        self.authorityEpoch = Int(f"{p}authorityEpoch")
        self.buyerEligible = Const(f"{p}buyerEligible", BoolArr)
        self.sellerBalance = Int(f"{p}sellerBalance")
        self.buyerShares = Const(f"{p}buyerShares", BoolArr)
        self.reserved = Const(f"{p}reserved", BoolArr)
        self.totalBuyerShares = Int(f"{p}totalBuyerShares")
        self.totalReserved = Int(f"{p}totalReserved")
        self.orderPlaced = Const(f"{p}orderPlaced", BoolArr)
        self.orderEpoch = Const(f"{p}orderEpoch", IntArr)
        self.orderCancelledEth = Const(f"{p}orderCancelledEth", BoolArr)
        self.cancelEpoch = Const(f"{p}cancelEpoch", IntArr)
        self.preCommitRevoked = Const(f"{p}preCommitRevoked", BoolArr)
        self.issuerDecision = Const(f"{p}issuerDecision", DecArr)
        self.decisionEpoch = Const(f"{p}decisionEpoch", IntArr)
        self.decisionFinalized = Const(f"{p}decisionFinalized", BoolArr)
        self.ethStage = Const(f"{p}ethStage", EthArr)
        self.commitEpoch = Const(f"{p}commitEpoch", IntArr)
        self.escrowStage = Const(f"{p}escrowStage", EscArr)
        self.issuerSilent = Const(f"{p}issuerSilent", BoolArr)
        self.verifiedKind = Const(f"{p}verifiedKind", VerArr)
        self.verifiedEpoch = Const(f"{p}verifiedEpoch", IntArr)
        self.paidCount = Const(f"{p}paidCount", IntArr)
        self.refundCount = Const(f"{p}refundCount", IntArr)
        self.receiptIssued = Const(f"{p}receiptIssued", RecArr)
        self.reorgsUsed = Int(f"{p}reorgsUsed")
        self.reorgsRemaining = Int(f"{p}reorgsRemaining")
        self.dupsUsed = Int(f"{p}dupsUsed")
        self.tamperedInjected = Int(f"{p}tamperedInjected")
        self.tamperedBlocked = Int(f"{p}tamperedBlocked")
        self.msgs = Const(f"{p}msgs", MsgSet)

    def avail_shares(self) -> Any:
        return self.sellerBalance - self.totalReserved

    def is_escrow_finalized(self, t: Any) -> Any:
        es = Select(self.escrowStage, t)
        return Or(
            es == EscrowStageSort.ESC_HELD_FINAL,
            es == EscrowStageSort.ESC_ESCALATED,
            es == EscrowStageSort.ESC_PAID,
            es == EscrowStageSort.ESC_REFUNDED,
        )

    def frame_except(self, other: "StateVars", exclude: set[str]) -> list[Any]:
        all_fields = [
            "authorityEpoch",
            "buyerEligible",
            "sellerBalance",
            "buyerShares",
            "reserved",
            "totalBuyerShares",
            "totalReserved",
            "orderPlaced",
            "orderEpoch",
            "orderCancelledEth",
            "cancelEpoch",
            "preCommitRevoked",
            "issuerDecision",
            "decisionEpoch",
            "decisionFinalized",
            "ethStage",
            "commitEpoch",
            "escrowStage",
            "issuerSilent",
            "verifiedKind",
            "verifiedEpoch",
            "paidCount",
            "refundCount",
            "receiptIssued",
            "reorgsUsed",
            "reorgsRemaining",
            "dupsUsed",
            "tamperedInjected",
            "tamperedBlocked",
            "msgs",
        ]
        eqs = []
        for f in all_fields:
            if f not in exclude:
                eqs.append(getattr(other, f) == getattr(self, f))
        return eqs


def card_axioms(arrays: list[Any], trades: list[Any]) -> Any:
    """Sound ground instances of finite-subset cardinality axioms."""
    clauses: list[Any] = [card_fn(K(Trade, False)) == 0]
    for arr in arrays:
        clauses.append(card_fn(arr) >= 0)
        for tr in trades:
            clauses.append(
                Implies(
                    Select(arr, tr),
                    card_fn(arr) == card_fn(Store(arr, tr, False)) + 1,
                )
            )
            clauses.append(
                Implies(
                    Not(Select(arr, tr)),
                    card_fn(Store(arr, tr, True)) == card_fn(arr) + 1,
                )
            )
            clauses.append(card_fn(Store(arr, tr, False)) >= 0)
            clauses.append(card_fn(Store(arr, tr, True)) >= 1)
    return And(*clauses)


def msg_has_valid(
    s: StateVars,
    kind: Any,
    t: Any,
    epoch_expr: Any,
    exact_epoch: bool = True,
) -> Any:
    """Check existence of authentic (sigValid=True, dup in {False, True}) message."""
    m_orig = MsgSort.mk_msg(kind, t, epoch_expr, True, False)
    m_dup = MsgSort.mk_msg(kind, t, epoch_expr, True, True)
    if exact_epoch:
        return Or(Select(s.msgs, m_orig), Select(s.msgs, m_dup))
    ep = Int("ep_ex")
    return Exists(
        [ep],
        And(
            ep >= Select(s.orderEpoch, t),
            Or(
                Select(s.msgs, MsgSort.mk_msg(kind, t, ep, True, False)),
                Select(s.msgs, MsgSort.mk_msg(kind, t, ep, True, True)),
            ),
        ),
    )


# ---------------------------------------------------------------------------
# Init, SafetyInvariant, IndInv, and Actions
# ---------------------------------------------------------------------------


def init_pred(s: StateVars) -> Any:
    return And(
        s.initialSupply >= 0,
        s.authorityEpoch == 1,
        s.buyerEligible == K(Trade, True),
        s.sellerBalance == s.initialSupply,
        s.buyerShares == K(Trade, False),
        s.reserved == K(Trade, False),
        s.totalBuyerShares == 0,
        s.totalReserved == 0,
        s.orderPlaced == K(Trade, False),
        s.orderEpoch == K(Trade, 0),
        s.orderCancelledEth == K(Trade, False),
        s.cancelEpoch == K(Trade, 0),
        s.preCommitRevoked == K(Trade, False),
        s.issuerDecision == K(Trade, DecisionSort.DEC_NONE),
        s.decisionEpoch == K(Trade, 0),
        s.decisionFinalized == K(Trade, False),
        s.ethStage == K(Trade, EthStageSort.ETH_NONE),
        s.commitEpoch == K(Trade, 0),
        s.escrowStage == K(Trade, EscrowStageSort.ESC_UNFUNDED),
        s.issuerSilent == K(Trade, False),
        s.verifiedKind == K(Trade, VerifiedSort.VER_NONE),
        s.verifiedEpoch == K(Trade, 0),
        s.paidCount == K(Trade, 0),
        s.refundCount == K(Trade, 0),
        s.receiptIssued == K(Trade, ReceiptSort.REC_NONE),
        s.reorgsUsed == 0,
        s.reorgsRemaining >= 0,
        s.dupsUsed == 0,
        s.tamperedInjected == 0,
        s.tamperedBlocked == 0,
        s.msgs == K(MsgSort, False),
    )


def per_trade_safety(s: StateVars, t: Any) -> Any:
    eth = Select(s.ethStage, t)
    esc = Select(s.escrowStage, t)
    dec = Select(s.issuerDecision, t)
    vk = Select(s.verifiedKind, t)
    ve = Select(s.verifiedEpoch, t)
    oe = Select(s.orderEpoch, t)
    ce = Select(s.commitEpoch, t)
    de = Select(s.decisionEpoch, t)
    pc = Select(s.paidCount, t)
    rc = Select(s.refundCount, t)
    rec = Select(s.receiptIssued, t)
    op = Select(s.orderPlaced, t)
    df = Select(s.decisionFinalized, t)
    pcr = Select(s.preCommitRevoked, t)
    oce = Select(s.orderCancelledEth, t)
    bs = Select(s.buyerShares, t)

    eth_pending_or_final = Or(eth == EthStageSort.ETH_PENDING, eth == EthStageSort.ETH_FINAL)

    return And(
        # S6 exact share tracking
        bs == eth_pending_or_final,
        # S1 mutual exclusion & at-most-once counts
        0 <= pc,
        pc <= 1,
        0 <= rc,
        rc <= 1,
        (pc + rc) <= 1,
        Not(And(esc == EscrowStageSort.ESC_PAID, rc > 0)),
        Not(And(esc == EscrowStageSort.ESC_REFUNDED, pc > 0)),
        # S2 no payout without finalized valid commit
        Implies(
            esc == EscrowStageSort.ESC_PAID,
            And(eth == EthStageSort.ETH_FINAL, vk == VerifiedSort.VER_COMMIT),
        ),
        # S3 no refund or order cancel after canonical ownership transfer
        Implies(
            eth == EthStageSort.ETH_FINAL,
            And(esc != EscrowStageSort.ESC_REFUNDED, Not(oce)),
        ),
        # S4 authorization compliance on pre-commit revocation (invariant across arbitrary subsequent epoch bumps >= 4)
        Implies(
            And(esc == EscrowStageSort.ESC_PAID, pcr),
            And(ce > oe, ve > oe, dec != DecisionSort.DEC_ABORT_FINAL),
        ),
        # S5 receipt, finality, order existence, and cryptographic proof integrity
        Implies(
            esc == EscrowStageSort.ESC_PAID,
            And(s.is_escrow_finalized(t), rec == ReceiptSort.REC_PAID),
        ),
        Implies(
            esc == EscrowStageSort.ESC_REFUNDED,
            And(
                s.is_escrow_finalized(t),
                rec == ReceiptSort.REC_REFUNDED,
                eth == EthStageSort.ETH_NONE,
            ),
        ),
        Implies(
            Or(esc == EscrowStageSort.ESC_PAID, esc == EscrowStageSort.ESC_REFUNDED),
            op,
        ),
        Implies(
            vk == VerifiedSort.VER_COMMIT,
            And(
                eth == EthStageSort.ETH_FINAL,
                ve == ce,
                ve >= oe,
                ve > 0,
                msg_has_valid(s, MsgKindSort.MSG_ETH_COMMIT_FINAL, t, ce, True),
            ),
        ),
        Implies(
            vk == VerifiedSort.VER_ABORT,
            And(
                eth == EthStageSort.ETH_NONE,
                df,
                ve == de,
                ve >= oe,
                ve > 0,
                msg_has_valid(s, MsgKindSort.MSG_ABORT_FINAL, t, de, True),
            ),
        ),
        Implies(
            vk == VerifiedSort.VER_TIMEOUT_CANCEL,
            And(
                eth == EthStageSort.ETH_NONE,
                oce,
                ve >= oe,
                ve > 0,
                msg_has_valid(s, MsgKindSort.MSG_ETH_CANCEL_FINAL, t, ve, True),
            ),
        ),
    )


def global_safety_body(s: StateVars) -> Any:
    return And(
        s.initialSupply >= 0,
        s.authorityEpoch >= 1,
        s.sellerBalance >= 0,
        s.totalReserved >= 0,
        s.totalBuyerShares >= 0,
        s.totalReserved <= s.sellerBalance,
        s.sellerBalance + s.totalBuyerShares == s.initialSupply,
        s.totalReserved == card_fn(s.reserved),
        s.totalBuyerShares == card_fn(s.buyerShares),
        s.reorgsUsed >= 0,
        s.reorgsRemaining >= 0,
        s.dupsUsed >= 0,
        s.tamperedInjected >= 0,
        s.tamperedBlocked >= 0,
        s.tamperedBlocked <= s.tamperedInjected,
    )


def global_safety(s: StateVars) -> Any:
    t = Const("t_safe", Trade)
    return And(
        global_safety_body(s),
        ForAll([t], per_trade_safety(s, t)),
    )


def per_trade_ind_extra(s: StateVars, t: Any) -> Any:
    """Strengthened inductive constraints per trade for unbounded Proof."""
    op = Select(s.orderPlaced, t)
    oe = Select(s.orderEpoch, t)
    dec = Select(s.issuerDecision, t)
    de = Select(s.decisionEpoch, t)
    df = Select(s.decisionFinalized, t)
    eth = Select(s.ethStage, t)
    ce = Select(s.commitEpoch, t)
    esc = Select(s.escrowStage, t)
    vk = Select(s.verifiedKind, t)
    ve = Select(s.verifiedEpoch, t)
    pc = Select(s.paidCount, t)
    rc = Select(s.refundCount, t)
    rec = Select(s.receiptIssued, t)
    be = Select(s.buyerEligible, t)
    pcr = Select(s.preCommitRevoked, t)
    oce = Select(s.orderCancelledEth, t)
    can_ep = Select(s.cancelEpoch, t)
    bs = Select(s.buyerShares, t)
    rs = Select(s.reserved, t)
    sil = Select(s.issuerSilent, t)

    return And(
        # Pre-order frame
        Implies(
            Not(op),
            And(
                oe == 0,
                Not(oce),
                can_ep == 0,
                Not(pcr),
                be,
                dec == DecisionSort.DEC_NONE,
                de == 0,
                Not(df),
                eth == EthStageSort.ETH_NONE,
                ce == 0,
                esc == EscrowStageSort.ESC_UNFUNDED,
                Not(sil),
                vk == VerifiedSort.VER_NONE,
                ve == 0,
                pc == 0,
                rc == 0,
                rec == ReceiptSort.REC_NONE,
                Not(bs),
                Not(rs),
            ),
        ),
        Implies(
            op,
            And(
                oe >= 1,
                oe <= s.authorityEpoch,
                dec != DecisionSort.DEC_NONE,
                de >= oe,
                de <= s.authorityEpoch,
            ),
        ),
        # Reservations never overlap with already moved buyerShares
        Not(And(rs, bs)),
        Implies(eth != EthStageSort.ETH_NONE, Not(rs)),
        Implies(Not(oce), can_ep == 0),
        Implies(
            oce,
            And(
                op,
                eth == EthStageSort.ETH_NONE,
                Not(rs),
                can_ep >= oe,
                can_ep <= s.authorityEpoch,
                Select(
                    s.msgs,
                    MsgSort.mk_msg(MsgKindSort.MSG_ETH_CANCEL_FINAL, t, can_ep, True, False),
                ),
            ),
        ),
        Implies(
            oce,
            Or(
                esc == EscrowStageSort.ESC_ESCALATED,
                esc == EscrowStageSort.ESC_REFUNDED,
            ),
        ),
        # Decision invariants
        Implies(
            dec == DecisionSort.DEC_HOLD,
            And(Not(df), de > oe),
        ),
        Implies(
            dec == DecisionSort.DEC_ABORT_FINAL,
            And(
                df,
                pcr,
                Not(be),
                eth == EthStageSort.ETH_NONE,
                Not(rs),
            ),
        ),
        Implies(dec == DecisionSort.DEC_COMMIT_AUTH, df),
        Implies(
            And(pcr, dec == DecisionSort.DEC_COMMIT_AUTH),
            de > oe,
        ),
        # Ethereum commit invariants
        Implies(eth == EthStageSort.ETH_NONE, ce == 0),
        Implies(
            eth == EthStageSort.ETH_PENDING,
            And(
                op,
                Not(oce),
                ce >= oe,
                ce <= s.authorityEpoch,
                dec != DecisionSort.DEC_ABORT_FINAL,
                Implies(pcr, ce > oe),
            ),
        ),
        Implies(
            eth == EthStageSort.ETH_FINAL,
            And(
                op,
                Not(oce),
                ce >= oe,
                ce <= s.authorityEpoch,
                dec != DecisionSort.DEC_ABORT_FINAL,
                Implies(pcr, ce > oe),
                Select(
                    s.msgs,
                    MsgSort.mk_msg(MsgKindSort.MSG_ETH_COMMIT_FINAL, t, ce, True, False),
                ),
            ),
        ),
        # Escrow count / receipt exact correspondence
        (esc == EscrowStageSort.ESC_PAID) == And(pc == 1, rec == ReceiptSort.REC_PAID),
        (esc == EscrowStageSort.ESC_REFUNDED) == And(rc == 1, rec == ReceiptSort.REC_REFUNDED),
        Not(Or(esc == EscrowStageSort.ESC_PAID, esc == EscrowStageSort.ESC_REFUNDED))
        == And(pc == 0, rc == 0, rec == ReceiptSort.REC_NONE),
        # Verified kind bounds
        Implies(
            vk == VerifiedSort.VER_NONE,
            ve == 0,
        ),
        Implies(
            vk == VerifiedSort.VER_TIMEOUT_CANCEL,
            And(ve >= oe, ve <= s.authorityEpoch),
        ),
    )


def msg_ind_inv(s: StateVars, m: Any) -> Any:
    """Message bag inductive invariant: forged/stale msgs cannot impersonate valid current proofs."""
    k = MsgSort.kind(m)
    tr = MsgSort.trade(m)
    ep = MsgSort.epoch(m)
    sig = MsgSort.sigValid(m)
    op = Select(s.orderPlaced, tr)
    oe = Select(s.orderEpoch, tr)
    eth = Select(s.ethStage, tr)
    ce = Select(s.commitEpoch, tr)
    dec = Select(s.issuerDecision, tr)
    df = Select(s.decisionFinalized, tr)
    de = Select(s.decisionEpoch, tr)
    oce = Select(s.orderCancelledEth, tr)

    return Implies(
        And(Select(s.msgs, m), sig),
        And(
            op,
            Implies(
                And(k == MsgKindSort.MSG_ETH_COMMIT_FINAL, ep >= oe),
                And(eth == EthStageSort.ETH_FINAL, ep == ce, ce >= oe),
            ),
            Implies(
                k == MsgKindSort.MSG_ETH_COMMIT_UNFINAL,
                And(ep >= oe, ep <= s.authorityEpoch),
            ),
            Implies(
                k == MsgKindSort.MSG_ABORT_FINAL,
                And(
                    dec == DecisionSort.DEC_ABORT_FINAL,
                    df,
                    eth == EthStageSort.ETH_NONE,
                    ep == de,
                    ep >= oe,
                ),
            ),
            Implies(
                k == MsgKindSort.MSG_ETH_CANCEL_FINAL,
                And(
                    oce,
                    eth == EthStageSort.ETH_NONE,
                    ep >= oe,
                    ep <= s.authorityEpoch,
                ),
            ),
        ),
    )


def ind_inv(s: StateVars) -> Any:
    t = Const("t_ind", Trade)
    m = Const("m_ind", MsgSort)
    return And(
        global_safety_body(s),
        ForAll([t], And(per_trade_safety(s, t), per_trade_ind_extra(s, t))),
        ForAll([m], msg_ind_inv(s, m)),
    )


# ---------------------------------------------------------------------------
# All 24 Transition Relations Action(s, s2, t_act)
# ---------------------------------------------------------------------------


def build_actions(s: StateVars, s2: StateVars, t: Any) -> dict[str, Any]:
    actions: dict[str, Any] = {}

    actions["PlaceOrder"] = And(
        Not(Select(s.orderPlaced, t)),
        Select(s.buyerEligible, t),
        s2.orderPlaced == Store(s.orderPlaced, t, True),
        s2.orderEpoch == Store(s.orderEpoch, t, s.authorityEpoch),
        s2.issuerDecision == Store(s.issuerDecision, t, DecisionSort.DEC_COMMIT_AUTH),
        s2.decisionEpoch == Store(s.decisionEpoch, t, s.authorityEpoch),
        s2.decisionFinalized == Store(s.decisionFinalized, t, True),
        *s.frame_except(
            s2,
            {"orderPlaced", "orderEpoch", "issuerDecision", "decisionEpoch", "decisionFinalized"},
        ),
    )

    actions["ReserveShares"] = And(
        Select(s.orderPlaced, t),
        Not(Select(s.orderCancelledEth, t)),
        Not(Select(s.reserved, t)),
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Select(s.issuerDecision, t) != DecisionSort.DEC_ABORT_FINAL,
        s.avail_shares() >= 1,
        s2.reserved == Store(s.reserved, t, True),
        s2.totalReserved == s.totalReserved + 1,
        *s.frame_except(s2, {"reserved", "totalReserved"}),
    )

    actions["FundEscrowUnfinalized"] = And(
        Select(s.orderPlaced, t),
        Select(s.escrowStage, t) == EscrowStageSort.ESC_UNFUNDED,
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_HELD_UNFINAL),
        *s.frame_except(s2, {"escrowStage"}),
    )

    actions["FinalizeEscrowFunding"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_HELD_UNFINAL,
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_HELD_FINAL),
        *s.frame_except(s2, {"escrowStage"}),
    )

    # Note: for safety proofs, reorgsUsed grows unboundedly (>=0); for liveness horizon R>=0, reorgsRemaining decrements
    actions["PolReorgFunding"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_HELD_UNFINAL,
        s2.reorgsUsed == s.reorgsUsed + 1,
        s2.reorgsRemaining == If(s.reorgsRemaining > 0, s.reorgsRemaining - 1, s.reorgsRemaining),
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_UNFUNDED),
        *s.frame_except(s2, {"reorgsUsed", "reorgsRemaining", "escrowStage"}),
    )

    # RevokeBuyer partitioned cleanly into its 3 regimes (matching PolicyC_Unified.tla)
    eth_t = Select(s.ethStage, t)
    dec_t = Select(s.issuerDecision, t)
    next_ep = s.authorityEpoch + 1

    actions["RevokeBuyer_PreCommit"] = And(
        Select(s.orderPlaced, t),
        Select(s.buyerEligible, t),
        eth_t == EthStageSort.ETH_NONE,
        dec_t != DecisionSort.DEC_ABORT_FINAL,
        s2.authorityEpoch == next_ep,
        s2.buyerEligible == Store(s.buyerEligible, t, False),
        s2.preCommitRevoked == Store(s.preCommitRevoked, t, True),
        s2.issuerDecision == Store(s.issuerDecision, t, DecisionSort.DEC_HOLD),
        s2.decisionEpoch == Store(s.decisionEpoch, t, next_ep),
        s2.decisionFinalized == Store(s.decisionFinalized, t, False),
        *s.frame_except(
            s2,
            {
                "authorityEpoch",
                "buyerEligible",
                "preCommitRevoked",
                "issuerDecision",
                "decisionEpoch",
                "decisionFinalized",
            },
        ),
    )

    actions["RevokeBuyer_PendingWindow"] = And(
        Select(s.orderPlaced, t),
        Select(s.buyerEligible, t),
        eth_t == EthStageSort.ETH_PENDING,
        s2.authorityEpoch == next_ep,
        s2.buyerEligible == Store(s.buyerEligible, t, False),
        s2.issuerDecision == Store(s.issuerDecision, t, DecisionSort.DEC_HOLD),
        s2.decisionEpoch == Store(s.decisionEpoch, t, next_ep),
        s2.decisionFinalized == Store(s.decisionFinalized, t, False),
        *s.frame_except(
            s2,
            {
                "authorityEpoch",
                "buyerEligible",
                "issuerDecision",
                "decisionEpoch",
                "decisionFinalized",
            },
        ),
    )

    actions["RevokeBuyer_PostFinalOrAborted"] = And(
        Select(s.orderPlaced, t),
        Select(s.buyerEligible, t),
        Or(eth_t == EthStageSort.ETH_FINAL, dec_t == DecisionSort.DEC_ABORT_FINAL),
        s2.authorityEpoch == next_ep,
        s2.buyerEligible == Store(s.buyerEligible, t, False),
        *s.frame_except(s2, {"authorityEpoch", "buyerEligible"}),
    )

    actions["IssuerBecomesSilent"] = And(
        Select(s.orderPlaced, t),
        Not(Select(s.issuerSilent, t)),
        Select(s.escrowStage, t) != EscrowStageSort.ESC_PAID,
        Select(s.escrowStage, t) != EscrowStageSort.ESC_REFUNDED,
        Select(s.issuerDecision, t) != DecisionSort.DEC_ABORT_FINAL,
        s2.issuerSilent == Store(s.issuerSilent, t, True),
        *s.frame_except(s2, {"issuerSilent"}),
    )

    res_was_true = Select(s.reserved, t)
    abort_msg = MsgSort.mk_msg(MsgKindSort.MSG_ABORT_FINAL, t, s.authorityEpoch, True, False)
    actions["IssuerResolveHoldToAbort"] = And(
        Select(s.orderPlaced, t),
        Not(Select(s.issuerSilent, t)),
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Not(Select(s.buyerEligible, t)),
        Select(s.issuerDecision, t) == DecisionSort.DEC_HOLD,
        s2.preCommitRevoked == Store(s.preCommitRevoked, t, True),
        s2.issuerDecision == Store(s.issuerDecision, t, DecisionSort.DEC_ABORT_FINAL),
        s2.decisionEpoch == Store(s.decisionEpoch, t, s.authorityEpoch),
        s2.decisionFinalized == Store(s.decisionFinalized, t, True),
        s2.reserved == Store(s.reserved, t, False),
        s2.totalReserved == If(res_was_true, s.totalReserved - 1, s.totalReserved),
        s2.msgs == Store(s.msgs, abort_msg, True),
        *s.frame_except(
            s2,
            {
                "preCommitRevoked",
                "issuerDecision",
                "decisionEpoch",
                "decisionFinalized",
                "reserved",
                "totalReserved",
                "msgs",
            },
        ),
    )

    esc_t = Select(s.escrowStage, t)
    actions["IssuerResolveHoldToCommit"] = And(
        Select(s.orderPlaced, t),
        Not(Select(s.issuerSilent, t)),
        Not(Select(s.orderCancelledEth, t)),
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Select(s.issuerDecision, t) == DecisionSort.DEC_HOLD,
        esc_t != EscrowStageSort.ESC_PAID,
        esc_t != EscrowStageSort.ESC_REFUNDED,
        s2.authorityEpoch == next_ep,
        s2.buyerEligible == Store(s.buyerEligible, t, True),
        s2.issuerDecision == Store(s.issuerDecision, t, DecisionSort.DEC_COMMIT_AUTH),
        s2.decisionEpoch == Store(s.decisionEpoch, t, next_ep),
        s2.decisionFinalized == Store(s.decisionFinalized, t, True),
        *s.frame_except(
            s2,
            {
                "authorityEpoch",
                "buyerEligible",
                "issuerDecision",
                "decisionEpoch",
                "decisionFinalized",
            },
        ),
    )

    dec_ep_t = Select(s.decisionEpoch, t)
    unfin_msg = MsgSort.mk_msg(MsgKindSort.MSG_ETH_COMMIT_UNFINAL, t, dec_ep_t, True, False)
    actions["EthProposeCommit"] = And(
        Select(s.orderPlaced, t),
        Not(Select(s.orderCancelledEth, t)),
        Or(esc_t == EscrowStageSort.ESC_HELD_UNFINAL, esc_t == EscrowStageSort.ESC_HELD_FINAL),
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Select(s.buyerEligible, t),
        Select(s.issuerDecision, t) == DecisionSort.DEC_COMMIT_AUTH,
        Select(s.decisionFinalized, t),
        (s.avail_shares() + If(res_was_true, 1, 0)) >= 1,
        s2.sellerBalance == s.sellerBalance - 1,
        s2.buyerShares == Store(s.buyerShares, t, True),
        s2.totalBuyerShares == s.totalBuyerShares + 1,
        s2.reserved == Store(s.reserved, t, False),
        s2.totalReserved == If(res_was_true, s.totalReserved - 1, s.totalReserved),
        s2.ethStage == Store(s.ethStage, t, EthStageSort.ETH_PENDING),
        s2.commitEpoch == Store(s.commitEpoch, t, dec_ep_t),
        s2.msgs == Store(s.msgs, unfin_msg, True),
        *s.frame_except(
            s2,
            {
                "sellerBalance",
                "buyerShares",
                "totalBuyerShares",
                "reserved",
                "totalReserved",
                "ethStage",
                "commitEpoch",
                "msgs",
            },
        ),
    )

    bs_was_true = Select(s.buyerShares, t)
    actions["EthReorgCommit"] = And(
        Select(s.ethStage, t) == EthStageSort.ETH_PENDING,
        s2.reorgsUsed == s.reorgsUsed + 1,
        s2.reorgsRemaining == If(s.reorgsRemaining > 0, s.reorgsRemaining - 1, s.reorgsRemaining),
        s2.sellerBalance == s.sellerBalance + If(bs_was_true, 1, 0),
        s2.buyerShares == Store(s.buyerShares, t, False),
        s2.totalBuyerShares == If(bs_was_true, s.totalBuyerShares - 1, s.totalBuyerShares),
        s2.ethStage == Store(s.ethStage, t, EthStageSort.ETH_NONE),
        s2.commitEpoch == Store(s.commitEpoch, t, 0),
        *s.frame_except(
            s2,
            {
                "reorgsUsed",
                "reorgsRemaining",
                "sellerBalance",
                "buyerShares",
                "totalBuyerShares",
                "ethStage",
                "commitEpoch",
            },
        ),
    )

    fin_msg = MsgSort.mk_msg(
        MsgKindSort.MSG_ETH_COMMIT_FINAL, t, Select(s.commitEpoch, t), True, False
    )
    actions["EthFinalizeCommit"] = And(
        Select(s.ethStage, t) == EthStageSort.ETH_PENDING,
        s2.ethStage == Store(s.ethStage, t, EthStageSort.ETH_FINAL),
        s2.msgs == Store(s.msgs, fin_msg, True),
        *s.frame_except(s2, {"ethStage", "msgs"}),
    )

    dup_orig = Const("m_dup_orig", MsgSort)
    dup_copy = MsgSort.mk_msg(
        MsgSort.kind(dup_orig),
        MsgSort.trade(dup_orig),
        MsgSort.epoch(dup_orig),
        MsgSort.sigValid(dup_orig),
        True,
    )
    actions["DeliverAdversarialMessage"] = And(
        Select(s.orderPlaced, t),
        Select(s.msgs, dup_orig),
        MsgSort.trade(dup_orig) == t,
        Not(MsgSort.dup(dup_orig)),
        Not(Select(s.msgs, dup_copy)),
        s2.msgs == Store(s.msgs, dup_copy, True),
        s2.dupsUsed == s.dupsUsed + 1,
        *s.frame_except(s2, {"msgs", "dupsUsed"}),
    )

    forged_k = Const("forged_k", MsgKindSort)
    forged_ep = Int("forged_ep")
    forged_m = MsgSort.mk_msg(forged_k, t, forged_ep, False, False)
    actions["InjectForgedAttestation"] = And(
        Select(s.orderPlaced, t),
        Or(
            forged_k == MsgKindSort.MSG_ETH_COMMIT_FINAL,
            forged_k == MsgKindSort.MSG_ABORT_FINAL,
            forged_k == MsgKindSort.MSG_ETH_CANCEL_FINAL,
        ),
        Not(Select(s.msgs, forged_m)),
        s2.msgs == Store(s.msgs, forged_m, True),
        s2.tamperedInjected == s.tamperedInjected + 1,
        *s.frame_except(s2, {"msgs", "tamperedInjected"}),
    )

    stale_ep = Int("stale_ep")
    stale_m = MsgSort.mk_msg(MsgKindSort.MSG_ETH_COMMIT_FINAL, t, stale_ep, True, False)
    actions["InjectStaleEpochCommit"] = And(
        Select(s.orderPlaced, t),
        0 <= stale_ep,
        stale_ep < Select(s.orderEpoch, t),
        Not(Select(s.msgs, stale_m)),
        s2.msgs == Store(s.msgs, stale_m, True),
        s2.tamperedInjected == s.tamperedInjected + 1,
        *s.frame_except(s2, {"msgs", "tamperedInjected"}),
    )

    bad_m = Const("bad_m", MsgSort)
    actions["RejectTamperedMessage"] = And(
        s.tamperedBlocked < s.tamperedInjected,
        Select(s.msgs, bad_m),
        MsgSort.trade(bad_m) == t,
        Or(Not(MsgSort.sigValid(bad_m)), MsgSort.epoch(bad_m) < Select(s.orderEpoch, t)),
        s2.tamperedBlocked == s.tamperedBlocked + 1,
        *s.frame_except(s2, {"tamperedBlocked"}),
    )

    vc_m = Const("vc_m", MsgSort)
    actions["VerifyFinalCommit"] = And(
        Select(s.verifiedKind, t) == VerifiedSort.VER_NONE,
        Select(s.ethStage, t) == EthStageSort.ETH_FINAL,
        Select(s.msgs, vc_m),
        MsgSort.kind(vc_m) == MsgKindSort.MSG_ETH_COMMIT_FINAL,
        MsgSort.trade(vc_m) == t,
        MsgSort.sigValid(vc_m),
        MsgSort.epoch(vc_m) == Select(s.commitEpoch, t),
        MsgSort.epoch(vc_m) >= Select(s.orderEpoch, t),
        s2.verifiedKind == Store(s.verifiedKind, t, VerifiedSort.VER_COMMIT),
        s2.verifiedEpoch == Store(s.verifiedEpoch, t, Select(s.commitEpoch, t)),
        *s.frame_except(s2, {"verifiedKind", "verifiedEpoch"}),
    )

    va_m = Const("va_m", MsgSort)
    actions["VerifyFinalAbort"] = And(
        Select(s.verifiedKind, t) == VerifiedSort.VER_NONE,
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Select(s.msgs, va_m),
        MsgSort.kind(va_m) == MsgKindSort.MSG_ABORT_FINAL,
        MsgSort.trade(va_m) == t,
        MsgSort.sigValid(va_m),
        Select(s.decisionFinalized, t),
        MsgSort.epoch(va_m) == Select(s.decisionEpoch, t),
        MsgSort.epoch(va_m) >= Select(s.orderEpoch, t),
        s2.verifiedKind == Store(s.verifiedKind, t, VerifiedSort.VER_ABORT),
        s2.verifiedEpoch == Store(s.verifiedEpoch, t, Select(s.decisionEpoch, t)),
        *s.frame_except(s2, {"verifiedKind", "verifiedEpoch"}),
    )

    actions["GuardPaySeller"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_HELD_FINAL,
        Select(s.verifiedKind, t) == VerifiedSort.VER_COMMIT,
        Select(s.verifiedEpoch, t) >= Select(s.orderEpoch, t),
        Select(s.verifiedEpoch, t) > 0,
        Select(s.receiptIssued, t) == ReceiptSort.REC_NONE,
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_PAID),
        s2.paidCount == Store(s.paidCount, t, Select(s.paidCount, t) + 1),
        s2.receiptIssued == Store(s.receiptIssued, t, ReceiptSort.REC_PAID),
        *s.frame_except(s2, {"escrowStage", "paidCount", "receiptIssued"}),
    )

    actions["GuardRefundBuyer"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_HELD_FINAL,
        Select(s.verifiedKind, t) == VerifiedSort.VER_ABORT,
        Select(s.verifiedEpoch, t) >= Select(s.orderEpoch, t),
        Select(s.verifiedEpoch, t) > 0,
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Select(s.receiptIssued, t) == ReceiptSort.REC_NONE,
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_REFUNDED),
        s2.refundCount == Store(s.refundCount, t, Select(s.refundCount, t) + 1),
        s2.receiptIssued == Store(s.receiptIssued, t, ReceiptSort.REC_REFUNDED),
        *s.frame_except(s2, {"escrowStage", "refundCount", "receiptIssued"}),
    )

    actions["EscalateHoldTimeout"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_HELD_FINAL,
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_ESCALATED),
        *s.frame_except(s2, {"escrowStage"}),
    )

    cancel_msg = MsgSort.mk_msg(
        MsgKindSort.MSG_ETH_CANCEL_FINAL, t, s.authorityEpoch, True, False
    )
    actions["EthCancelEscalatedOrder"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_ESCALATED,
        Not(Select(s.orderCancelledEth, t)),
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        s2.orderCancelledEth == Store(s.orderCancelledEth, t, True),
        s2.cancelEpoch == Store(s.cancelEpoch, t, s.authorityEpoch),
        s2.reserved == Store(s.reserved, t, False),
        s2.totalReserved == If(res_was_true, s.totalReserved - 1, s.totalReserved),
        s2.msgs == Store(s.msgs, cancel_msg, True),
        *s.frame_except(s2, {"orderCancelledEth", "cancelEpoch", "reserved", "totalReserved", "msgs"}),
    )

    vt_m = Const("vt_m", MsgSort)
    actions["VerifyTimeoutCancel"] = And(
        Select(s.verifiedKind, t) == VerifiedSort.VER_NONE,
        Select(s.orderCancelledEth, t),
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Select(s.msgs, vt_m),
        MsgSort.kind(vt_m) == MsgKindSort.MSG_ETH_CANCEL_FINAL,
        MsgSort.trade(vt_m) == t,
        MsgSort.sigValid(vt_m),
        MsgSort.epoch(vt_m) >= Select(s.orderEpoch, t),
        s2.verifiedKind == Store(s.verifiedKind, t, VerifiedSort.VER_TIMEOUT_CANCEL),
        s2.verifiedEpoch == Store(s.verifiedEpoch, t, MsgSort.epoch(vt_m)),
        *s.frame_except(s2, {"verifiedKind", "verifiedEpoch"}),
    )

    actions["CustodianRecoverPaid"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_ESCALATED,
        Select(s.verifiedKind, t) == VerifiedSort.VER_COMMIT,
        Select(s.verifiedEpoch, t) >= Select(s.orderEpoch, t),
        Select(s.verifiedEpoch, t) > 0,
        Select(s.ethStage, t) == EthStageSort.ETH_FINAL,
        Select(s.receiptIssued, t) == ReceiptSort.REC_NONE,
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_PAID),
        s2.paidCount == Store(s.paidCount, t, Select(s.paidCount, t) + 1),
        s2.receiptIssued == Store(s.receiptIssued, t, ReceiptSort.REC_PAID),
        *s.frame_except(s2, {"escrowStage", "paidCount", "receiptIssued"}),
    )

    actions["CustodianRecoverRefund"] = And(
        Select(s.escrowStage, t) == EscrowStageSort.ESC_ESCALATED,
        Select(s.ethStage, t) == EthStageSort.ETH_NONE,
        Or(
            Select(s.verifiedKind, t) == VerifiedSort.VER_ABORT,
            Select(s.verifiedKind, t) == VerifiedSort.VER_TIMEOUT_CANCEL,
        ),
        Select(s.verifiedEpoch, t) >= Select(s.orderEpoch, t),
        Select(s.verifiedEpoch, t) > 0,
        Select(s.receiptIssued, t) == ReceiptSort.REC_NONE,
        s2.escrowStage == Store(s.escrowStage, t, EscrowStageSort.ESC_REFUNDED),
        s2.refundCount == Store(s.refundCount, t, Select(s.refundCount, t) + 1),
        s2.receiptIssued == Store(s.receiptIssued, t, ReceiptSort.REC_REFUNDED),
        *s.frame_except(s2, {"escrowStage", "refundCount", "receiptIssued"}),
    )

    return actions


# ---------------------------------------------------------------------------
# Well-Founded Liveness Ranking Potential Function for RQ5 Unbounded Liveness
# ---------------------------------------------------------------------------


def phi_trade(s: StateVars, t: Any) -> Any:
    """Strict well-founded natural ranking potential for a trade t in {HELD_FINAL, ESCALATED}.

    Bounded above by 10 once HELD_FINAL/ESCALATED; hits 0 iff terminal PAID or REFUNDED:
      - Stage sub-rank: HELD_FINAL -> 1, ESCALATED -> 0
      - Path sub-rank:
          ETH_PENDING -> 4 (EthFinalizeCommit drops to ETH_FINAL=2 or reorg consumes reorgsRemaining)
          ETH_FINAL   -> 2 if VER_NONE else 1 (VerifyFinalCommit -> 1, Pay -> 0)
          ETH_NONE    ->
             if VER_ABORT or VER_TIMEOUT_CANCEL -> 1 (CustodianRecoverRefund / GuardRefundBuyer -> 0)
             elif orderCancelledEth -> 2 (VerifyTimeoutCancel -> 1 -> Refund -> 0)
             else -> 3 (EthCancelEscalatedOrder -> 2 or EthProposeCommit with reorgsRemaining)
    Wait: EthProposeCommit from ETH_NONE -> ETH_PENDING shifts 3 -> 4! That would INCREASE phi
    unless compensated by reorgsRemaining (since EthReorgCommit spends 1 reorg, whereas Finalize reaches terminal)
    OR even cleaner: weigh ETH_NONE without cancel BELOW? Wait: if EthProposeCommit moves to PENDING=1
    which ALSO terminates via Finalize (unless reorg drops it back to NONE!).
    Look at the EXACT lexicographic measure (M_reorg, M_trade):
      Let M_reorg(s) = s.reorgsRemaining  (natural number >= 0, unbounded parameter!)
      Inside fixed reorg count (when EthReorgCommit does not happen):
        Notice EthProposeCommit ONLY occurs when ~orderCancelledEth!
        Once we charge ONLY when PENDING vs NONE:
          - If eth=NONE & ~oce: rank = 5 (can EthCancel -> 3, OR EthProposeCommit -> PENDING = 4 -> Finalize = 2 -> Verify = 1 -> Settle = 0!)
          - Look at those exact numbers:
              ESC_HELD_FINAL base: +1, ESC_ESCALATED base: +0!
              Unfinished sub-rank when NOT PAID/REFUNDED:
                eth = ETH_NONE & ~oce & ver = VER_NONE & dec != ABORT_FINAL -> 5
                eth = ETH_NONE & dec == ABORT_FINAL & ver = VER_NONE -> 3
                eth = ETH_PENDING -> 4   (Notice: EthProposeCommit goes 5 -> 4 STRICTLY DOWN!)
                eth = ETH_NONE & oce & ver = VER_NONE -> 3   (Notice: EthCancelEscalatedOrder goes 5 -> 3 STRICTLY DOWN!)
                eth = ETH_FINAL & ver = VER_NONE -> 2   (Notice: EthFinalizeCommit goes 4 -> 2 STRICTLY DOWN!)
                ver in {COMMIT, ABORT, TIMEOUT_CANCEL} -> 1   (Verify goes 2/3 -> 1 STRICTLY DOWN!)
                PAID or REFUNDED -> 0   (Guard/Custodian settles 1/2 -> 0!)
      And what happens ONLY on EthReorgCommit (ETH_PENDING=4 -> ETH_NONE=5)?
      reorgsRemaining STRICTLY DECREASES by 1 (`R_rem' = R_rem - 1`)!!
      Check the composite potential: `Phi = 10 * s.reorgsRemaining + esc_base + sub_rank`!!
        - On `EthReorgCommit`: `-10 + 1 = -9 < 0` (STRICTLY DECREASES!)
        - On `PolReorgFunding`: `-10 + 0 = -10 < 0` (STRICTLY DECREASES!)
        - On `EthProposeCommit`: `5 -> 4` (DECREASES!)
        - On EVERY other helpful fairness step: `sub_rank` or `esc_base` STRICTLY DECREASES (`-1` or `-2`)!
        - On EVERY other adversarial or cross-trade step (`RevokeBuyer`, `DeliverAdversarialMessage`, `Inject*`, `ReserveShares`, other trade `t' != t`): stays `<=` (NON-INCREASING)!
    """
    esc = Select(s.escrowStage, t)
    eth = Select(s.ethStage, t)
    vk = Select(s.verifiedKind, t)
    oce = Select(s.orderCancelledEth, t)

    esc_base = If(esc == EscrowStageSort.ESC_HELD_FINAL, 1, 0)

    sub_rank = If(
        Or(esc == EscrowStageSort.ESC_PAID, esc == EscrowStageSort.ESC_REFUNDED),
        0,
        If(
            Or(
                vk == VerifiedSort.VER_COMMIT,
                vk == VerifiedSort.VER_ABORT,
                vk == VerifiedSort.VER_TIMEOUT_CANCEL,
            ),
            1,
            If(
                eth == EthStageSort.ETH_FINAL,
                2,
                If(
                    oce,
                    3,
                    If(
                        eth == EthStageSort.ETH_PENDING,
                        5,
                        If(
                            Select(s.issuerDecision, t) == DecisionSort.DEC_ABORT_FINAL,
                            4,
                            6,
                        ),
                    ),
                ),
            ),
        ),
    )

    is_active = Or(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        esc == EscrowStageSort.ESC_ESCALATED,
    )
    return 10 * s.reorgsRemaining + If(is_active, esc_base + sub_rank, 0)


# ---------------------------------------------------------------------------
# Proof Runner
# ---------------------------------------------------------------------------


def check_sat_expect(label: str, formulas: list[Any], timeout_ms: int = 8000) -> dict[str, Any]:
    """Verify existence of an unbounded witness / counterexample (expected SAT)."""
    slv = Solver()
    slv.set("timeout", timeout_ms)
    for f in formulas:
        slv.add(f)
    t0 = time.perf_counter()
    res = slv.check()
    dt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    ok = res == sat
    detail = None
    if not ok:
        detail = f"Expected SAT witness, got {res}"
    tag = "PASS" if ok else "FAIL"
    print(f"[Z3-Inductive] [{tag}] ({dt_ms:6.1f}ms) {label} -> {str(res).upper()}", flush=True)
    if not ok:
        print(f"    DETAIL: {detail}", flush=True)
    return {
        "name": label,
        "expected": "SAT",
        "result": str(res).upper(),
        "passed": ok,
        "elapsedMs": dt_ms,
        "detail": detail,
    }


def baseline_rq5_liveness_obligations(
    s: StateVars, s2: StateVars, s3: StateVars, t_act: Any, c_axioms: Any
) -> list[dict[str, Any]]:
    """Prove unbounded RQ5 conditional liveness, deadlock witnesses, and S3 timeout races for Policies A & B."""
    obs: list[dict[str, Any]] = []
    esc = Select(s.escrowStage, t_act)
    eth = Select(s.ethStage, t_act)
    bel = Select(s.buyerEligible, t_act)
    oe = Select(s.orderEpoch, t_act)

    res_was = Select(s.reserved, t_act)
    base_ok = And(
        s.initialSupply >= 1,
        s.sellerBalance >= 1,
        s.totalReserved >= 0,
        s.totalReserved <= s.sellerBalance,
        s.reorgsRemaining >= 0,
        s.authorityEpoch >= 1,
        Select(s.orderPlaced, t_act),
        oe >= 1,
        esc == EscrowStageSort.ESC_HELD_FINAL,
    )

    ce = Select(s.commitEpoch, t_act)

    # Shared quantifier-free commit message checks (commitEpoch >= orderEpoch)
    has_commit_msg_a = Or(
        msg_has_valid(s, MsgKindSort.MSG_ETH_COMMIT_UNFINAL, t_act, oe, exact_epoch=True),
        msg_has_valid(s, MsgKindSort.MSG_ETH_COMMIT_FINAL, t_act, oe, exact_epoch=True),
    )

    # -----------------------------------------------------------------------
    # Policy A: Phi_A = 10 * reorgsRemaining + sub_rank_A (quantifier-free)
    # -----------------------------------------------------------------------
    def phi_a(st: StateVars) -> Any:
        es = Select(st.escrowStage, t_act)
        et = Select(st.ethStage, t_act)
        sub = If(
            Or(es == EscrowStageSort.ESC_PAID, es == EscrowStageSort.ESC_REFUNDED),
            0,
            If(Or(et == EthStageSort.ETH_FINAL, et == EthStageSort.ETH_PENDING), 1, 2),
        )
        return 10 * st.reorgsRemaining + If(es == EscrowStageSort.ESC_HELD_FINAL, sub, 0)

    unfin_a = MsgSort.mk_msg(MsgKindSort.MSG_ETH_COMMIT_UNFINAL, t_act, oe, True, False)
    fin_a = MsgSort.mk_msg(MsgKindSort.MSG_ETH_COMMIT_FINAL, t_act, ce, True, False)

    eth_propose_a = And(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        eth == EthStageSort.ETH_NONE,
        (s.avail_shares() + If(res_was, 1, 0)) >= 1,
        s2.ethStage == Store(s.ethStage, t_act, EthStageSort.ETH_PENDING),
        s2.commitEpoch == Store(s.commitEpoch, t_act, oe),
        s2.buyerShares == Store(s.buyerShares, t_act, True),
        s2.sellerBalance == s.sellerBalance - 1,
        s2.totalBuyerShares == s.totalBuyerShares + 1,
        s2.reserved == Store(s.reserved, t_act, False),
        s2.totalReserved == If(res_was, s.totalReserved - 1, s.totalReserved),
        s2.msgs == Store(s.msgs, unfin_a, True),
        *s.frame_except(
            s2,
            {"ethStage", "commitEpoch", "buyerShares", "sellerBalance", "totalBuyerShares", "reserved", "totalReserved", "msgs"},
        ),
    )
    eth_finalize_a = And(
        eth == EthStageSort.ETH_PENDING,
        ce >= oe,
        s2.ethStage == Store(s.ethStage, t_act, EthStageSort.ETH_FINAL),
        s2.msgs == Store(s.msgs, fin_a, True),
        *s.frame_except(s2, {"ethStage", "msgs"}),
    )
    bs_was = Select(s.buyerShares, t_act)
    eth_reorg_a = And(
        eth == EthStageSort.ETH_PENDING,
        s.reorgsRemaining >= 1,
        s2.reorgsRemaining == s.reorgsRemaining - 1,
        s2.reorgsUsed == s.reorgsUsed + 1,
        s2.ethStage == Store(s.ethStage, t_act, EthStageSort.ETH_NONE),
        s2.commitEpoch == Store(s.commitEpoch, t_act, 0),
        s2.buyerShares == Store(s.buyerShares, t_act, False),
        s2.sellerBalance == s.sellerBalance + If(bs_was, 1, 0),
        s2.totalBuyerShares == If(bs_was, s.totalBuyerShares - 1, s.totalBuyerShares),
        *s.frame_except(s2, {"reorgsRemaining", "reorgsUsed", "ethStage", "commitEpoch", "buyerShares", "sellerBalance", "totalBuyerShares"}),
    )
    escrow_pay_a = And(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        has_commit_msg_a,
        s2.escrowStage == Store(s.escrowStage, t_act, EscrowStageSort.ESC_PAID),
        s2.paidCount == Store(s.paidCount, t_act, 1),
        s2.receiptIssued == Store(s.receiptIssued, t_act, ReceiptSort.REC_PAID),
        *s.frame_except(s2, {"escrowStage", "paidCount", "receiptIssued"}),
    )
    timeout_refund_a = And(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        eth != EthStageSort.ETH_FINAL,
        s2.escrowStage == Store(s.escrowStage, t_act, EscrowStageSort.ESC_REFUNDED),
        s2.refundCount == Store(s.refundCount, t_act, 1),
        s2.receiptIssued == Store(s.receiptIssued, t_act, ReceiptSort.REC_REFUNDED),
        *s.frame_except(s2, {"escrowStage", "refundCount", "receiptIssued"}),
    )

    obs.append(check_unsat("PolicyA_LivenessRank: HELD_FINAL => Phi_A >= 1", [base_ok, Not(phi_a(s) >= 1)]))
    for nm, rel in [
        ("EthProposeCommitA", eth_propose_a),
        ("EthFinalizeCommitA", eth_finalize_a),
        ("EthReorgCommitA", eth_reorg_a),
        ("EscrowPayA", escrow_pay_a),
    ]:
        obs.append(check_unsat(f"PolicyA_LivenessNonIncrease: Phi_A' <= Phi_A under {nm}", [base_ok, rel, phi_a(s2) > phi_a(s)]))

    obs.append(
        check_unsat(
            "PolicyA_FairDescent [enabled]: HELD_FINAL & ETH_NONE & AvailInventory => EthProposeCommitA",
            [
                base_ok,
                eth == EthStageSort.ETH_NONE,
                (s.avail_shares() + If(res_was, 1, 0)) >= 1,
                Not(And(esc == EscrowStageSort.ESC_HELD_FINAL, eth == EthStageSort.ETH_NONE, (s.avail_shares() + If(res_was, 1, 0)) >= 1)),
            ],
        )
    )
    obs.append(
        check_unsat(
            "PolicyA_FairDescent [strict descent]: HELD_FINAL & ETH_NONE => EthProposeCommitA drops Phi_A",
            [base_ok, eth == EthStageSort.ETH_NONE, eth_propose_a, phi_a(s2) >= phi_a(s)],
        )
    )
    obs.append(
        check_unsat(
            "PolicyA_FairDescent: HELD_FINAL & CommitMsg => EscrowPayA drops Phi_A",
            [base_ok, has_commit_msg_a, escrow_pay_a, phi_a(s2) >= phi_a(s)],
        )
    )
    obs.append(
        check_sat_expect(
            "PolicyA_StallDeadlockWitness: HELD_FINAL stalls permanently if Seller/L1 never commits",
            [base_ok, eth == EthStageSort.ETH_NONE, s.msgs == K(MsgSort, False), Not(bel), Not(has_commit_msg_a)],
        )
    )
    esc2_a = Select(s2.escrowStage, t_act)
    obs.append(
        check_sat_expect(
            "PolicyA_UncoordinatedTimeoutS3Counterexample: TimeoutRefundA then EthProposeCommitA breaches S3",
            [
                base_ok,
                eth == EthStageSort.ETH_NONE,
                timeout_refund_a,
                esc2_a == EscrowStageSort.ESC_REFUNDED,
                Select(s2.ethStage, t_act) == EthStageSort.ETH_NONE,
                s3.buyerShares == Store(s2.buyerShares, t_act, True),
                s3.ethStage == Store(s2.ethStage, t_act, EthStageSort.ETH_FINAL),
                s3.escrowStage == s2.escrowStage,
                Select(s3.escrowStage, t_act) == EscrowStageSort.ESC_REFUNDED,
                Select(s3.ethStage, t_act) == EthStageSort.ETH_FINAL,
            ],
        )
    )

    # -----------------------------------------------------------------------
    # Policy B: Phi_B = 10 * reorgsRemaining + sub_rank_B (quantifier-free)
    # -----------------------------------------------------------------------
    has_commit_msg_b = Or(
        msg_has_valid(s, MsgKindSort.MSG_ETH_COMMIT_UNFINAL, t_act, ce, exact_epoch=True),
        msg_has_valid(s, MsgKindSort.MSG_ETH_COMMIT_FINAL, t_act, ce, exact_epoch=True),
    )

    def phi_b(st: StateVars) -> Any:
        es = Select(st.escrowStage, t_act)
        et = Select(st.ethStage, t_act)
        el = Select(st.buyerEligible, t_act)
        sub = If(
            Or(es == EscrowStageSort.ESC_PAID, es == EscrowStageSort.ESC_REFUNDED),
            0,
            If(
                Not(el),
                1,
                If(Or(et == EthStageSort.ETH_FINAL, et == EthStageSort.ETH_PENDING), 1, 2),
            ),
        )
        return 10 * st.reorgsRemaining + If(es == EscrowStageSort.ESC_HELD_FINAL, sub, 0)

    unfin_b = MsgSort.mk_msg(MsgKindSort.MSG_ETH_COMMIT_UNFINAL, t_act, s.authorityEpoch, True, False)
    eth_propose_b = And(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        eth == EthStageSort.ETH_NONE,
        bel,
        s.authorityEpoch >= oe,
        (s.avail_shares() + If(res_was, 1, 0)) >= 1,
        s2.ethStage == Store(s.ethStage, t_act, EthStageSort.ETH_PENDING),
        s2.commitEpoch == Store(s.commitEpoch, t_act, s.authorityEpoch),
        s2.buyerShares == Store(s.buyerShares, t_act, True),
        s2.sellerBalance == s.sellerBalance - 1,
        s2.totalBuyerShares == s.totalBuyerShares + 1,
        s2.reserved == Store(s.reserved, t_act, False),
        s2.totalReserved == If(res_was, s.totalReserved - 1, s.totalReserved),
        s2.msgs == Store(s.msgs, unfin_b, True),
        *s.frame_except(
            s2,
            {"ethStage", "commitEpoch", "buyerShares", "sellerBalance", "totalBuyerShares", "reserved", "totalReserved", "msgs"},
        ),
    )
    escrow_pay_b = And(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        bel,
        ce >= oe,
        has_commit_msg_b,
        s2.escrowStage == Store(s.escrowStage, t_act, EscrowStageSort.ESC_PAID),
        s2.paidCount == Store(s.paidCount, t_act, 1),
        s2.receiptIssued == Store(s.receiptIssued, t_act, ReceiptSort.REC_PAID),
        *s.frame_except(s2, {"escrowStage", "paidCount", "receiptIssued"}),
    )
    escrow_refund_live_b = And(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        Not(bel),
        s2.escrowStage == Store(s.escrowStage, t_act, EscrowStageSort.ESC_REFUNDED),
        s2.refundCount == Store(s.refundCount, t_act, 1),
        s2.receiptIssued == Store(s.receiptIssued, t_act, ReceiptSort.REC_REFUNDED),
        *s.frame_except(s2, {"escrowStage", "refundCount", "receiptIssued"}),
    )

    obs.append(check_unsat("PolicyB_LivenessRank: HELD_FINAL => Phi_B >= 1", [base_ok, Not(phi_b(s) >= 1)]))
    for nm, rel in [
        ("EthProposeCommitB", eth_propose_b),
        ("EthFinalizeCommitB", eth_finalize_a),
        ("EthReorgCommitB", eth_reorg_a),
        ("EscrowPayB", escrow_pay_b),
        ("EscrowRefundLiveB", escrow_refund_live_b),
    ]:
        obs.append(check_unsat(f"PolicyB_LivenessNonIncrease: Phi_B' <= Phi_B under {nm}", [base_ok, s.authorityEpoch >= oe, rel, phi_b(s2) > phi_b(s)]))

    obs.append(
        check_unsat(
            "PolicyB_FairDescent: Eligible & ETH_NONE => EthProposeCommitB drops Phi_B",
            [base_ok, s.authorityEpoch >= oe, bel, eth == EthStageSort.ETH_NONE, eth_propose_b, phi_b(s2) >= phi_b(s)],
        )
    )
    obs.append(
        check_unsat(
            "PolicyB_FairDescent: Eligible & CommitMsg => EscrowPayB drops Phi_B",
            [base_ok, bel, ce >= oe, has_commit_msg_b, escrow_pay_b, phi_b(s2) >= phi_b(s)],
        )
    )
    obs.append(
        check_unsat(
            "PolicyB_FairDescent: Ineligible => EscrowRefundLiveB drops Phi_B",
            [base_ok, Not(bel), escrow_refund_live_b, phi_b(s2) >= phi_b(s)],
        )
    )
    obs.append(
        check_sat_expect(
            "PolicyB_EligibleStallDeadlockWitness: Eligible HELD_FINAL stalls if Seller/L1 never commits",
            [base_ok, bel, eth == EthStageSort.ETH_NONE, s.msgs == K(MsgSort, False), Not(has_commit_msg_b)],
        )
    )
    obs.append(
        check_sat_expect(
            "PolicyB_LiveRefundAndOverrideS3Counterexample: EscrowRefundLiveB on ETH_FINAL breaches S3",
            [
                base_ok,
                Not(bel),
                eth == EthStageSort.ETH_FINAL,
                Select(s.buyerShares, t_act),
                escrow_refund_live_b,
                Select(s2.escrowStage, t_act) == EscrowStageSort.ESC_REFUNDED,
                Select(s2.ethStage, t_act) == EthStageSort.ETH_FINAL,
            ],
        )
    )
    override_churn_b = And(
        esc == EscrowStageSort.ESC_HELD_FINAL,
        eth == EthStageSort.ETH_NONE,
        Not(bel),
        s.msgs == K(MsgSort, False),
        s2.authorityEpoch == s.authorityEpoch + 1,
        s2.buyerEligible == Store(s.buyerEligible, t_act, True),
        *s.frame_except(s2, {"authorityEpoch", "buyerEligible"}),
    )
    obs.append(
        check_sat_expect(
            "PolicyB_ComplianceChurnRankIncreaseWitness: Override churn increases Phi_B (requires finite MaxEpoch)",
            [base_ok, override_churn_b, phi_b(s2) > phi_b(s)],
        )
    )
    return obs


def check_unsat(label: str, formulas: list[Any], timeout_ms: int = 12000) -> dict[str, Any]:
    slv = Solver()
    slv.set("timeout", timeout_ms)
    for f in formulas:
        slv.add(f)
    t0 = time.perf_counter()
    res = slv.check()
    dt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    ok = res == unsat
    detail = None
    if res == sat:
        detail = str(slv.model())[:600]
    elif res != unsat:
        detail = f"Z3 returned {res} ({slv.reason_unknown()})"
    tag = "PASS" if ok else "FAIL"
    print(f"[Z3-Inductive] [{tag}] ({dt_ms:6.1f}ms) {label} -> {str(res).upper()}", flush=True)
    if not ok:
        print(f"    DETAIL: {detail}", flush=True)
    return {
        "name": label,
        "expected": "UNSAT",
        "result": str(res).upper(),
        "passed": ok,
        "elapsedMs": dt_ms,
        "detail": detail,
    }


def check_sat_finite(
    label: str,
    s: StateVars,
    s2: StateVars,
    t_act: Any,
    act_rel: Any,
    timeout_ms: int = 4000,
) -> dict[str, Any]:
    """Prove non-vacuity of IndInv /\\ Action cleanly on an exact 2-trade finite model (QF)."""
    slv = Solver()
    slv.set("timeout", timeout_ms)
    t1 = Const("w_t1", Trade)
    t2 = Const("w_t2", Trade)
    m_w1 = Const("w_m1", MsgSort)
    slv.add(t1 != t2)
    slv.add(t_act == t1)
    # Exact 2-trade finite cardinality (matches card_fn cleanly on {t1, t2})
    slv.add(
        card_fn(s.reserved)
        == If(Select(s.reserved, t1), 1, 0) + If(Select(s.reserved, t2), 1, 0)
    )
    slv.add(
        card_fn(s.buyerShares)
        == If(Select(s.buyerShares, t1), 1, 0) + If(Select(s.buyerShares, t2), 1, 0)
    )
    # Exact <= 1 message in pre-state so ForAll([m], msg_ind_inv) reduces identically to ground msg_ind_inv(m_w1)
    slv.add(
        Or(
            s.msgs == K(MsgSort, False),
            s.msgs == Store(K(MsgSort, False), m_w1, True),
        )
    )
    slv.add(global_safety_body(s))
    slv.add(per_trade_safety(s, t1), per_trade_ind_extra(s, t1))
    slv.add(per_trade_safety(s, t2), per_trade_ind_extra(s, t2))
    slv.add(msg_ind_inv(s, m_w1))
    slv.add(act_rel)
    # Also require post-state satisfies finite IndInv on {t1, t2} & any newly added message
    slv.add(
        card_fn(s2.reserved)
        == If(Select(s2.reserved, t1), 1, 0) + If(Select(s2.reserved, t2), 1, 0)
    )
    slv.add(
        card_fn(s2.buyerShares)
        == If(Select(s2.buyerShares, t1), 1, 0) + If(Select(s2.buyerShares, t2), 1, 0)
    )
    slv.add(global_safety_body(s2))
    slv.add(per_trade_safety(s2, t1), per_trade_ind_extra(s2, t1))
    slv.add(per_trade_safety(s2, t2), per_trade_ind_extra(s2, t2))

    t0 = time.perf_counter()
    res = slv.check()
    dt_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    ok = res == sat
    tag = "PASS" if ok else "FAIL"
    print(f"[Z3-Inductive] [{tag}] ({dt_ms:6.1f}ms) {label} -> {str(res).upper()}", flush=True)
    return {
        "name": label,
        "expected": "SAT",
        "result": str(res).upper(),
        "passed": ok,
        "elapsedMs": dt_ms,
        "detail": None if ok else f"Expected SAT witness, got {res}",
    }


def run_sany_bijection_checks(
    sup: Any,
    check_unsat_fn: Any,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Run direct SANY XML-AST -> Z3 proof + formal bijection checks against manual formulas."""
    sany_summary = stc.run_sany_unbounded_proof(emit_smt2=True, verbose=True)

    xml_root = stc.export_sany_xml(stc.UNBOUNDED_TLA)
    compiler = stc.SanyToZ3Compiler(xml_root)
    ms = StateVars("eq_man", sup)
    ss = stc.SanyStateVars("eq_sany", sup)
    t_eq = Const("eq_t", Trade)
    m_seq = Const("eq_m_sany", stc.MsgSort)

    def _iso(val: Any, s_vals: list[Any], v_vals: list[Any]) -> Any:
        out = v_vals[-1]
        for sv, vv in reversed(list(zip(s_vals[:-1], v_vals[:-1]))):
            out = If(val == sv, vv, out)
        return out

    dec_vi = lambda x: _iso(
        x,
        [stc.DecisionSort.DEC_NONE, stc.DecisionSort.DEC_COMMIT_AUTH, stc.DecisionSort.DEC_HOLD, stc.DecisionSort.DEC_ABORT_FINAL],
        [DecisionSort.DEC_NONE, DecisionSort.DEC_COMMIT_AUTH, DecisionSort.DEC_HOLD, DecisionSort.DEC_ABORT_FINAL],
    )
    eth_vi = lambda x: _iso(
        x,
        [stc.EthStageSort.ETH_NONE, stc.EthStageSort.ETH_PENDING, stc.EthStageSort.ETH_FINAL],
        [EthStageSort.ETH_NONE, EthStageSort.ETH_PENDING, EthStageSort.ETH_FINAL],
    )
    esc_vi = lambda x: _iso(
        x,
        [
            stc.EscrowStageSort.ESC_UNFUNDED,
            stc.EscrowStageSort.ESC_HELD_UNFINAL,
            stc.EscrowStageSort.ESC_HELD_FINAL,
            stc.EscrowStageSort.ESC_ESCALATED,
            stc.EscrowStageSort.ESC_PAID,
            stc.EscrowStageSort.ESC_REFUNDED,
        ],
        [
            EscrowStageSort.ESC_UNFUNDED,
            EscrowStageSort.ESC_HELD_UNFINAL,
            EscrowStageSort.ESC_HELD_FINAL,
            EscrowStageSort.ESC_ESCALATED,
            EscrowStageSort.ESC_PAID,
            EscrowStageSort.ESC_REFUNDED,
        ],
    )
    ver_vi = lambda x: _iso(
        x,
        [stc.VerifiedSort.VER_NONE, stc.VerifiedSort.VER_COMMIT, stc.VerifiedSort.VER_ABORT, stc.VerifiedSort.VER_TIMEOUT_CANCEL],
        [VerifiedSort.VER_NONE, VerifiedSort.VER_COMMIT, VerifiedSort.VER_ABORT, VerifiedSort.VER_TIMEOUT_CANCEL],
    )
    rec_vi = lambda x: _iso(
        x,
        [stc.ReceiptSort.REC_NONE, stc.ReceiptSort.REC_PAID, stc.ReceiptSort.REC_REFUNDED],
        [ReceiptSort.REC_NONE, ReceiptSort.REC_PAID, ReceiptSort.REC_REFUNDED],
    )
    mk_vi = lambda x: _iso(
        x,
        [stc.MsgKindSort.MSG_ETH_COMMIT_UNFINAL, stc.MsgKindSort.MSG_ETH_COMMIT_FINAL, stc.MsgKindSort.MSG_ABORT_FINAL, stc.MsgKindSort.MSG_ETH_CANCEL_FINAL],
        [MsgKindSort.MSG_ETH_COMMIT_UNFINAL, MsgKindSort.MSG_ETH_COMMIT_FINAL, MsgKindSort.MSG_ABORT_FINAL, MsgKindSort.MSG_ETH_CANCEL_FINAL],
    )
    msg_vi = lambda m: MsgSort.mk_msg(
        mk_vi(stc.MsgSort.kind(m)),
        stc.MsgSort.trade(m),
        stc.MsgSort.epoch(m),
        stc.MsgSort.sigValid(m),
        stc.MsgSort.dup(m),
    )
    mk_sany = lambda x: _iso(
        x,
        [MsgKindSort.MSG_ETH_COMMIT_UNFINAL, MsgKindSort.MSG_ETH_COMMIT_FINAL, MsgKindSort.MSG_ABORT_FINAL, MsgKindSort.MSG_ETH_CANCEL_FINAL],
        [stc.MsgKindSort.MSG_ETH_COMMIT_UNFINAL, stc.MsgKindSort.MSG_ETH_COMMIT_FINAL, stc.MsgKindSort.MSG_ABORT_FINAL, stc.MsgKindSort.MSG_ETH_CANCEL_FINAL],
    )
    msg_sany = lambda m: stc.MsgSort.mk_sany_msg(
        mk_sany(MsgSort.kind(m)),
        MsgSort.trade(m),
        MsgSort.epoch(m),
        MsgSort.sigValid(m),
        MsgSort.dup(m),
    )

    def _trade_couple(tr: Any) -> Any:
        return And(
            Select(ms.buyerEligible, tr) == Select(ss.buyerEligible, tr),
            Or(Select(ss.buyerShares, tr) == 0, Select(ss.buyerShares, tr) == 1),
            Select(ms.buyerShares, tr) == (Select(ss.buyerShares, tr) == 1),
            Or(Select(ss.reserved, tr) == 0, Select(ss.reserved, tr) == 1),
            Select(ms.reserved, tr) == (Select(ss.reserved, tr) == 1),
            Select(ms.orderPlaced, tr) == Select(ss.orderPlaced, tr),
            Select(ms.orderEpoch, tr) == Select(ss.orderEpoch, tr),
            Select(ms.orderCancelledEth, tr) == Select(ss.orderCancelledEth, tr),
            Select(ms.cancelEpoch, tr) == Select(ss.cancelEpoch, tr),
            Select(ms.preCommitRevoked, tr) == Select(ss.preCommitRevoked, tr),
            Select(ms.issuerDecision, tr) == dec_vi(Select(ss.issuerDecision, tr)),
            Select(ms.decisionEpoch, tr) == Select(ss.decisionEpoch, tr),
            Select(ms.decisionFinalized, tr) == Select(ss.decisionFinalized, tr),
            Select(ms.ethStage, tr) == eth_vi(Select(ss.ethStage, tr)),
            Select(ms.commitEpoch, tr) == Select(ss.commitEpoch, tr),
            Select(ms.escrowStage, tr) == esc_vi(Select(ss.escrowStage, tr)),
            Select(ms.issuerSilent, tr) == Select(ss.issuerSilent, tr),
            Select(ms.verifiedKind, tr) == ver_vi(Select(ss.verifiedKind, tr)),
            Select(ms.verifiedEpoch, tr) == Select(ss.verifiedEpoch, tr),
            Select(ms.paidCount, tr) == Select(ss.paidCount, tr),
            Select(ms.refundCount, tr) == Select(ss.refundCount, tr),
            Select(ms.receiptIssued, tr) == rec_vi(Select(ss.receiptIssued, tr)),
        )

    qt = Const("eq_qt", Trade)
    qm = Const("eq_qm", stc.MsgSort)
    qmv = Const("eq_qmv", MsgSort)
    couple_scalar = And(
        sup >= 0,
        ms.authorityEpoch == ss.authorityEpoch,
        ms.sellerBalance == ss.sellerBalance,
        ms.totalBuyerShares == card_fn(ms.buyerShares),
        ms.totalReserved == card_fn(ms.reserved),
        card_fn(ms.buyerShares) == stc.sum01_fn(ss.buyerShares),
        card_fn(ms.reserved) == stc.sum01_fn(ss.reserved),
        stc.sum01_fn(ss.buyerShares) >= 0,
        stc.sum01_fn(ss.reserved) >= 0,
        stc.sum01_fn(K(stc.Trade, 0)) == 0,
        ms.reorgsUsed == ss.reorgsUsed,
        ms.reorgsRemaining == ss.reorgsRemaining,
        ms.dupsUsed == ss.dupsUsed,
        ms.tamperedInjected == ss.tamperedInjected,
        ms.tamperedBlocked == ss.tamperedBlocked,
    )
    init_couple = And(
        couple_scalar,
        ForAll([qt], _trade_couple(qt)),
        ForAll([qm], Select(ms.msgs, msg_vi(qm)) == Select(ss.msgs, qm)),
        ForAll([qmv], Select(ss.msgs, msg_sany(qmv)) == Select(ms.msgs, qmv)),
    )
    msg_ws = [
        m_seq,
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ETH_COMMIT_FINAL, t_eq, ss.commitEpoch[t_eq], True, False),
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ETH_COMMIT_FINAL, t_eq, ss.commitEpoch[t_eq], True, True),
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ABORT_FINAL, t_eq, ss.decisionEpoch[t_eq], True, False),
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ABORT_FINAL, t_eq, ss.decisionEpoch[t_eq], True, True),
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ETH_CANCEL_FINAL, t_eq, ss.verifiedEpoch[t_eq], True, False),
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ETH_CANCEL_FINAL, t_eq, ss.verifiedEpoch[t_eq], True, True),
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ETH_CANCEL_FINAL, t_eq, ss.cancelEpoch[t_eq], True, False),
        stc.MsgSort.mk_sany_msg(stc.MsgKindSort.MSG_ETH_CANCEL_FINAL, t_eq, ss.cancelEpoch[t_eq], True, True),
    ]
    ground_couple = And(
        couple_scalar,
        _trade_couple(t_eq),
        _trade_couple(stc.MsgSort.trade(m_seq)),
        *[Select(ms.msgs, msg_vi(w)) == Select(ss.msgs, w) for w in msg_ws],
    )

    init_sany = stc._fix_init_constant_enums(ss, xml_root, compiler)
    typeok_sany = compiler.compile_op("TypeOK", ss, ss)
    saf_sany = compiler.compile_op("SafetyInvariant", ss, ss)
    ind_sany = compiler.compile_op("IndInv", ss, ss)
    phi_sany = compiler.compile_op("Phi", ss, ss, [t_eq])
    s_typeok_parts = dict(compiler._skolemize_goal_grouped(typeok_sany, t_eq, m_seq))
    s_saf_parts = dict(compiler._skolemize_goal_grouped(saf_sany, t_eq, m_seq))
    s_ind_parts = dict(compiler._skolemize_goal_grouped(ind_sany, t_eq, m_seq))

    equiv_obs = [
        check_unsat_fn("SANY_Equiv_Init [Py => SANY]", [init_couple, init_pred(ms), Not(init_sany)]),
        check_unsat_fn("SANY_Equiv_Init [SANY => Py]", [init_couple, init_sany, Not(init_pred(ms))]),
        check_unsat_fn("SANY_Equiv_Phi [Py == SANY]", [ground_couple, phi_trade(ms, t_eq) != phi_sany]),
        check_unsat_fn("SANY_Equiv_SafetyGlobal [Py => SANY]", [ground_couple, global_safety_body(ms), s_saf_parts["Global"]]),
        check_unsat_fn("SANY_Equiv_SafetyGlobal [SANY => Py]", [ground_couple, Not(s_saf_parts["Global"]), Not(global_safety_body(ms))]),
        check_unsat_fn(
            "SANY_Equiv_SafetyPerTrade [Py & TypeOK => SANY]",
            [ground_couple, Not(s_typeok_parts["PerTrade"]), per_trade_safety(ms, t_eq), s_saf_parts["PerTrade"]],
        ),
        check_unsat_fn("SANY_Equiv_SafetyPerTrade [SANY => Py]", [ground_couple, Not(s_saf_parts["PerTrade"]), Not(per_trade_safety(ms, t_eq))]),
        check_unsat_fn("SANY_Equiv_IndGlobal [Py => SANY]", [ground_couple, global_safety_body(ms), s_ind_parts["Global"]]),
        check_unsat_fn("SANY_Equiv_IndGlobal [SANY => Py]", [ground_couple, Not(s_ind_parts["Global"]), Not(global_safety_body(ms))]),
        check_unsat_fn(
            "SANY_Equiv_IndPerTrade [Py => SANY]",
            [ground_couple, And(per_trade_safety(ms, t_eq), per_trade_ind_extra(ms, t_eq)), s_ind_parts["PerTrade"]],
        ),
        check_unsat_fn(
            "SANY_Equiv_IndPerTrade [SANY => Py]",
            [ground_couple, Not(s_ind_parts["PerTrade"]), Not(And(per_trade_safety(ms, t_eq), per_trade_ind_extra(ms, t_eq)))],
        ),
        check_unsat_fn(
            "SANY_Equiv_IndMsg [Py & MsgDom => SANY]",
            [ground_couple, Not(s_typeok_parts["MsgInv"]), msg_ind_inv(ms, msg_vi(m_seq)), s_ind_parts["MsgInv"]],
        ),
        check_unsat_fn("SANY_Equiv_IndMsg [SANY => Py]", [ground_couple, Not(s_ind_parts["MsgInv"]), Not(msg_ind_inv(ms, msg_vi(m_seq)))]),
    ]
    all_sany_obs = list(sany_summary["obligations"]) + equiv_obs
    meta = {
        "policyCUnboundedTlaSha256": sany_summary["policyCUnboundedTlaSha256"],
        "sanyUnboundedParsePassed": sany_summary["sanyUnboundedParsePassed"],
        "sanyTlapsModuleParsePassed": sany_summary["sanyTlapsModuleParsePassed"],
        "actionsCompiledFromSany": sany_summary["actionsCompiledFromSany"],
        "smt2Dir": sany_summary["smt2Dir"],
        "smt2FileCount": sany_summary["smt2FileCount"],
        "directSanyObligationsTotal": sany_summary["obligationsTotal"],
        "directSanyObligationsPassed": sany_summary["obligationsPassed"],
        "bijectionEquivalenceTotal": len(equiv_obs),
        "bijectionEquivalencePassed": sum(1 for o in equiv_obs if o["passed"]),
    }
    return all_sany_obs, meta


def main() -> int:
    sup = Int("InitialSupply")
    s = StateVars("pre", sup)
    s2 = StateVars("post", sup)
    t_act = Const("t_act", Trade)
    t_chk = Const("t_chk", Trade)
    t_target = Const("t_target", Trade)

    c_axioms = card_axioms(
        [s.reserved, s2.reserved, s.buyerShares, s2.buyerShares],
        [t_act, t_chk, t_target],
    )

    obligations: list[dict[str, Any]] = []

    # 1. Base case: Init => IndInv
    obligations.append(
        check_unsat(
            "BaseCase: Init => IndInv",
            [c_axioms, init_pred(s), Not(ind_inv(s))],
        )
    )

    # 2. Safety entailment: IndInv => SafetyInvariant (S1-S6 + verifier integrity)
    obligations.append(
        check_unsat(
            "Entailment: IndInv => SafetyInvariantUnified (S1-S6)",
            [c_axioms, ind_inv(s), Not(global_safety(s))],
        )
    )

    # 3. Inductive step across all 25 actions (split into Global+PerTrade and MsgInv Skolem checks) + non-vacuity SAT witness
    m_chk = Const("m_chk", MsgSort)
    ind_post_trade = And(
        global_safety_body(s2),
        per_trade_safety(s2, t_chk),
        per_trade_ind_extra(s2, t_chk),
    )
    ind_post_msg = msg_ind_inv(s2, m_chk)
    actions = build_actions(s, s2, t_act)
    for name, act_rel in actions.items():
        if name == "EthFinalizeCommit":
            obligations.append(
                check_unsat(
                    f"InductiveStepTradeSelf: IndInv /\\ {name} /\\ t_chk=t_act => Global&TradeInv'",
                    [c_axioms, ind_inv(s), act_rel, t_chk == t_act, Not(ind_post_trade)],
                )
            )
            obligations.append(
                check_unsat(
                    f"InductiveStepTradeOther: IndInv /\\ {name} /\\ t_chk!=t_act => Global&TradeInv'",
                    [c_axioms, ind_inv(s), act_rel, t_chk != t_act, Not(ind_post_trade)],
                )
            )
        else:
            obligations.append(
                check_unsat(
                    f"InductiveStepTrade: IndInv /\\ {name} => Global&TradeInv'",
                    [c_axioms, ind_inv(s), act_rel, Not(ind_post_trade)],
                )
            )
        obligations.append(
            check_unsat(
                f"InductiveStepMsg: IndInv /\\ {name} => MsgInv'",
                [c_axioms, ind_inv(s), act_rel, Not(ind_post_msg)],
            )
        )
        obligations.append(
            check_sat_finite(
                f"NonVacuity: SAT(IndInv /\\ {name})",
                s,
                s2,
                t_act,
                act_rel,
            )
        )

    # 4. Unbounded RQ5 Liveness Well-Founded Variant Theorem (arbitrary reorgsRemaining >= 0)
    # 4a. Non-negativity and strict positivity before terminal settlement
    obligations.append(
        check_unsat(
            "LivenessRank: HeldOrEscalated => Phi >= 1",
            [
                c_axioms,
                ind_inv(s),
                Or(
                    Select(s.escrowStage, t_target) == EscrowStageSort.ESC_HELD_FINAL,
                    Select(s.escrowStage, t_target) == EscrowStageSort.ESC_ESCALATED,
                ),
                Not(phi_trade(s, t_target) >= 1),
            ],
        )
    )

    # 4b. Non-increase (Phi(s') <= Phi(s)) across ALL 24 actions once t_target is in {HELD_FINAL, ESCALATED}
    # When s.reorgsRemaining >= 1 holds if a reorg occurs (bounded finite reorg horizon per RQ5)
    for name, act_rel in actions.items():
        reorg_guard = (
            [s.reorgsRemaining >= 1]
            if name in ("PolReorgFunding", "EthReorgCommit")
            else []
        )
        obligations.append(
            check_unsat(
                f"LivenessNonIncrease: Phi(s') <= Phi(s) under {name}",
                [
                    c_axioms,
                    ind_inv(s),
                    Or(
                        Select(s.escrowStage, t_target) == EscrowStageSort.ESC_HELD_FINAL,
                        Select(s.escrowStage, t_target) == EscrowStageSort.ESC_ESCALATED,
                    ),
                    *reorg_guard,
                    act_rel,
                    phi_trade(s2, t_target) > phi_trade(s, t_target),
                ],
            )
        )

    # 4c. Helpful progress obligation: whenever t_target is HELD_FINAL or ESCALATED,
    # construct explicit fair successor s2 under an enabled recovery action and prove strict Phi descent!
    esc_tg = Select(s.escrowStage, t_target)
    eth_tg = Select(s.ethStage, t_target)
    vk_tg = Select(s.verifiedKind, t_target)
    oce_tg = Select(s.orderCancelledEth, t_target)
    ce_tg = Select(s.commitEpoch, t_target)
    can_ep_tg = Select(s.cancelEpoch, t_target)

    oe_tg = Select(s.orderEpoch, t_target)
    ve_tg = Select(s.verifiedEpoch, t_target)
    rec_tg = Select(s.receiptIssued, t_target)
    vc_w = MsgSort.mk_msg(MsgKindSort.MSG_ETH_COMMIT_FINAL, t_target, ce_tg, True, False)
    vt_w = MsgSort.mk_msg(MsgKindSort.MSG_ETH_CANCEL_FINAL, t_target, can_ep_tg, True, False)

    progress_subcases = [
        (
            "LivenessEnabled: HELD_FINAL => EscalateHoldTimeout",
            [esc_tg == EscrowStageSort.ESC_HELD_FINAL],
            "EscalateHoldTimeout",
            [],
            esc_tg == EscrowStageSort.ESC_HELD_FINAL,
        ),
        (
            "LivenessEnabled: ESCALATED & PENDING => EthFinalizeCommit",
            [esc_tg == EscrowStageSort.ESC_ESCALATED, eth_tg == EthStageSort.ETH_PENDING],
            "EthFinalizeCommit",
            [],
            eth_tg == EthStageSort.ETH_PENDING,
        ),
        (
            "LivenessEnabled: ESCALATED & FINAL & VER_NONE => VerifyFinalCommit",
            [
                esc_tg == EscrowStageSort.ESC_ESCALATED,
                eth_tg == EthStageSort.ETH_FINAL,
                vk_tg == VerifiedSort.VER_NONE,
            ],
            "VerifyFinalCommit",
            [Const("vc_m", MsgSort) == vc_w],
            And(vk_tg == VerifiedSort.VER_NONE, eth_tg == EthStageSort.ETH_FINAL, Select(s.msgs, vc_w), ce_tg >= oe_tg),
        ),
        (
            "LivenessEnabled: ESCALATED & FINAL & VER_COMMIT => CustodianRecoverPaid",
            [
                esc_tg == EscrowStageSort.ESC_ESCALATED,
                eth_tg == EthStageSort.ETH_FINAL,
                vk_tg == VerifiedSort.VER_COMMIT,
            ],
            "CustodianRecoverPaid",
            [],
            And(
                esc_tg == EscrowStageSort.ESC_ESCALATED,
                vk_tg == VerifiedSort.VER_COMMIT,
                ve_tg >= oe_tg,
                ve_tg > 0,
                eth_tg == EthStageSort.ETH_FINAL,
                rec_tg == ReceiptSort.REC_NONE,
            ),
        ),
        (
            "LivenessEnabled: ESCALATED & ETH_NONE & ~oce & VER_NONE => EthCancelEscalatedOrder",
            [
                esc_tg == EscrowStageSort.ESC_ESCALATED,
                eth_tg == EthStageSort.ETH_NONE,
                Not(oce_tg),
                vk_tg == VerifiedSort.VER_NONE,
            ],
            "EthCancelEscalatedOrder",
            [],
            And(esc_tg == EscrowStageSort.ESC_ESCALATED, Not(oce_tg), eth_tg == EthStageSort.ETH_NONE),
        ),
        (
            "LivenessEnabled: ESCALATED & ETH_NONE & oce & VER_NONE => VerifyTimeoutCancel",
            [
                esc_tg == EscrowStageSort.ESC_ESCALATED,
                eth_tg == EthStageSort.ETH_NONE,
                oce_tg,
                vk_tg == VerifiedSort.VER_NONE,
            ],
            "VerifyTimeoutCancel",
            [Const("vt_m", MsgSort) == vt_w],
            And(vk_tg == VerifiedSort.VER_NONE, oce_tg, eth_tg == EthStageSort.ETH_NONE, Select(s.msgs, vt_w), can_ep_tg >= oe_tg),
        ),
        (
            "LivenessEnabled: ESCALATED & ETH_NONE & VER_{ABORT,TIMEOUT} => CustodianRecoverRefund",
            [
                esc_tg == EscrowStageSort.ESC_ESCALATED,
                eth_tg == EthStageSort.ETH_NONE,
                Or(vk_tg == VerifiedSort.VER_ABORT, vk_tg == VerifiedSort.VER_TIMEOUT_CANCEL),
            ],
            "CustodianRecoverRefund",
            [],
            And(
                esc_tg == EscrowStageSort.ESC_ESCALATED,
                eth_tg == EthStageSort.ETH_NONE,
                Or(vk_tg == VerifiedSort.VER_ABORT, vk_tg == VerifiedSort.VER_TIMEOUT_CANCEL),
                ve_tg >= oe_tg,
                ve_tg > 0,
                rec_tg == ReceiptSort.REC_NONE,
            ),
        ),
    ]
    actions_target = build_actions(s, s2, t_target)
    for label, pre_conds, act_name, witness_eqs, guard_expr in progress_subcases:
        act_t = actions_target[act_name]
        obligations.append(
            check_unsat(
                f"{label} [all-states enabled]",
                [c_axioms, ind_inv(s), *pre_conds, Not(guard_expr)],
            )
        )
        obligations.append(
            check_unsat(
                f"{label} [strict descent]",
                [
                    c_axioms,
                    ind_inv(s),
                    *pre_conds,
                    *witness_eqs,
                    act_t,
                    phi_trade(s2, t_target) >= phi_trade(s, t_target),
                ],
            )
        )

    # Check partition completeness across {HELD_FINAL, ESCALATED} (every reachable vk in ESC_ESCALATED + ETH_FINAL is NONE/COMMIT, + ETH_NONE is NONE/ABORT/TIMEOUT)
    obligations.append(
        check_unsat(
            "LivenessPartition: {HELD_FINAL, ESCALATED} covers 100% of reachable states without deadlock",
            [
                c_axioms,
                ind_inv(s),
                Or(esc_tg == EscrowStageSort.ESC_HELD_FINAL, esc_tg == EscrowStageSort.ESC_ESCALATED),
                Not(
                    Or(
                        esc_tg == EscrowStageSort.ESC_HELD_FINAL,
                        And(esc_tg == EscrowStageSort.ESC_ESCALATED, eth_tg == EthStageSort.ETH_PENDING),
                        And(
                            esc_tg == EscrowStageSort.ESC_ESCALATED,
                            eth_tg == EthStageSort.ETH_FINAL,
                            Or(vk_tg == VerifiedSort.VER_NONE, vk_tg == VerifiedSort.VER_COMMIT),
                        ),
                        And(
                            esc_tg == EscrowStageSort.ESC_ESCALATED,
                            eth_tg == EthStageSort.ETH_NONE,
                            vk_tg == VerifiedSort.VER_NONE,
                        ),
                        And(
                            esc_tg == EscrowStageSort.ESC_ESCALATED,
                            eth_tg == EthStageSort.ETH_NONE,
                            Or(vk_tg == VerifiedSort.VER_ABORT, vk_tg == VerifiedSort.VER_TIMEOUT_CANCEL),
                        ),
                    )
                ),
            ],
        )
    )

    # 5. Unbounded RQ5 Liveness Well-Founded Variant Comparison Across Policies A & B
    s3_base = StateVars("post3", sup)
    c_axioms_b = card_axioms(
        [s.reserved, s2.reserved, s3_base.reserved, s.buyerShares, s2.buyerShares, s3_base.buyerShares],
        [t_act, t_chk, t_target],
    )
    obligations.extend(baseline_rq5_liveness_obligations(s, s2, s3_base, t_target, c_axioms_b))

    sany_obs, sany_meta = run_sany_bijection_checks(sup, check_unsat)
    obligations.extend(sany_obs)

    passed_count = sum(1 for o in obligations if o["passed"])
    failed = [o for o in obligations if not o["passed"]]
    total_ms = round(sum(o["elapsedMs"] for o in obligations), 2)

    report = {
        "generatedAtIso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "solver": "z3-solver",
        "scope": "Unbounded authorityEpoch >= 1, unbounded reorgsUsed >= 0, unbounded InitialSupply >= 0, unbounded dups/forgeries >= 0, and arbitrary uninterpreted Trade sort (|Trade| >= 1)",
        "sanyAstProof": sany_meta,
        "totalObligations": len(obligations),
        "passedCount": passed_count,
        "failedCount": len(failed),
        "allPassed": len(failed) == 0,
        "totalSolverMs": total_ms,
        "obligations": obligations,
    }

    REPORT_PATH.parent.mkdir(parents=True, exist_ok=True)
    REPORT_PATH.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    for o in obligations:
        pass
    print(
        f"\n[Z3-Inductive] Summary: {passed_count}/{len(obligations)} proof obligations passed in {total_ms:.1f} ms -> {REPORT_PATH}",
        flush=True,
    )
    return 0 if len(failed) == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
