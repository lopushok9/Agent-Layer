// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {RewardToken} from "../src/RewardToken.sol";

interface Vm {
    function addr(uint256 key) external returns (address);
    function sign(uint256 key, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function prank(address who) external;
    function expectRevert(bytes4 selector) external;
    function warp(uint256 t) external;
    function etch(address who, bytes calldata code) external;
}

/// Minimal ERC-1271 wallet owned by an EOA key.
contract Wallet1271 {
    address internal immutable owner;
    constructor(address owner_) { owner = owner_; }
    function isValidSignature(bytes32 digest, bytes calldata sig) external view returns (bytes4) {
        (bytes32 r, bytes32 s) = abi.decode(sig[:64], (bytes32, bytes32));
        uint8 v = uint8(sig[64]);
        return ecrecover(digest, v, r, s) == owner ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

contract RewardTokenTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 internal constant SIGNER_KEY = 0xA11CE;
    uint256 internal constant USER_KEY = 0xB0B;
    address internal constant OWNER = address(0x0D09);
    RewardToken internal token;
    address internal user;

    function setUp() public {
        token = new RewardToken(OWNER, vm.addr(SIGNER_KEY));
        user = vm.addr(USER_KEY);
        vm.warp(1_000_000);
    }

    function _digest(bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
    }

    function _sig(uint256 key, bytes32 digest) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _voucher(address account, uint256 cumulative) internal returns (bytes memory) {
        return _sig(SIGNER_KEY, _digest(keccak256(abi.encode(token.CLAIM_TYPEHASH(), account, cumulative))));
    }

    function _auth(address from, address to, uint256 value, bytes32 nonce) internal view returns (bytes32) {
        return _digest(keccak256(abi.encode(token.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, to, value, 0, 2_000_000, nonce)));
    }

    function testOwnerMints() public {
        vm.prank(OWNER);
        token.mint(user, 5e18);
        require(token.balanceOf(user) == 5e18 && token.totalSupply() == 5e18, "minted");
    }

    function testOthersCannotMint() public {
        vm.expectRevert(RewardToken.NotOwner.selector);
        token.mint(user, 1);
    }

    function testCumulativeVoucherMintsOnlyTheDifference() public {
        token.claim(user, 100e18, _voucher(user, 100e18));
        require(token.balanceOf(user) == 100e18, "first claim");
        bytes memory again = _voucher(user, 100e18);
        vm.expectRevert(RewardToken.NothingToClaim.selector);
        token.claim(user, 100e18, again);
        token.claim(user, 250e18, _voucher(user, 250e18));
        require(token.balanceOf(user) == 250e18 && token.claimed(user) == 250e18, "second claim mints 150");
    }

    function testVoucherFromWrongSignerOrForOtherAccountFails() public {
        bytes memory bad = _sig(USER_KEY, _digest(keccak256(abi.encode(token.CLAIM_TYPEHASH(), user, 1e18))));
        vm.expectRevert(RewardToken.InvalidSignature.selector);
        token.claim(user, 1e18, bad);
        bytes memory forUser = _voucher(user, 1e18);
        vm.expectRevert(RewardToken.InvalidSignature.selector);
        token.claim(address(0xCAFE), 1e18, forUser);
    }

    function testOwnerRotatesSigner() public {
        vm.prank(OWNER);
        token.setSigner(vm.addr(USER_KEY));
        bytes memory old = _voucher(user, 1e18);
        vm.expectRevert(RewardToken.InvalidSignature.selector);
        token.claim(user, 1e18, old);
    }

    function testTransfersAreFree() public {
        vm.prank(OWNER);
        token.mint(user, 10e18);
        vm.prank(user);
        token.transfer(address(0xCAFE), 4e18);
        require(token.balanceOf(address(0xCAFE)) == 4e18, "transfer");
    }

    function testEoaTransferWithAuthorizationBothForms() public {
        vm.prank(OWNER);
        token.mint(user, 10e18);
        bytes32 d = _auth(user, address(0xCAFE), 3e18, bytes32(uint256(1)));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(USER_KEY, d);
        token.transferWithAuthorization(user, address(0xCAFE), 3e18, 0, 2_000_000, bytes32(uint256(1)), v, r, s);
        require(token.balanceOf(address(0xCAFE)) == 3e18, "vrs form");
        vm.expectRevert(RewardToken.AuthorizationUsedAlready.selector);
        token.transferWithAuthorization(user, address(0xCAFE), 3e18, 0, 2_000_000, bytes32(uint256(1)), v, r, s);
        bytes memory sig = _sig(USER_KEY, _auth(user, address(0xCAFE), 2e18, bytes32(uint256(2))));
        token.transferWithAuthorization(user, address(0xCAFE), 2e18, 0, 2_000_000, bytes32(uint256(2)), sig);
        require(token.balanceOf(address(0xCAFE)) == 5e18 && token.authorizationState(user, bytes32(uint256(2))), "bytes form");
    }

    function testSmartAccountPaysWithErc1271() public {
        Wallet1271 wallet = new Wallet1271(vm.addr(USER_KEY));
        token.claim(address(wallet), 1000e18, _voucher(address(wallet), 1000e18));
        bytes memory sig = _sig(USER_KEY, _auth(address(wallet), address(0xCAFE), 1000e18, bytes32(uint256(7))));
        token.transferWithAuthorization(address(wallet), address(0xCAFE), 1000e18, 0, 2_000_000, bytes32(uint256(7)), sig);
        require(token.balanceOf(address(0xCAFE)) == 1000e18, "1271 payment");
        bytes memory forged = _sig(SIGNER_KEY, _auth(address(wallet), address(0xCAFE), 1, bytes32(uint256(8))));
        vm.expectRevert(RewardToken.InvalidSignature.selector);
        token.transferWithAuthorization(address(wallet), address(0xCAFE), 1, 0, 2_000_000, bytes32(uint256(8)), forged);
    }

    function testDelegatedEoaSignerStillUsesEcdsa() public {
        // EIP-7702 delegated EOAs have code but still sign with their key.
        vm.etch(vm.addr(SIGNER_KEY), hex"6080");
        token.claim(user, 1e18, _voucher(user, 1e18));
        require(token.balanceOf(user) == 1e18, "delegated signer voucher");
    }

    function testExpiredAuthorizationFails() public {
        vm.prank(OWNER);
        token.mint(user, 1e18);
        bytes memory sig = _sig(USER_KEY, _auth(user, address(0xCAFE), 1, bytes32(uint256(3))));
        vm.warp(2_000_000);
        vm.expectRevert(RewardToken.AuthorizationExpired.selector);
        token.transferWithAuthorization(user, address(0xCAFE), 1, 0, 2_000_000, bytes32(uint256(3)), sig);
    }
}
