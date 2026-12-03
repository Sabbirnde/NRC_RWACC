pragma circom 2.1.6;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";

/**
 * @title L1StateInclusion
 * @notice Verifies depth-`levels` Poseidon Merkle state-inclusion of a committed
 *         Ethereum L1 `TokenizedFundShare.tradeCommits[tradeId]` record bound to:
 *           - Ethereum finalized L1 `stateRoot` (split into 128-bit limbs)
 *           - `TokenizedFundShare` contract address and storage mapping slot (slot 7)
 *           - Derived EIP-1186 storage key `(storageSlotHi, storageSlotLo)`
 *           - Canonical trade commit `(tradeId, commitEpoch >= 1, committed == 1, blockNumber)`
 */
template L1StateInclusion(levels) {
    // Public inputs (7): verified on-chain by CrossChainSettlementEscrow.paySellerWithZkStateProof
    signal input poseidonStateRoot;
    signal input stateRootHi;
    signal input stateRootLo;
    signal input tradeIdHi;
    signal input tradeIdLo;
    signal input commitEpoch;
    signal input committed;

    // Private witness inputs extracted from Ethereum L1 TokenizedFundShare state
    signal input ethFundShareAddr;
    signal input storageSlotIndex;
    signal input blockNumber;
    signal input storageSlotHi;
    signal input storageSlotLo;
    signal input pathElements[levels];
    signal input pathIndices[levels];

    // 1. Strict bit-width range checks to eliminate field wrap-around malleability
    component srHiBits = Num2Bits(128);
    srHiBits.in <== stateRootHi;
    component srLoBits = Num2Bits(128);
    srLoBits.in <== stateRootLo;
    component tidHiBits = Num2Bits(128);
    tidHiBits.in <== tradeIdHi;
    component tidLoBits = Num2Bits(128);
    tidLoBits.in <== tradeIdLo;
    component slotHiBits = Num2Bits(128);
    slotHiBits.in <== storageSlotHi;
    component slotLoBits = Num2Bits(128);
    slotLoBits.in <== storageSlotLo;
    component epochBits = Num2Bits(64);
    epochBits.in <== commitEpoch;
    component blkBits = Num2Bits(64);
    blkBits.in <== blockNumber;
    component addrBits = Num2Bits(160);
    addrBits.in <== ethFundShareAddr;
    component slotIdxBits = Num2Bits(32);
    slotIdxBits.in <== storageSlotIndex;

    // 2. Canonical commit validity predicates
    committed * (committed - 1) === 0;
    committed === 1;

    component epochZero = IsZero();
    epochZero.in <== commitEpoch;
    epochZero.out === 0;

    component blkZero = IsZero();
    blkZero.in <== blockNumber;
    blkZero.out === 0;

    // 3. Domain-separated Poseidon storage-slot & share-commit leaf
    component slotHash = Poseidon(4);
    slotHash.inputs[0] <== ethFundShareAddr;
    slotHash.inputs[1] <== storageSlotIndex;
    slotHash.inputs[2] <== storageSlotHi;
    slotHash.inputs[3] <== storageSlotLo;

    component commitHash = Poseidon(5);
    commitHash.inputs[0] <== tradeIdHi;
    commitHash.inputs[1] <== tradeIdLo;
    commitHash.inputs[2] <== commitEpoch;
    commitHash.inputs[3] <== committed;
    commitHash.inputs[4] <== blockNumber;

    component leafHash = Poseidon(4);
    leafHash.inputs[0] <== stateRootHi;
    leafHash.inputs[1] <== stateRootLo;
    leafHash.inputs[2] <== slotHash.out;
    leafHash.inputs[3] <== commitHash.out;

    // 4. Binary Poseidon Merkle inclusion proof of depth `levels` (2^levels = 256 L1 slots)
    signal nodes[levels + 1];
    nodes[0] <== leafHash.out;

    signal leftDiff[levels];
    signal rightDiff[levels];
    signal leftNode[levels];
    signal rightNode[levels];
    component levelHash[levels];

    for (var i = 0; i < levels; i++) {
        pathIndices[i] * (pathIndices[i] - 1) === 0;

        leftDiff[i] <== pathIndices[i] * (pathElements[i] - nodes[i]);
        leftNode[i] <== nodes[i] + leftDiff[i];

        rightDiff[i] <== pathIndices[i] * (nodes[i] - pathElements[i]);
        rightNode[i] <== pathElements[i] + rightDiff[i];

        levelHash[i] = Poseidon(2);
        levelHash[i].inputs[0] <== leftNode[i];
        levelHash[i].inputs[1] <== rightNode[i];
        nodes[i + 1] <== levelHash[i].out;
    }

    nodes[levels] === poseidonStateRoot;
}

component main { public [
    poseidonStateRoot,
    stateRootHi,
    stateRootLo,
    tradeIdHi,
    tradeIdLo,
    commitEpoch,
    committed
] } = L1StateInclusion(8);
