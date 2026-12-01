// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "../contracts/wsXMR.sol";
import "../contracts/Create2Deployer.sol";

/// @notice Shared CREATE2 vanity deployment helper for wsXMR.
/// @dev The salt is mined off-chain, then revalidated on-chain before CREATE2.
abstract contract VanityWsxmrDeployer is Script {
    function _deployVanityWsxmr(address initialDeployer) internal returns (wsXMR) {
        require(initialDeployer != address(0), "zero initial deployer");

        Create2Deployer create2Deployer = new Create2Deployer();
        console.log("wsXMR CREATE2 deployer:", address(create2Deployer));

        bytes memory bytecode = abi.encodePacked(type(wsXMR).creationCode, abi.encode(initialDeployer));

        string[] memory inputs = new string[](5);
        inputs[0] = "node";
        inputs[1] = "scripts/mineVanitySalt.js";
        inputs[2] = vm.toString(address(create2Deployer));
        inputs[3] = vm.toString(keccak256(bytecode));
        inputs[4] = "b00f";

        bytes memory res = vm.ffi(inputs);
        string memory saltText = _trimVanity(string(res));
        bytes memory saltBytes = bytes(saltText);
        require(saltBytes.length > 5, "empty vanity salt output");
        require(
            saltBytes[0] == "s" && saltBytes[1] == "a" && saltBytes[2] == "l" && saltBytes[3] == "t"
                && saltBytes[4] == ":",
            "invalid vanity salt output"
        );
        bytes memory decimalSalt = new bytes(saltBytes.length - 5);
        for (uint256 i = 5; i < saltBytes.length; i++) {
            decimalSalt[i - 5] = saltBytes[i];
        }
        uint256 saltUint = vm.parseUint(string(decimalSalt));
        bytes32 salt = bytes32(saltUint);

        address predicted = create2Deployer.computeAddress(salt, bytecode);
        require(_hasB00fPrefix(predicted), "mined salt does not produce B00F wsXMR");

        address deployed = create2Deployer.deploy(salt, bytecode);
        require(deployed == predicted, "CREATE2 address mismatch");
        require(_hasB00fPrefix(deployed), "wsXMR address missing B00F prefix");

        console.log("wsXMR deployed at:", deployed);
        console.log("wsXMR vanity salt:", saltUint);
        console.log("wsXMR vanity salt bytes32:");
        console.logBytes32(salt);
        console.log("wsXMR initial deployer:", initialDeployer);

        return wsXMR(deployed);
    }

    function _hasB00fPrefix(address a) internal pure returns (bool) {
        return (uint160(a) >> 144) == 0xB00F;
    }

    function _trimVanity(string memory str) internal pure returns (string memory) {
        bytes memory b = bytes(str);
        uint256 start = 0;
        uint256 end = b.length;
        while (start < end && (b[start] == 0x20 || b[start] == 0x0a || b[start] == 0x0d || b[start] == 0x09)) {
            start++;
        }
        while (end > start && (b[end - 1] == 0x20 || b[end - 1] == 0x0a || b[end - 1] == 0x0d || b[end - 1] == 0x09)) {
            end--;
        }
        bytes memory out = new bytes(end - start);
        for (uint256 i = 0; i < end - start; i++) {
            out[i] = b[start + i];
        }
        return string(out);
    }
}
