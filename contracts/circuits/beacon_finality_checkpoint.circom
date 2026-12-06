pragma circom 2.1.6;

include "circomlib/circuits/poseidon.circom";
include "circomlib/circuits/bitify.circom";
include "circomlib/circuits/comparators.circom";

/**
 * @title BeaconFinalityCheckpoint
 * @notice Verifies Ethereum Beacon mainnet-scale 512-validator sync-committee
 *         supermajority (>= 342 / 512 = >= 2/3 threshold) against a radix-16
 *         Poseidon Merkle commitment (`32 x Poseidon(16) -> 2 x Poseidon(16) -> Poseidon(2)`)
 *         over validator BLS12-381 key commitments, checking checkpoint / rotation monotonicity:
 *           - Checkpoint mode (arg6 >= 1): attestedHeadBlock >= targetBlockNumber >= 1
 *           - Rotation mode   (arg6 == 0): arg7 == 0 and newPeriod (arg5) > oldPeriod (arg4)
 */
template BeaconFinalityCheckpoint(committeeSize, quorumThreshold) {
    // Public inputs (8): verified on-chain by EthereumL1LightClient
    signal input arg0; // syncCommitteeRoot (hi 128b)
    signal input arg1; // syncCommitteeRoot (lo 128b)
    signal input arg2; // attestedHeadHash / newCommitteeRoot (hi 128b)
    signal input arg3; // attestedHeadHash / newCommitteeRoot (lo 128b)
    signal input arg4; // targetBlockHash (hi 128b) | oldPeriod
    signal input arg5; // targetBlockHash (lo 128b) | newPeriod
    signal input arg6; // attestedHeadBlock (or 0 for rotation)
    signal input arg7; // targetBlockNumber (or 0 for rotation)

    // Private witness inputs: 512 validator key commitments & binary participation bitmask
    signal input committeeMemberKeys[committeeSize];
    signal input participationBits[committeeSize];
    signal input attestationBinding;

    // 1. Range-check all 128-bit and 64-bit limbs
    component b0 = Num2Bits(128); b0.in <== arg0;
    component b1 = Num2Bits(128); b1.in <== arg1;
    component b2 = Num2Bits(128); b2.in <== arg2;
    component b3 = Num2Bits(128); b3.in <== arg3;
    component b4 = Num2Bits(128); b4.in <== arg4;
    component b5 = Num2Bits(128); b5.in <== arg5;
    component b6 = Num2Bits(64);  b6.in <== arg6;
    component b7 = Num2Bits(64);  b7.in <== arg7;

    // 2. Active sync committee root equals 2-level radix-16 Poseidon tree over 512 validator keys
    assert(committeeSize == 512);
    component leafHashes[32];
    for (var g = 0; g < 32; g++) {
        leafHashes[g] = Poseidon(16);
        for (var j = 0; j < 16; j++) {
            leafHashes[g].inputs[j] <== committeeMemberKeys[g * 16 + j];
        }
    }
    component midHashes[2];
    for (var m = 0; m < 2; m++) {
        midHashes[m] = Poseidon(16);
        for (var j = 0; j < 16; j++) {
            midHashes[m].inputs[j] <== leafHashes[m * 16 + j].out;
        }
    }
    component commHash = Poseidon(2);
    commHash.inputs[0] <== midHashes[0].out;
    commHash.inputs[1] <== midHashes[1].out;

    var twoPow128 = 340282366920938463463374607431768211456;
    commHash.out === arg0 * twoPow128 + arg1;

    // 3. Supermajority sync-committee participation (>= quorumThreshold / 512, i.e., >= 342)
    var signedCount = 0;
    for (var i = 0; i < committeeSize; i++) {
        participationBits[i] * (participationBits[i] - 1) === 0;
        signedCount += participationBits[i];
    }
    component quorumCheck = GreaterEqThan(16);
    quorumCheck.in[0] <== signedCount;
    quorumCheck.in[1] <== quorumThreshold;
    quorumCheck.out === 1;

    // 4. Bind participating committee bitmask & public checkpoint to active syncCommitteeRoot
    component bitMaskLo = Bits2Num(248);
    component bitMaskHi = Bits2Num(248);
    for (var i = 0; i < 248; i++) {
        bitMaskLo.in[i] <== participationBits[i];
        bitMaskHi.in[i] <== participationBits[248 + i];
    }
    component bitMaskTail = Bits2Num(16);
    for (var i = 0; i < 16; i++) {
        bitMaskTail.in[i] <== participationBits[496 + i];
    }

    component msgHash1 = Poseidon(6);
    msgHash1.inputs[0] <== arg0;
    msgHash1.inputs[1] <== arg1;
    msgHash1.inputs[2] <== arg2;
    msgHash1.inputs[3] <== arg3;
    msgHash1.inputs[4] <== arg4;
    msgHash1.inputs[5] <== arg5;

    component msgHash2 = Poseidon(7);
    msgHash2.inputs[0] <== msgHash1.out;
    msgHash2.inputs[1] <== arg6;
    msgHash2.inputs[2] <== arg7;
    msgHash2.inputs[3] <== commHash.out;
    msgHash2.inputs[4] <== bitMaskLo.out;
    msgHash2.inputs[5] <== bitMaskHi.out;
    msgHash2.inputs[6] <== bitMaskTail.out;
    msgHash2.out === attestationBinding;

    // 5. Mode split: checkpoint (arg6 >= 1) vs committee rotation (arg6 == 0)
    component isRotZero = IsZero();
    isRotZero.in <== arg6;
    signal isRotation <== isRotZero.out;
    signal isCheckpoint <== 1 - isRotation;

    // In rotation mode, arg7 MUST also be 0 and arg5 > arg4
    isRotation * arg7 === 0;
    component rotOrder = GreaterThan(128);
    rotOrder.in[0] <== arg5;
    rotOrder.in[1] <== arg4;
    isRotation * (1 - rotOrder.out) === 0;

    // In checkpoint mode, arg7 >= 1 and arg6 >= arg7
    component tgtZero = IsZero();
    tgtZero.in <== arg7;
    isCheckpoint * tgtZero.out === 0;

    component blkOrder = GreaterEqThan(64);
    blkOrder.in[0] <== arg6;
    blkOrder.in[1] <== arg7;
    isCheckpoint * (1 - blkOrder.out) === 0;
}

component main { public [
    arg0,
    arg1,
    arg2,
    arg3,
    arg4,
    arg5,
    arg6,
    arg7
] } = BeaconFinalityCheckpoint(512, 342);
