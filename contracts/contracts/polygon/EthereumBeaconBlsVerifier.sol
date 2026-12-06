// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title EthereumBeaconBlsVerifier
 * @notice Pure on-chain Ethereum Mainnet Altair/Deneb/Electra Beacon Sync-Committee verifier
 *         using Pectra/Osaka EIP-2537 BLS12-381 precompiles (0x0b..0x11), RFC 9380 SHA-256
 *         `hash_to_curve` (BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_), EIP-198 modexp (0x05),
 *         and native Ethereum SSZ SHA-256 Merkle proofs (0x02).
 */
library EthereumBeaconBlsVerifier {
    uint256 internal constant SYNC_COMMITTEE_SIZE = 512;
    uint256 internal constant SYNC_QUORUM_THRESHOLD = 342; // ceil(2 * 512 / 3)

    // BLS12-381 base field modulus p (48 bytes = 381 bits)
    uint256 internal constant P_HI = 0x1a0111ea397fe69a4b1ba7b6434bacd7;
    uint256 internal constant P_LO =
        0x64774b84f38512bf6730d2a0f6b0f6241eabfffeb153ffffb9feffffffffaaab;

    // Negated G1 generator: (Gx, P - Gy) in big-endian EIP-2537 64-byte coordinates
    uint256 internal constant NEG_G1_X_HI = 0x17f1d3a73197d7942695638c4fa9ac0f;
    uint256 internal constant NEG_G1_X_LO =
        0xc3688c4f9774b905a14e3a3f171bac586c55e83ff97a1aeffb3af00adb22c6bb;
    // P - Gy = 0x114d1d6855d545a8aa7d76c8cf2e21f267816aef1db507c96655b9d5caac42364e6f38ba0ecb751bad54dcd6b939c2ca
    uint256 internal constant NEG_G1_Y_HI = 0x114d1d6855d545a8aa7d76c8cf2e21f2;
    uint256 internal constant NEG_G1_Y_LO =
        0x67816aef1db507c96655b9d5caac42364e6f38ba0ecb751bad54dcd6b939c2ca;

    // SSZ zero_hash(1) = sha256(bytes32(0) || bytes32(0))
    bytes32 internal constant SSZ_ZERO_HASH_1 =
        0xf5a5fd42d16a20302798ef6ed309979b43003d2320d9f0e8ea9831a92759fb4b;

    struct BeaconBlsAttestation {
        uint64 slot;
        uint64 proposerIndex;
        bytes32 parentRoot;
        bytes32 beaconStateRoot;
        bytes32 bodyRoot;
        bytes32 syncCommitteeDomain;
        uint64 executionBlockNumber;
        bytes32 executionBlockHash;
        bytes32 executionStateRoot;
        uint256 stateRootGIndex;
        bytes32[] stateRootBranch;
        uint256 blockHashGIndex;
        bytes32[] blockHashBranch;
        uint256 blockNumberGIndex;
        bytes32[] blockNumberBranch;
        bytes syncCommitteeBits64;      // 64-byte SSZ Bitvector[512]
        bytes pubkeysUncompressed;      // 512 * 128 = 65,536 bytes (EIP-2537 G1 points)
        bytes committeeAggPubkey48;     // 48-byte compressed aggregate_pubkey in SyncCommittee
        bytes aggregateSignature256;    // 256-byte EIP-2537 G2 aggregate signature
    }

    error BlsInvalidPubkeyBufferLength();
    error BlsInvalidBitmaskLength();
    error BlsInvalidSignatureLength();
    error BlsInvalidFieldElement();
    error BlsQuorumNotMet();
    error BlsCommitteeSszRootMismatch();
    error BlsExecutionSszProofFailed();
    error BlsPrecompileFailed(uint256 addr);
    error BlsPairingCheckFailed();

    function verifyMainnetBeaconBls(
        bytes32 expectedSyncCommitteeSszRoot,
        BeaconBlsAttestation calldata att
    ) internal view returns (bytes32 beaconHeaderRoot, bytes32 signingRoot) {
        if (att.pubkeysUncompressed.length != SYNC_COMMITTEE_SIZE * 128) {
            revert BlsInvalidPubkeyBufferLength();
        }
        if (att.syncCommitteeBits64.length != 64) {
            revert BlsInvalidBitmaskLength();
        }
        if (att.committeeAggPubkey48.length != 48 || att.aggregateSignature256.length != 256) {
            revert BlsInvalidSignatureLength();
        }

        // 1. Verify SSZ Merkle proofs linking BeaconBlockBody -> execution_payload fields
        if (
            !verifySszBranch(
                att.executionStateRoot,
                att.stateRootBranch,
                att.stateRootGIndex,
                att.bodyRoot
            ) ||
            !verifySszBranch(
                att.executionBlockHash,
                att.blockHashBranch,
                att.blockHashGIndex,
                att.bodyRoot
            ) ||
            !verifySszBranch(
                uint64ToLeBytes32(att.executionBlockNumber),
                att.blockNumberBranch,
                att.blockNumberGIndex,
                att.bodyRoot
            )
        ) {
            revert BlsExecutionSszProofFailed();
        }

        beaconHeaderRoot = computeBeaconBlockHeaderRoot(
            att.slot,
            att.proposerIndex,
            att.parentRoot,
            att.beaconStateRoot,
            att.bodyRoot
        );
        signingRoot = _sha256Pair(beaconHeaderRoot, att.syncCommitteeDomain);

        // 2. Verify all 512 BLS12-381 G1 pubkeys against expected SyncCommittee SSZ root
        //    and build packed (pk_i || scalar=1) MSM buffer for participating validators.
        uint256 signerCount;
        bytes memory msmInput;
        bytes32 pubkeysRoot;
        (signerCount, pubkeysRoot, msmInput) = _authenticateCommitteeAndPackMsm(
            att.pubkeysUncompressed,
            att.syncCommitteeBits64
        );
        if (signerCount < SYNC_QUORUM_THRESHOLD) {
            revert BlsQuorumNotMet();
        }

        bytes32 aggPkLeaf = _sha256Padded48(att.committeeAggPubkey48);
        bytes32 computedCommitteeRoot = _sha256Pair(pubkeysRoot, aggPkLeaf);
        if (computedCommitteeRoot != expectedSyncCommitteeSszRoot) {
            revert BlsCommitteeSszRootMismatch();
        }

        // 3. Aggregate participating G1 pubkeys via EIP-2537 BLS12_G1MSM (0x0c)
        //    (validates on-curve AND prime-order subgroup membership of every signer key).
        bytes memory aggPk = _blsG1Msm(msmInput);

        // 4. Hash signingRoot to BLS12-381 G2 under Ethereum DST using RFC 9380 + 0x11 + 0x0d
        bytes memory msgG2 = hashToCurveG2(signingRoot);

        // 5. EIP-2537 BLS12_PAIRING_CHECK (0x0f): e(aggPk, msgG2) * e(-G1, aggSig) == 1
        bool ok = _blsPairingCheck(aggPk, msgG2, att.aggregateSignature256);
        if (!ok) {
            revert BlsPairingCheckFailed();
        }
    }

    function computeBeaconBlockHeaderRoot(
        uint64 slot,
        uint64 proposerIndex,
        bytes32 parentRoot,
        bytes32 beaconStateRoot,
        bytes32 bodyRoot
    ) internal view returns (bytes32) {
        bytes32 h0 = _sha256Pair(uint64ToLeBytes32(slot), uint64ToLeBytes32(proposerIndex));
        bytes32 h1 = _sha256Pair(parentRoot, beaconStateRoot);
        bytes32 h2 = _sha256Pair(bodyRoot, bytes32(0));
        bytes32 left = _sha256Pair(h0, h1);
        bytes32 right = _sha256Pair(h2, SSZ_ZERO_HASH_1);
        return _sha256Pair(left, right);
    }

    function uint64ToLeBytes32(uint64 v) internal pure returns (bytes32 out) {
        uint256 swapped = 0;
        uint256 t = uint256(v);
        for (uint256 i = 0; i < 8; i++) {
            swapped = (swapped << 8) | (t & 0xff);
            t >>= 8;
        }
        out = bytes32(swapped << 192);
    }

    function verifySszBranch(
        bytes32 leaf,
        bytes32[] calldata branch,
        uint256 gindex,
        bytes32 root
    ) internal view returns (bool) {
        if (gindex == 0) return false;
        bytes32 val = leaf;
        uint256 idx = gindex;
        for (uint256 i = 0; i < branch.length; i++) {
            if ((idx & 1) == 1) {
                val = _sha256Pair(branch[i], val);
            } else {
                val = _sha256Pair(val, branch[i]);
            }
            idx >>= 1;
        }
        return idx == 1 && val == root;
    }

    function _authenticateCommitteeAndPackMsm(
        bytes calldata pubkeysUncompressed,
        bytes calldata bits64
    )
        private
        view
        returns (
            uint256 signerCount,
            bytes32 pubkeysRoot,
            bytes memory msmInput
        )
    {
        // First pass: count signers cleanly
        for (uint256 byteIdx = 0; byteIdx < 64; byteIdx++) {
            uint8 b = uint8(bits64[byteIdx]);
            for (uint256 bit = 0; bit < 8; bit++) {
                if ((uint256(b) & (1 << bit)) != 0) {
                    signerCount += 1;
                }
            }
        }
        if (signerCount < SYNC_QUORUM_THRESHOLD) {
            revert BlsQuorumNotMet();
        }

        msmInput = new bytes(signerCount * 160);
        bytes32[] memory tree = new bytes32[](SYNC_COMMITTEE_SIZE);
        uint256 msmOffset = 0;

        for (uint256 i = 0; i < SYNC_COMMITTEE_SIZE; i++) {
            uint256 off = i * 128;
            (bytes memory pk48, bool validFp) = _compressG1Point(pubkeysUncompressed, off);
            if (!validFp) {
                revert BlsInvalidFieldElement();
            }
            tree[i] = _sha256Padded64(pk48);

            uint8 bitByte = uint8(bits64[i >> 3]);
            if ((uint256(bitByte) & (1 << (i & 7))) != 0) {
                uint256 dstOff = 32 + msmOffset * 160;
                assembly {
                    let srcOff := add(pubkeysUncompressed.offset, off)
                    calldatacopy(add(msmInput, dstOff), srcOff, 128)
                    // Scalar = 1 in 32-byte big-endian at bytes [128..160)
                    mstore(add(msmInput, add(dstOff, 128)), 1)
                }
                msmOffset += 1;
            }
        }

        // Binary SHA-256 SSZ Merkle tree over 512 pubkey leaves -> pubkeysRoot
        uint256 width = SYNC_COMMITTEE_SIZE;
        while (width > 1) {
            uint256 half = width >> 1;
            for (uint256 j = 0; j < half; j++) {
                tree[j] = _sha256Pair(tree[2 * j], tree[2 * j + 1]);
            }
            width = half;
        }
        pubkeysRoot = tree[0];
    }

    function _compressG1Point(
        bytes calldata buf,
        uint256 off
    ) private pure returns (bytes memory pk48, bool ok) {
        uint256 xHi;
        uint256 xLo;
        uint256 yHi;
        uint256 yLo;
        assembly {
            let ptr := add(buf.offset, off)
            xHi := calldataload(ptr)
            xLo := calldataload(add(ptr, 32))
            yHi := calldataload(add(ptr, 64))
            yLo := calldataload(add(ptr, 96))
        }
        if ((xHi >> 128) != 0 || (yHi >> 128) != 0) return (pk48, false);
        if (!_ltP(xHi, xLo) || !_ltP(yHi, yLo)) return (pk48, false);
        if ((xHi | xLo | yHi | yLo) == 0) return (pk48, false);

        // Compute y * 2 >= P for compressed lexicographic sign flag (0x20)
        uint256 twoLo = yLo << 1;
        uint256 twoHi = (yHi << 1) | (yLo >> 255);
        bool signBit = (twoHi > P_HI) || (twoHi == P_HI && twoLo >= P_LO);

        uint256 leadFlag = uint256(0x80 | (signBit ? 0x20 : 0x00)) << 120;
        uint256 taggedXHi = xHi | leadFlag;
        pk48 = abi.encodePacked(uint128(taggedXHi), xLo);
        return (pk48, true);
    }

    function _ltP(uint256 hi, uint256 lo) private pure returns (bool) {
        return hi < P_HI || (hi == P_HI && lo < P_LO);
    }

    /**
     * @notice RFC 9380 `hash_to_curve` for BLS12-381 G2 with Ethereum Consensus DST:
     *         `BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_`
     */
    function hashToCurveG2(bytes32 msg32) internal view returns (bytes memory g2Out) {
        // DST (43 bytes): "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_"
        // DST_prime (44 bytes) = DST || 0x2b
        bytes memory dstPrime = abi.encodePacked(
            "BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_",
            bytes1(0x2b)
        );
        // b_0 = sha256(Z_pad(64) || msg(32) || 0x0100 || 0x00 || DST_prime(44)) -> 143 bytes
        bytes memory msgPrime = abi.encodePacked(
            new bytes(64),
            msg32,
            bytes2(0x0100),
            bytes1(0x00),
            dstPrime
        );
        bytes32 b0 = sha256(msgPrime);

        bytes32[] memory bBlocks = new bytes32[](8);
        bBlocks[0] = sha256(abi.encodePacked(b0, bytes1(0x01), dstPrime));
        for (uint256 i = 1; i < 8; i++) {
            bBlocks[i] = sha256(abi.encodePacked(b0 ^ bBlocks[i - 1], bytes1(uint8(i + 1)), dstPrime));
        }

        // Convert 4 x 64-byte big-endian uniform blocks modulo P -> two Fp2 scalars u0, u1 (128B each)
        bytes memory fp2_0 = abi.encodePacked(
            _modP64(bBlocks[0], bBlocks[1]),
            _modP64(bBlocks[2], bBlocks[3])
        );
        bytes memory fp2_1 = abi.encodePacked(
            _modP64(bBlocks[4], bBlocks[5]),
            _modP64(bBlocks[6], bBlocks[7])
        );

        bytes memory q0 = _blsMapFp2ToG2(fp2_0);
        bytes memory q1 = _blsMapFp2ToG2(fp2_1);
        g2Out = _blsG2Add(q0, q1);
    }

    function _modP64(bytes32 hi32, bytes32 lo32) private view returns (bytes memory out64) {
        // Precompile 0x05 modexp: base(64B) ^ 1 mod P(48B) -> 48B right-aligned inside 64B zero-padded buffer
        // EIP-198 modexp layout: Bsize(64) | Esize(1) | Msize(48) | B(64B) | E(1B=0x01) | M(48B=P)
        bytes memory inBuf = abi.encodePacked(
            uint256(64),
            uint256(1),
            uint256(48),
            hi32,
            lo32,
            bytes1(0x01),
            uint128(P_HI),
            P_LO
        );
        out64 = new bytes(64);
        bool ok;
        assembly {
            // Write 48B modexp result into out64[16..64) so leading 16 bytes remain zero (EIP-2537 Fp)
            ok := staticcall(sub(gas(), 2000), 5, add(inBuf, 32), mload(inBuf), add(out64, 48), 48)
        }
        if (!ok) revert BlsPrecompileFailed(5);
    }

    function _blsG1Msm(bytes memory input) private view returns (bytes memory out128) {
        out128 = new bytes(128);
        bool ok;
        assembly {
            ok := staticcall(sub(gas(), 2000), 0x0c, add(input, 32), mload(input), add(out128, 32), 128)
        }
        if (!ok) revert BlsPrecompileFailed(0x0c);
    }

    function _blsMapFp2ToG2(bytes memory fp2_128) private view returns (bytes memory g2Out256) {
        g2Out256 = new bytes(256);
        bool ok;
        assembly {
            ok := staticcall(sub(gas(), 2000), 0x11, add(fp2_128, 32), 128, add(g2Out256, 32), 256)
        }
        if (!ok) revert BlsPrecompileFailed(0x11);
    }

    function _blsG2Add(bytes memory a256, bytes memory b256) private view returns (bytes memory g2Out256) {
        bytes memory input = abi.encodePacked(a256, b256);
        g2Out256 = new bytes(256);
        bool ok;
        assembly {
            ok := staticcall(sub(gas(), 2000), 0x0d, add(input, 32), 512, add(g2Out256, 32), 256)
        }
        if (!ok) revert BlsPrecompileFailed(0x0d);
    }

    function _blsPairingCheck(
        bytes memory aggPk128,
        bytes memory msgG2_256,
        bytes calldata sigG2_256
    ) private view returns (bool valid) {
        // Pair 1: (aggPk, H(signingRoot)), Pair 2: (-G1, aggSig) -> 768B exact
        bytes memory input = abi.encodePacked(
            aggPk128,
            msgG2_256,
            uint128(0),
            uint128(NEG_G1_X_HI),
            NEG_G1_X_LO,
            uint128(0),
            uint128(NEG_G1_Y_HI),
            NEG_G1_Y_LO,
            sigG2_256
        );
        bytes32[1] memory outWord;
        bool ok;
        assembly {
            ok := staticcall(sub(gas(), 2000), 0x0f, add(input, 32), 768, outWord, 32)
        }
        if (!ok) revert BlsPrecompileFailed(0x0f);
        return outWord[0] == bytes32(uint256(1));
    }

    function _sha256Pair(bytes32 a, bytes32 b) private view returns (bytes32 res) {
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, a)
            mstore(add(ptr, 32), b)
            let ok := staticcall(sub(gas(), 2000), 2, ptr, 64, ptr, 32)
            if iszero(ok) { revert(0, 0) }
            res := mload(ptr)
        }
    }

    function _sha256Padded48(bytes calldata data48) private view returns (bytes32 res) {
        assembly {
            let ptr := mload(0x40)
            calldatacopy(ptr, data48.offset, 48)
            mstore(add(ptr, 48), 0)
            let ok := staticcall(sub(gas(), 2000), 2, ptr, 64, ptr, 32)
            if iszero(ok) { revert(0, 0) }
            res := mload(ptr)
        }
    }

    function _sha256Padded64(bytes memory data48) private view returns (bytes32 res) {
        assembly {
            let ptr := mload(0x40)
            mstore(ptr, mload(add(data48, 32)))
            mstore(add(ptr, 32), mload(add(data48, 64)))
            mstore(add(ptr, 48), 0)
            let ok := staticcall(sub(gas(), 2000), 2, ptr, 64, ptr, 32)
            if iszero(ok) { revert(0, 0) }
            res := mload(ptr)
        }
    }
}
