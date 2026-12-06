// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {SurplusCollector} from "../src/SurplusCollector.sol";

interface Vm {
    function deal(address who, uint256 amount) external;
    function expectRevert(bytes calldata revertData) external;
}

contract MockToken {
    mapping(address => uint256) public balanceOf;
    bool internal immutable returnsBool;

    constructor(bool returnsBool_) {
        returnsBool = returnsBool_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    // Returns bool like a standard ERC-20, or nothing like USDT.
    fallback() external {
        require(msg.sig == 0xa9059cbb, "unsupported");
        (address to, uint256 amount) = abi.decode(msg.data[4:], (address, uint256));
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (returnsBool) {
            assembly {
                mstore(0, 1)
                return(0, 32)
            }
        }
    }
}

contract EthReceiver {
    receive() external payable {}
}

contract SurplusCollectorTest {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant TREASURY = address(0xBEEF);
    SurplusCollector internal collector;
    MockToken internal token;

    function setUp() public {
        collector = new SurplusCollector(TREASURY);
        token = new MockToken(true);
    }

    function _eq(uint256 a, uint256 b, string memory what) internal pure {
        require(a == b, what);
    }

    function testSurplusGoesToTreasury() public {
        token.mint(address(collector), 1_050);
        (uint256 toAccount, uint256 toTreasury) = collector.settle(address(token), 1_000, 990, 10_000);
        _eq(toAccount, 1_000, "account gets expected");
        _eq(toTreasury, 50, "treasury gets surplus");
        _eq(token.balanceOf(address(this)), 1_000, "account balance");
        _eq(token.balanceOf(TREASURY), 50, "treasury balance");
        _eq(token.balanceOf(address(collector)), 0, "collector emptied");
    }

    function testPartialShareLeavesRestOfSurplusToAccount() public {
        token.mint(address(collector), 1_100);
        (uint256 toAccount, uint256 toTreasury) = collector.settle(address(token), 1_000, 990, 5_000);
        _eq(toTreasury, 50, "half the surplus");
        _eq(toAccount, 1_050, "expected plus other half");
    }

    function testBelowExpectedAllGoesToAccount() public {
        token.mint(address(collector), 995);
        (uint256 toAccount, uint256 toTreasury) = collector.settle(address(token), 1_000, 990, 10_000);
        _eq(toAccount, 995, "account gets everything");
        _eq(toTreasury, 0, "no surplus");
        _eq(token.balanceOf(TREASURY), 0, "treasury untouched");
    }

    function testRevertsBelowMinimum() public {
        token.mint(address(collector), 989);
        vm.expectRevert(abi.encodeWithSelector(SurplusCollector.BelowMinimum.selector, 989, 990));
        collector.settle(address(token), 1_000, 990, 10_000);
    }

    function testRejectsInvalidTerms() public {
        token.mint(address(collector), 1_000);
        vm.expectRevert(abi.encodeWithSelector(SurplusCollector.InvalidTerms.selector));
        collector.settle(address(token), 1_000, 0, 10_000);
        vm.expectRevert(abi.encodeWithSelector(SurplusCollector.InvalidTerms.selector));
        collector.settle(address(token), 1_000, 1_001, 10_000);
        vm.expectRevert(abi.encodeWithSelector(SurplusCollector.InvalidTerms.selector));
        collector.settle(address(token), 1_000, 990, 10_001);
    }

    function testTokenWithoutReturnValue() public {
        MockToken usdtLike = new MockToken(false);
        usdtLike.mint(address(collector), 1_020);
        collector.settle(address(usdtLike), 1_000, 990, 10_000);
        _eq(usdtLike.balanceOf(address(this)), 1_000, "account");
        _eq(usdtLike.balanceOf(TREASURY), 20, "treasury");
    }

    function testNativeEth() public {
        EthReceiver account = new EthReceiver();
        vm.deal(address(collector), 1 ether + 3);
        // Call settle as `account` by forwarding through a helper.
        Caller caller = new Caller();
        (uint256 toAccount, uint256 toTreasury) = caller.settle(collector, 1 ether, 1 ether - 10);
        _eq(toAccount, 1 ether, "account eth");
        _eq(toTreasury, 3, "treasury eth");
        _eq(address(caller).balance, 1 ether, "caller received");
        _eq(TREASURY.balance, 3, "treasury received");
        _eq(address(account).balance, 0, "unrelated account untouched");
    }

    function testRejectsZeroTreasury() public {
        vm.expectRevert(abi.encodeWithSelector(SurplusCollector.ZeroTreasury.selector));
        new SurplusCollector(address(0));
    }
}

contract Caller {
    receive() external payable {}

    function settle(SurplusCollector collector, uint256 expected, uint256 minimum) external returns (uint256, uint256) {
        return collector.settle(address(0), expected, minimum, 10_000);
    }
}
