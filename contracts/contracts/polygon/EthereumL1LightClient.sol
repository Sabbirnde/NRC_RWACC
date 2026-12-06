// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "./EthereumBeaconBlsVerifier.sol";

interface IBeaconZkVerifier {
    function verifyProof(
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c,
        uint256[] calldata publicInputs
    ) external view returns (bool);
}

/**
 * @title EthereumL1LightClient
 * @notice On-chain Ethereum L1 consensus & execution-header light client deployed on Polygon PoS.
 *         Combines:
 *           1. Real on-chain Ethereum RLP execution block-header decoding and hash verification
 *              (`blockHash = keccak256(rlpHeader)`, `parentHash` linkage, `stateRoot`, `number`, `timestamp`),
 *           2. BN254 Groth16 (`ecAdd`/`ecMul`/`ecPairing`) Beacon sync-committee finality proofs
 *              bound to the active `syncCommitteeRoot` and head block, and
 *           3. Explicit on-chain confirmation-depth lag verification (`attestedHeadBlock - targetBlock + 1 >= ethFinalityDepthBlocks`).
 */
contract EthereumL1LightClient {
    struct DecodedExecutionHeader {
        bytes32 blockHash;
        bytes32 parentHash;
        bytes32 stateRoot;
        uint256 blockNumber;
        uint256 timestamp;
    }

    address public owner;
    IBeaconZkVerifier public beaconZkVerifier;
    bytes32 public syncCommitteeRoot;
    uint256 public syncCommitteePeriod;
    bytes32 public blsSyncCommitteeSszRoot;
    uint256 public blsSyncCommitteePeriod;
    uint256 public ethFinalityDepthBlocks;

    uint256 public l1FinalizedBlock;
    bytes32 public l1FinalizedBlockHash;
    uint256 public l1HeadBlock;

    mapping(uint256 => bytes32) public finalizedBlockHashes;
    mapping(uint256 => bytes32) public finalizedStateRoots;
    mapping(uint256 => uint256) public finalizedBlockTimestamps;
    mapping(uint256 => uint256) public finalizedAtPolBlock;

    event BeaconCheckpointFinalized(
        uint256 indexed ethBlockNumber,
        bytes32 indexed blockHash,
        bytes32 indexed stateRoot,
        uint256 attestedHeadBlock,
        uint256 recordedPolBlock
    );

    event BeaconBlsCheckpointFinalized(
        uint256 indexed ethBlockNumber,
        bytes32 indexed beaconHeaderRoot,
        bytes32 indexed signingRoot,
        uint256 attestedHeadBlock
    );

    event BlsSyncCommitteeConfigured(
        bytes32 indexed sszCommitteeRoot,
        uint256 indexed period
    );

    event SyncCommitteeRotated(
        bytes32 indexed oldCommitteeRoot,
        bytes32 indexed newCommitteeRoot,
        uint256 indexed newPeriod
    );

    event EthFinalityDepthUpdated(uint256 ethFinalityDepthBlocks);

    modifier onlyOwner() {
        require(msg.sender == owner, "LightClient: caller is not owner");
        _;
    }

    constructor(
        address _beaconZkVerifier,
        bytes32 _initialSyncCommitteeRoot,
        uint256 _initialPeriod,
        uint256 _ethFinalityDepthBlocks
    ) {
        require(_beaconZkVerifier != address(0), "LightClient: zero ZK verifier");
        require(_initialSyncCommitteeRoot != bytes32(0), "LightClient: zero committee root");
        require(_ethFinalityDepthBlocks >= 1, "LightClient: invalid finality depth");

        owner = msg.sender;
        beaconZkVerifier = IBeaconZkVerifier(_beaconZkVerifier);
        syncCommitteeRoot = _initialSyncCommitteeRoot;
        syncCommitteePeriod = _initialPeriod;
        ethFinalityDepthBlocks = _ethFinalityDepthBlocks;
    }

    function setEthFinalityDepth(uint256 _ethFinalityDepthBlocks) external onlyOwner {
        require(_ethFinalityDepthBlocks >= 1, "LightClient: invalid finality depth");
        ethFinalityDepthBlocks = _ethFinalityDepthBlocks;
        emit EthFinalityDepthUpdated(_ethFinalityDepthBlocks);
    }

    function setBlsSyncCommittee(
        bytes32 _blsSyncCommitteeSszRoot,
        uint256 _period
    ) external onlyOwner {
        require(_blsSyncCommitteeSszRoot != bytes32(0), "LightClient: zero BLS committee root");
        blsSyncCommitteeSszRoot = _blsSyncCommitteeSszRoot;
        blsSyncCommitteePeriod = _period;
        emit BlsSyncCommitteeConfigured(_blsSyncCommitteeSszRoot, _period);
    }

    /**
     * @notice Verifies a real Ethereum Consensus-Spec 512-validator BLS12-381 Sync-Committee
     *         signature (>= 342 / 512 quorum) + SSZ SHA-256 BeaconBlockHeader / ExecutionPayload
     *         Merkle branches via EIP-2537 precompiles (`0x0c`, `0x0d`, `0x0f`, `0x11`), anchored
     *         directly to the contiguous RLP header chain `[target ... head]` (`K_ETH` lag enforced).
     */
    function submitBeaconBls12381HeaderChain(
        bytes[] calldata rlpHeaders,
        uint256 targetIndex,
        EthereumBeaconBlsVerifier.BeaconBlsAttestation calldata blsAtt
    ) external {
        require(blsSyncCommitteeSszRoot != bytes32(0), "LightClient: BLS committee unconfigured");
        require(rlpHeaders.length >= ethFinalityDepthBlocks, "LightClient: chain shorter than K_ETH");
        require(targetIndex < rlpHeaders.length, "LightClient: invalid targetIndex");

        DecodedExecutionHeader[] memory decoded = new DecodedExecutionHeader[](rlpHeaders.length);
        for (uint256 i = 0; i < rlpHeaders.length; i++) {
            decoded[i] = decodeExecutionHeader(rlpHeaders[i]);
            require(decoded[i].blockNumber >= 1, "LightClient: genesis header disallowed");
            if (i > 0) {
                require(
                    decoded[i].blockNumber == decoded[i - 1].blockNumber + 1,
                    "LightClient: non-contiguous blockNumber"
                );
                require(
                    decoded[i].parentHash == decoded[i - 1].blockHash,
                    "LightClient: broken parentHash link"
                );
            }
        }

        DecodedExecutionHeader memory headHdr = decoded[rlpHeaders.length - 1];
        DecodedExecutionHeader memory targetHdr = decoded[targetIndex];
        require(
            (headHdr.blockNumber - targetHdr.blockNumber + 1) >= ethFinalityDepthBlocks,
            "LightClient: insufficient L1 finality lag"
        );
        require(
            uint256(blsAtt.executionBlockNumber) == headHdr.blockNumber &&
                blsAtt.executionBlockHash == headHdr.blockHash &&
                blsAtt.executionStateRoot == headHdr.stateRoot,
            "LightClient: SSZ execution payload mismatch"
        );

        (bytes32 beaconHeaderRoot, bytes32 signingRoot) =
            EthereumBeaconBlsVerifier.verifyMainnetBeaconBls(blsSyncCommitteeSszRoot, blsAtt);

        for (uint256 i = 0; i <= targetIndex; i++) {
            if ((headHdr.blockNumber - decoded[i].blockNumber + 1) >= ethFinalityDepthBlocks) {
                _recordFinalizedHeader(decoded[i], headHdr.blockNumber);
            }
        }

        emit BeaconBlsCheckpointFinalized(
            targetHdr.blockNumber,
            beaconHeaderRoot,
            signingRoot,
            headHdr.blockNumber
        );
    }

    /**
     * @notice Verifies a BN254 Beacon sync-committee finality proof attesting that `attestedHeadHash`
     *         (at height `attestedHeadBlock`) finalizes `rlpTargetHeader` with lag >= `ethFinalityDepthBlocks`,
     *         and decodes `(blockNumber, blockHash, stateRoot, timestamp)` strictly from the real RLP header.
     */
    function submitBeaconFinalizedCheckpoint(
        bytes calldata rlpTargetHeader,
        uint256 attestedHeadBlock,
        bytes32 attestedHeadHash,
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c
    ) external {
        require(attestedHeadHash != bytes32(0), "LightClient: zero head hash");
        DecodedExecutionHeader memory hdr = decodeExecutionHeader(rlpTargetHeader);
        require(hdr.blockNumber >= 1 && attestedHeadBlock >= 1, "LightClient: invalid block number");
        require(
            attestedHeadBlock >= hdr.blockNumber &&
                (attestedHeadBlock - hdr.blockNumber + 1) >= ethFinalityDepthBlocks,
            "LightClient: insufficient L1 finality lag"
        );

        _verifyBeaconProof(
            attestedHeadHash,
            hdr.blockHash,
            attestedHeadBlock,
            hdr.blockNumber,
            a,
            b,
            c
        );

        _recordFinalizedHeader(hdr, attestedHeadBlock);
    }

    /**
     * @notice Verifies a contiguous suffix chain of real Ethereum RLP block headers `[target ... head]`
     *         using on-chain `keccak256(rlp[i-1]) == header[i].parentHash` hash linkage AND a BN254
     *         Beacon sync-committee proof on the head/target checkpoint, computing `K_ETH` lag directly
     *         from the verified RLP header chain (`head.blockNumber - target.blockNumber + 1 >= ethFinalityDepthBlocks`).
     */
    function submitBeaconFinalizedHeaderChain(
        bytes[] calldata rlpHeaders,
        uint256 targetIndex,
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c
    ) external {
        require(rlpHeaders.length >= ethFinalityDepthBlocks, "LightClient: chain shorter than K_ETH");
        require(targetIndex < rlpHeaders.length, "LightClient: invalid targetIndex");

        DecodedExecutionHeader[] memory decoded = new DecodedExecutionHeader[](rlpHeaders.length);
        for (uint256 i = 0; i < rlpHeaders.length; i++) {
            decoded[i] = decodeExecutionHeader(rlpHeaders[i]);
            require(decoded[i].blockNumber >= 1, "LightClient: genesis header disallowed");
            if (i > 0) {
                require(
                    decoded[i].blockNumber == decoded[i - 1].blockNumber + 1,
                    "LightClient: non-contiguous blockNumber"
                );
                require(
                    decoded[i].parentHash == decoded[i - 1].blockHash,
                    "LightClient: broken parentHash link"
                );
            }
        }

        DecodedExecutionHeader memory headHdr = decoded[rlpHeaders.length - 1];
        DecodedExecutionHeader memory targetHdr = decoded[targetIndex];
        require(
            (headHdr.blockNumber - targetHdr.blockNumber + 1) >= ethFinalityDepthBlocks,
            "LightClient: insufficient L1 finality lag"
        );

        _verifyBeaconProof(
            headHdr.blockHash,
            targetHdr.blockHash,
            headHdr.blockNumber,
            targetHdr.blockNumber,
            a,
            b,
            c
        );

        // Anchor every header in the verified chain whose confirmation depth in `rlpHeaders` >= ethFinalityDepthBlocks
        for (uint256 i = 0; i <= targetIndex; i++) {
            if ((headHdr.blockNumber - decoded[i].blockNumber + 1) >= ethFinalityDepthBlocks) {
                _recordFinalizedHeader(decoded[i], headHdr.blockNumber);
            }
        }
    }

    /**
     * @notice Rotates the active Beacon sync-committee root using a BN254 Groth16 proof signed
     *         under the current `syncCommitteeRoot` (domain-separated via zero block fields).
     */
    function rotateSyncCommittee(
        bytes32 newSyncCommitteeRoot,
        uint256 newPeriod,
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c
    ) external {
        require(newSyncCommitteeRoot != bytes32(0), "LightClient: zero new committee root");
        require(newPeriod > syncCommitteePeriod, "LightClient: stale committee period");

        uint256 mask128 = (uint256(1) << 128) - 1;
        uint256 oldU = uint256(syncCommitteeRoot);
        uint256 newU = uint256(newSyncCommitteeRoot);

        uint256[] memory pubInputs = new uint256[](8);
        pubInputs[0] = oldU >> 128;
        pubInputs[1] = oldU & mask128;
        pubInputs[2] = newU >> 128;
        pubInputs[3] = newU & mask128;
        pubInputs[4] = syncCommitteePeriod;
        pubInputs[5] = newPeriod;
        pubInputs[6] = 0; // Domain separation from block checkpoints (>= 1)
        pubInputs[7] = 0;

        require(beaconZkVerifier.verifyProof(a, b, c, pubInputs), "LightClient: invalid rotation ZK proof");

        bytes32 prevRoot = syncCommitteeRoot;
        syncCommitteeRoot = newSyncCommitteeRoot;
        syncCommitteePeriod = newPeriod;
        emit SyncCommitteeRotated(prevRoot, newSyncCommitteeRoot, newPeriod);
    }

    function getFinalizedBlockInfo(
        uint256 ethBlockNumber,
        bytes32 expectedBlockHash
    )
        external
        view
        returns (
            bool finalized,
            bytes32 stateRoot,
            uint256 blockTimestamp,
            uint256 recordedPolBlock,
            uint256 headBlock
        )
    {
        bytes32 storedHash = finalizedBlockHashes[ethBlockNumber];
        bool ok = ethBlockNumber >= 1 &&
            expectedBlockHash != bytes32(0) &&
            storedHash == expectedBlockHash &&
            l1HeadBlock >= ethBlockNumber &&
            (l1HeadBlock - ethBlockNumber + 1) >= ethFinalityDepthBlocks;
        return (
            ok,
            finalizedStateRoots[ethBlockNumber],
            finalizedBlockTimestamps[ethBlockNumber],
            finalizedAtPolBlock[ethBlockNumber],
            l1HeadBlock
        );
    }

    function getFinalizedStateRootInfo(
        uint256 ethBlockNumber
    )
        external
        view
        returns (
            bool finalized,
            bytes32 blockHash,
            bytes32 stateRoot,
            uint256 recordedPolBlock,
            uint256 headBlock
        )
    {
        bytes32 storedHash = finalizedBlockHashes[ethBlockNumber];
        bytes32 storedRoot = finalizedStateRoots[ethBlockNumber];
        bool ok = ethBlockNumber >= 1 &&
            storedHash != bytes32(0) &&
            storedRoot != bytes32(0) &&
            l1HeadBlock >= ethBlockNumber &&
            (l1HeadBlock - ethBlockNumber + 1) >= ethFinalityDepthBlocks;
        return (ok, storedHash, storedRoot, finalizedAtPolBlock[ethBlockNumber], l1HeadBlock);
    }

    function _verifyBeaconProof(
        bytes32 attestedHeadHash,
        bytes32 targetBlockHash,
        uint256 attestedHeadBlock,
        uint256 targetBlockNumber,
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c
    ) internal view {
        uint256 mask128 = (uint256(1) << 128) - 1;
        uint256 commU = uint256(syncCommitteeRoot);
        uint256 headU = uint256(attestedHeadHash);
        uint256 targetU = uint256(targetBlockHash);

        uint256[] memory pubInputs = new uint256[](8);
        pubInputs[0] = commU >> 128;
        pubInputs[1] = commU & mask128;
        pubInputs[2] = headU >> 128;
        pubInputs[3] = headU & mask128;
        pubInputs[4] = targetU >> 128;
        pubInputs[5] = targetU & mask128;
        pubInputs[6] = attestedHeadBlock;
        pubInputs[7] = targetBlockNumber;

        require(beaconZkVerifier.verifyProof(a, b, c, pubInputs), "LightClient: invalid Beacon ZK proof");
    }

    function _recordFinalizedHeader(
        DecodedExecutionHeader memory hdr,
        uint256 attestedHeadBlock
    ) internal {
        bytes32 existingHash = finalizedBlockHashes[hdr.blockNumber];
        require(
            existingHash == bytes32(0) || existingHash == hdr.blockHash,
            "LightClient: conflicting finalized header"
        );

        finalizedBlockHashes[hdr.blockNumber] = hdr.blockHash;
        finalizedStateRoots[hdr.blockNumber] = hdr.stateRoot;
        finalizedBlockTimestamps[hdr.blockNumber] = hdr.timestamp;
        if (finalizedAtPolBlock[hdr.blockNumber] == 0) {
            finalizedAtPolBlock[hdr.blockNumber] = block.number;
        }

        if (attestedHeadBlock > l1HeadBlock) {
            l1HeadBlock = attestedHeadBlock;
        }
        if (hdr.blockNumber > l1FinalizedBlock) {
            l1FinalizedBlock = hdr.blockNumber;
            l1FinalizedBlockHash = hdr.blockHash;
        }

        emit BeaconCheckpointFinalized(
            hdr.blockNumber,
            hdr.blockHash,
            hdr.stateRoot,
            attestedHeadBlock,
            finalizedAtPolBlock[hdr.blockNumber]
        );
    }

    /**
     * @notice Decodes an RLP-encoded Ethereum execution block header (Frontier through Prague)
     *         and verifies `blockHash = keccak256(rlpHeader)`.
     */
    function decodeExecutionHeader(
        bytes memory rlpHeader
    ) public pure returns (DecodedExecutionHeader memory hdr) {
        require(rlpHeader.length >= 3, "RLP: empty header");
        hdr.blockHash = keccak256(rlpHeader);

        uint8 first = uint8(rlpHeader[0]);
        uint256 listPayloadOffset;
        uint256 listPayloadLen;
        if (first >= 0xf8) {
            uint256 lenOfLen = uint256(first) - 0xf7;
            require(1 + lenOfLen <= rlpHeader.length, "RLP: truncated header len");
            listPayloadLen = _readUint(rlpHeader, 1, lenOfLen);
            listPayloadOffset = 1 + lenOfLen;
        } else if (first >= 0xc0) {
            listPayloadLen = uint256(first) - 0xc0;
            listPayloadOffset = 1;
        } else {
            revert("RLP: header not list");
        }
        require(listPayloadOffset + listPayloadLen == rlpHeader.length, "RLP: header trailing bytes");

        uint256 pos = listPayloadOffset;
        uint256 fieldIdx = 0;
        while (pos < rlpHeader.length) {
            (uint256 itemOffset, uint256 itemLen, uint256 nextPos) = _readRlpStringItem(rlpHeader, pos);
            if (fieldIdx == 0) {
                require(itemLen == 32, "RLP: invalid parentHash len");
                hdr.parentHash = _readBytes32(rlpHeader, itemOffset);
            } else if (fieldIdx == 3) {
                require(itemLen == 32, "RLP: invalid stateRoot len");
                hdr.stateRoot = _readBytes32(rlpHeader, itemOffset);
            } else if (fieldIdx == 8) {
                require(itemLen <= 32, "RLP: invalid blockNumber len");
                hdr.blockNumber = _readUint(rlpHeader, itemOffset, itemLen);
            } else if (fieldIdx == 11) {
                require(itemLen <= 32, "RLP: invalid timestamp len");
                hdr.timestamp = _readUint(rlpHeader, itemOffset, itemLen);
            }
            pos = nextPos;
            fieldIdx += 1;
        }
        require(fieldIdx >= 15, "RLP: incomplete block header");
    }

    function _readRlpStringItem(
        bytes memory data,
        uint256 pos
    ) private pure returns (uint256 payloadOffset, uint256 payloadLen, uint256 nextPos) {
        require(pos < data.length, "RLP: out of bounds");
        uint8 b = uint8(data[pos]);
        require(b < 0xc0, "RLP: unexpected nested list");
        if (b <= 0x7f) {
            return (pos, 1, pos + 1);
        }
        if (b <= 0xb7) {
            payloadLen = uint256(b) - 0x80;
            payloadOffset = pos + 1;
        } else {
            uint256 lenOfLen = uint256(b) - 0xb7;
            require(pos + 1 + lenOfLen <= data.length, "RLP: truncated item len");
            payloadLen = _readUint(data, pos + 1, lenOfLen);
            payloadOffset = pos + 1 + lenOfLen;
        }
        nextPos = payloadOffset + payloadLen;
        require(nextPos <= data.length, "RLP: truncated item payload");
    }

    function _readUint(
        bytes memory data,
        uint256 offset,
        uint256 len
    ) private pure returns (uint256 val) {
        for (uint256 i = 0; i < len; i++) {
            val = (val << 8) | uint256(uint8(data[offset + i]));
        }
    }

    function _readBytes32(
        bytes memory data,
        uint256 offset
    ) private pure returns (bytes32 out) {
        assembly {
            out := mload(add(add(data, 32), offset))
        }
    }
}
