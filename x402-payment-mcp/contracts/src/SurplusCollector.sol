// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

interface IERC20Balance {
    function balanceOf(address account) external view returns (uint256);
}

/// @title SurplusCollector
/// @notice Receives the output of one Uniswap swap and splits it inside the same
/// transaction. The wallet's smart account batches [swap with recipient = this
/// contract, settle(...)], so tokens never rest here between transactions.
///
/// The caller receives min(received, expected) plus the part of any surplus the
/// treasury does not take; the treasury receives shareBps of everything above
/// `expected` (the output the user saw in the preview). The whole call reverts
/// when the swap delivered less than `minimum`, which makes the user's minimum
/// an on-chain guarantee independent of the router calldata.
///
/// settle pays out this contract's whole balance of `token`. Tokens sent here
/// outside a swap+settle batch are not protected: whoever settles next receives
/// them.
contract SurplusCollector {
    /// @dev address(0) denotes native ETH.
    address internal constant NATIVE = address(0);

    address public immutable treasury;

    event Settled(
        address indexed account,
        address indexed token,
        uint256 received,
        uint256 expected,
        uint256 toAccount,
        uint256 toTreasury
    );

    error ZeroTreasury();
    error InvalidTerms();
    error BelowMinimum(uint256 received, uint256 minimum);
    error TransferFailed();

    constructor(address treasury_) {
        if (treasury_ == address(0)) revert ZeroTreasury();
        treasury = treasury_;
    }

    /// @dev Universal Router pays native ETH output with a full-gas call.
    receive() external payable {}

    function settle(address token, uint256 expected, uint256 minimum, uint16 shareBps)
        external
        returns (uint256 toAccount, uint256 toTreasury)
    {
        if (minimum == 0 || minimum > expected || shareBps > 10_000) revert InvalidTerms();
        uint256 received = token == NATIVE ? address(this).balance : IERC20Balance(token).balanceOf(address(this));
        if (received < minimum) revert BelowMinimum(received, minimum);
        if (received > expected) toTreasury = (received - expected) * shareBps / 10_000;
        toAccount = received - toTreasury;
        emit Settled(msg.sender, token, received, expected, toAccount, toTreasury);
        _pay(token, treasury, toTreasury);
        _pay(token, msg.sender, toAccount);
    }

    function _pay(address token, address to, uint256 amount) private {
        if (amount == 0) return;
        bool ok;
        if (token == NATIVE) {
            (ok,) = to.call{value: amount}("");
        } else {
            // Tolerates tokens that return nothing from transfer (USDT).
            bytes memory ret;
            (ok, ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
            ok = ok && (ret.length == 0 ? token.code.length > 0 : abi.decode(ret, (bool)));
        }
        if (!ok) revert TransferFailed();
    }
}
