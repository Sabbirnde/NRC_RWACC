// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title EthereumMptProofVerifier
 * @notice Pure-Solidity RLP decoder and EIP-1186 Ethereum Merkle Patricia Trie (MPT)
 *         account and storage proof verifier against a synced L1 execution `stateRoot`.
 *         Supports branch, extension, and leaf nodes, inline sub-nodes, single-step
 *         account+slot verification, shared `storageRoot` multi-slot verification,
 *         and empty-slot non-inclusion proofs.
 */
library EthereumMptProofVerifier {
    error MptInvalidProof();
    error RlpInvalidEncoding();

    struct RlpItem {
        uint256 payloadOffset;
        uint256 payloadLen;
        uint256 rawOffset;
        uint256 totalLen;
        bool isList;
    }

    struct DecodedList {
        uint256[17] offsets;
        uint256[17] lengths;
        uint256[17] rawOffsets;
        uint256[17] totalLengths;
        bool[17] isLists;
        uint256 count;
    }

    struct TrieStepResult {
        bool done;
        bool exists;
        bytes value;
        bytes32 nextHash;
        uint256 nextNibbleIdx;
    }

    /**
     * @notice Verifies an Ethereum account inside `stateRoot` via EIP-1186 `accountProof`
     *         and returns its MPT `storageRoot`.
     */
    function verifyAccountStorageRoot(
        bytes32 stateRoot,
        address account,
        bytes[] calldata accountProof
    ) internal pure returns (bytes32 storageRoot) {
        bytes32 accountKey = keccak256(abi.encodePacked(account));
        (bool accExists, bytes memory accRlp) = _verifyTrieProof(
            stateRoot,
            accountKey,
            accountProof
        );
        if (!accExists) revert MptInvalidProof();

        // Ethereum account RLP = [nonce, balance, storageRoot, codeHash]
        bytes memory storageRootBytes = _extractListItemPayload(accRlp, 2);
        if (storageRootBytes.length != 32) revert MptInvalidProof();
        assembly {
            storageRoot := mload(add(storageRootBytes, 32))
        }
    }

    /**
     * @notice Verifies a storage slot against `storageRoot` using EIP-1186 `storageProof`.
     * @return exists True if storage slot has a non-empty entry; false on proven exclusion.
     * @return value  Decoded `uint256` storage value (0 when `exists == false`).
     */
    function verifyStorageSlot(
        bytes32 storageRoot,
        bytes32 slotKey,
        bytes[] calldata storageProof
    ) internal pure returns (bool exists, uint256 value) {
        // Empty trie root = keccak256(0x80)
        if (
            storageRoot ==
            0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421
        ) {
            return (false, 0);
        }

        bytes32 storagePathKey = keccak256(abi.encodePacked(slotKey));
        (bool slotExists, bytes memory slotRlpValue) = _verifyTrieProof(
            storageRoot,
            storagePathKey,
            storageProof
        );
        if (!slotExists || slotRlpValue.length == 0) {
            return (false, 0);
        }

        // Storage leaf value is the RLP-encoded minimal big-endian representation of uint256.
        RlpItem memory decodedVal = _inspectRlp(slotRlpValue, 0);
        if (decodedVal.isList || decodedVal.totalLen != slotRlpValue.length || decodedVal.payloadLen > 32) {
            revert MptInvalidProof();
        }

        value = _bytesToUint256(slotRlpValue, decodedVal.payloadOffset, decodedVal.payloadLen);
        return (value != 0, value);
    }

    /**
     * @notice Verifies both account `storageRoot` and a single storage slot in one call.
     */
    function verifyAccountAndStorageSlot(
        bytes32 stateRoot,
        address account,
        bytes32 slotKey,
        bytes[] calldata accountProof,
        bytes[] calldata storageProof
    ) internal pure returns (bool exists, uint256 value) {
        bytes32 storageRoot = verifyAccountStorageRoot(stateRoot, account, accountProof);
        return verifyStorageSlot(storageRoot, slotKey, storageProof);
    }

    function _verifyTrieProof(
        bytes32 expectedRoot,
        bytes32 hashedKey,
        bytes[] calldata proof
    ) private pure returns (bool exists, bytes memory value) {
        require(proof.length > 0, "MPT: empty proof");

        bytes32 expectedHash = expectedRoot;
        uint256 nibbleIdx = 0;

        for (uint256 depth = 0; depth < proof.length; depth++) {
            bytes memory node = proof[depth];
            require(keccak256(node) == expectedHash, "MPT: node hash mismatch");

            DecodedList memory list = _decodeTopList(node);
            bool isLast = depth == proof.length - 1;

            TrieStepResult memory step;
            if (list.count == 17) {
                step = _stepBranchNode(node, list, hashedKey, nibbleIdx, isLast);
            } else if (list.count == 2) {
                step = _stepKvNode(node, list, hashedKey, nibbleIdx, isLast);
            } else {
                revert MptInvalidProof();
            }
            if (step.done) {
                return (step.exists, step.value);
            }
            expectedHash = step.nextHash;
            nibbleIdx = step.nextNibbleIdx;
        }

        revert MptInvalidProof();
    }

    function _stepBranchNode(
        bytes memory node,
        DecodedList memory list,
        bytes32 hashedKey,
        uint256 nibbleIdx,
        bool isLast
    ) private pure returns (TrieStepResult memory res) {
        if (nibbleIdx == 64) {
            if (!isLast) revert MptInvalidProof();
            res.done = true;
            res.value = _slice(node, list.offsets[16], list.lengths[16]);
            res.exists = res.value.length > 0;
            res.nextNibbleIdx = 64;
            return res;
        }

        uint8 nib = _getNibble(hashedKey, nibbleIdx);
        res.nextNibbleIdx = nibbleIdx + 1;

        if (list.lengths[nib] == 0 && !list.isLists[nib]) {
            if (!isLast) revert MptInvalidProof();
            res.done = true;
            res.exists = false;
            return res;
        }

        if (isLast) revert MptInvalidProof();
        if (list.isLists[nib]) {
            res.nextHash = _keccakSlice(node, list.rawOffsets[nib], list.totalLengths[nib]);
        } else {
            if (list.lengths[nib] != 32) revert MptInvalidProof();
            res.nextHash = _bytesToBytes32(node, list.offsets[nib]);
        }
    }

    function _stepKvNode(
        bytes memory node,
        DecodedList memory list,
        bytes32 hashedKey,
        uint256 nibbleIdx,
        bool isLast
    ) private pure returns (TrieStepResult memory res) {
        (bool isLeaf, uint8[] memory nodeNibs) = _decodeHpNibbles(
            _slice(node, list.offsets[0], list.lengths[0])
        );
        uint256 rem = 64 - nibbleIdx;

        if (isLeaf) {
            if (!isLast) revert MptInvalidProof();
            res.done = true;
            if (nodeNibs.length != rem) {
                return res;
            }
            for (uint256 i = 0; i < nodeNibs.length; i++) {
                if (nodeNibs[i] != _getNibble(hashedKey, nibbleIdx + i)) {
                    return res;
                }
            }
            res.exists = true;
            res.value = _slice(node, list.offsets[1], list.lengths[1]);
            res.nextNibbleIdx = 64;
            return res;
        }

        if (nodeNibs.length > rem) {
            if (!isLast) revert MptInvalidProof();
            res.done = true;
            return res;
        }
        for (uint256 i = 0; i < nodeNibs.length; i++) {
            if (nodeNibs[i] != _getNibble(hashedKey, nibbleIdx + i)) {
                if (!isLast) revert MptInvalidProof();
                res.done = true;
                return res;
            }
        }

        if (isLast) revert MptInvalidProof();
        res.nextNibbleIdx = nibbleIdx + nodeNibs.length;
        if (list.isLists[1]) {
            res.nextHash = _keccakSlice(node, list.rawOffsets[1], list.totalLengths[1]);
        } else {
            if (list.lengths[1] != 32) revert MptInvalidProof();
            res.nextHash = _bytesToBytes32(node, list.offsets[1]);
        }
    }

    function _extractListItemPayload(bytes memory rlpBytes, uint256 targetIndex)
        private
        pure
        returns (bytes memory)
    {
        DecodedList memory list = _decodeTopList(rlpBytes);
        if (targetIndex >= list.count) revert MptInvalidProof();
        return _slice(rlpBytes, list.offsets[targetIndex], list.lengths[targetIndex]);
    }

    function _decodeTopList(bytes memory data) private pure returns (DecodedList memory list) {
        RlpItem memory top = _inspectRlp(data, 0);
        if (!top.isList || top.totalLen != data.length) revert RlpInvalidEncoding();

        uint256 pos = top.payloadOffset;
        uint256 end = pos + top.payloadLen;
        while (pos < end) {
            if (list.count >= 17) revert RlpInvalidEncoding();
            RlpItem memory item = _inspectRlp(data, pos);
            uint256 idx = list.count;
            list.offsets[idx] = item.payloadOffset;
            list.lengths[idx] = item.payloadLen;
            list.rawOffsets[idx] = item.rawOffset;
            list.totalLengths[idx] = item.totalLen;
            list.isLists[idx] = item.isList;
            pos += item.totalLen;
            list.count = idx + 1;
        }
        if (pos != end) revert RlpInvalidEncoding();
    }

    function _inspectRlp(bytes memory data, uint256 offset) private pure returns (RlpItem memory) {
        if (offset >= data.length) revert RlpInvalidEncoding();
        uint8 b0 = uint8(data[offset]);

        if (b0 < 0x80) {
            return RlpItem({
                payloadOffset: offset,
                payloadLen: 1,
                rawOffset: offset,
                totalLen: 1,
                isList: false
            });
        }
        if (b0 <= 0xb7) {
            uint256 len = b0 - 0x80;
            if (offset + 1 + len > data.length) revert RlpInvalidEncoding();
            return RlpItem({
                payloadOffset: offset + 1,
                payloadLen: len,
                rawOffset: offset,
                totalLen: 1 + len,
                isList: false
            });
        }
        if (b0 <= 0xbf) {
            uint256 lenOfLen = b0 - 0xb7;
            if (offset + 1 + lenOfLen > data.length) revert RlpInvalidEncoding();
            uint256 len = _bytesToUint256(data, offset + 1, lenOfLen);
            if (offset + 1 + lenOfLen + len > data.length) revert RlpInvalidEncoding();
            return RlpItem({
                payloadOffset: offset + 1 + lenOfLen,
                payloadLen: len,
                rawOffset: offset,
                totalLen: 1 + lenOfLen + len,
                isList: false
            });
        }
        if (b0 <= 0xf7) {
            uint256 len = b0 - 0xc0;
            if (offset + 1 + len > data.length) revert RlpInvalidEncoding();
            return RlpItem({
                payloadOffset: offset + 1,
                payloadLen: len,
                rawOffset: offset,
                totalLen: 1 + len,
                isList: true
            });
        }
        uint256 lenOfLenList = b0 - 0xf7;
        if (offset + 1 + lenOfLenList > data.length) revert RlpInvalidEncoding();
        uint256 lenList = _bytesToUint256(data, offset + 1, lenOfLenList);
        if (offset + 1 + lenOfLenList + lenList > data.length) revert RlpInvalidEncoding();
        return RlpItem({
            payloadOffset: offset + 1 + lenOfLenList,
            payloadLen: lenList,
            rawOffset: offset,
            totalLen: 1 + lenOfLenList + lenList,
            isList: true
        });
    }

    function _decodeHpNibbles(bytes memory hp)
        private
        pure
        returns (bool isLeaf, uint8[] memory nibbles)
    {
        if (hp.length == 0) revert MptInvalidProof();
        uint8 firstByte = uint8(hp[0]);
        uint8 flag = firstByte >> 4;
        isLeaf = (flag == 2 || flag == 3);
        bool isOdd = (flag == 1 || flag == 3);

        uint256 nibCount = (hp.length - 1) * 2 + (isOdd ? 1 : 0);
        nibbles = new uint8[](nibCount);
        uint256 idx = 0;

        if (isOdd) {
            nibbles[0] = firstByte & 0x0f;
            idx = 1;
        }
        for (uint256 i = 1; i < hp.length; i++) {
            uint8 b = uint8(hp[i]);
            nibbles[idx] = b >> 4;
            nibbles[idx + 1] = b & 0x0f;
            idx += 2;
        }
    }

    function _getNibble(bytes32 key, uint256 nibbleIndex) private pure returns (uint8) {
        uint8 b = uint8(key[nibbleIndex >> 1]);
        return (nibbleIndex & 1) == 0 ? (b >> 4) : (b & 0x0f);
    }

    function _slice(bytes memory data, uint256 start, uint256 len)
        private
        pure
        returns (bytes memory out)
    {
        out = new bytes(len);
        for (uint256 i = 0; i < len; i++) {
            out[i] = data[start + i];
        }
    }

    function _keccakSlice(bytes memory data, uint256 start, uint256 len)
        private
        pure
        returns (bytes32 h)
    {
        if (start + len > data.length) revert MptInvalidProof();
        assembly {
            h := keccak256(add(add(data, 32), start), len)
        }
    }

    function _bytesToBytes32(bytes memory data, uint256 offset) private pure returns (bytes32 val) {
        if (offset + 32 > data.length) revert MptInvalidProof();
        assembly {
            val := mload(add(add(data, 32), offset))
        }
    }

    function _bytesToUint256(bytes memory data, uint256 offset, uint256 len)
        private
        pure
        returns (uint256 val)
    {
        if (len > 32 || offset + len > data.length) revert RlpInvalidEncoding();
        for (uint256 i = 0; i < len; i++) {
            val = (val << 8) | uint8(data[offset + i]);
        }
    }
}
