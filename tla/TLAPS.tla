------------------------------- MODULE TLAPS --------------------------------
(*
  Standard TLAPS Proof Backend Declarations (compatible with TLA+ SANY & tlapm).
  Allows formal hierarchical TLAPS proof modules (PolicyC_TLAPS.tla) to be
  parsed and level-checked by TLA+ Foundation SANY as well as verified by tlapm.
*)
EXTENDS Naturals

CONSTANT Auto
CONSTANT Blast
CONSTANT Force
CONSTANT Isa
CONSTANT LS4
CONSTANT PTL
CONSTANT Propositional
CONSTANT SetExtensionality
CONSTANT NoSetExtensionality
CONSTANT SimpleArithmetic
CONSTANT SMT
CONSTANT Zenon
CONSTANT Z3
CONSTANT Yices
CONSTANT CVC3
CONSTANT CVC4
CONSTANT AutoUSE
CONSTANT AllProvers
CONSTANT AllSMT

SMTT(T) == TRUE
ZenonT(T) == TRUE
Z3T(T) == TRUE
IsaT(T) == TRUE
IsaM(M) == TRUE
IsaMT(M, T) == TRUE
YicesT(T) == TRUE
CVC3T(T) == TRUE
AllSMTT(T) == TRUE
=============================================================================
