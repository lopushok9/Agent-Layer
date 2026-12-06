// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

/// @title RewardToken
/// @notice Swap-surplus reward points, redeemable for inference packs over x402.
///
/// - Plain transferable ERC-20 (18 decimals).
/// - EIP-3009 transferWithAuthorization in both the (v, r, s) and the
///   (bytes signature) form, so x402 "exact" payments work from EOAs and from
///   smart accounts (ERC-1271), like USDC.
/// - The owner mints directly and sets `signer`. The backend `signer` issues
///   cumulative vouchers: claim(account, cumulative, signature) mints
///   cumulative - claimed[account] to `account`. Anyone may submit a voucher;
///   tokens always go to the account it names.
contract RewardToken {
    string public constant name = "AgentLayer Swap Rewards";
    string public constant symbol = "ALSR";
    string public constant version = "1";
    uint8 public constant decimals = 18;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant TRANSFER_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );
    bytes32 public constant CLAIM_TYPEHASH = keccak256("Claim(address account,uint256 cumulative)");

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    mapping(address => uint256) public claimed;
    address public owner;
    address public signer;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    event Claimed(address indexed account, uint256 amount, uint256 cumulative);
    event OwnerChanged(address indexed owner);
    event SignerChanged(address indexed signer);

    error NotOwner();
    error InvalidSignature();
    error AuthorizationNotYetValid();
    error AuthorizationExpired();
    error AuthorizationUsedAlready();
    error NothingToClaim();
    error InsufficientBalance();
    error InsufficientAllowance();
    error ZeroAddress();

    constructor(address owner_, address signer_) {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        signer = signer_;
        emit OwnerChanged(owner_);
        emit SignerChanged(signer_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    // ----- admin -----

    function setOwner(address owner_) external onlyOwner {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        emit OwnerChanged(owner_);
    }

    function setSigner(address signer_) external onlyOwner {
        signer = signer_;
        emit SignerChanged(signer_);
    }

    function mint(address to, uint256 amount) external onlyOwner {
        _mint(to, amount);
    }

    // ----- vouchers -----

    function claim(address account, uint256 cumulative, bytes calldata signature) external returns (uint256 amount) {
        bytes32 digest = _hashTyped(keccak256(abi.encode(CLAIM_TYPEHASH, account, cumulative)));
        if (signer == address(0) || !_validSignature(signer, digest, signature)) revert InvalidSignature();
        uint256 already = claimed[account];
        if (cumulative <= already) revert NothingToClaim();
        amount = cumulative - already;
        claimed[account] = cumulative;
        _mint(account, amount);
        emit Claimed(account, amount, cumulative);
    }

    // ----- ERC-20 -----

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < value) revert InsufficientAllowance();
            allowance[from][msg.sender] = allowed - value;
        }
        _transfer(from, to, value);
        return true;
    }

    // ----- EIP-3009 -----

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(name)), keccak256(bytes(version)), block.chainid, address(this)));
    }

    function transferWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce,
        uint8 v, bytes32 r, bytes32 s
    ) external {
        _transferWithAuthorization(from, to, value, validAfter, validBefore, nonce, abi.encodePacked(r, s, v));
    }

    function transferWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce,
        bytes calldata signature
    ) external {
        _transferWithAuthorization(from, to, value, validAfter, validBefore, nonce, signature);
    }

    function _transferWithAuthorization(
        address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce,
        bytes memory signature
    ) private {
        if (block.timestamp <= validAfter) revert AuthorizationNotYetValid();
        if (block.timestamp >= validBefore) revert AuthorizationExpired();
        if (authorizationState[from][nonce]) revert AuthorizationUsedAlready();
        bytes32 digest = _hashTyped(keccak256(abi.encode(
            TRANSFER_WITH_AUTHORIZATION_TYPEHASH, from, to, value, validAfter, validBefore, nonce
        )));
        if (!_validSignature(from, digest, signature)) revert InvalidSignature();
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from, nonce);
        _transfer(from, to, value);
    }

    // ----- internals -----

    function _hashTyped(bytes32 structHash) private view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    /// ECDSA first (EOAs, including EIP-7702 delegated ones), then ERC-1271
    /// isValidSignature for contracts, like OpenZeppelin's SignatureChecker.
    function _validSignature(address who, bytes32 digest, bytes memory signature) private view returns (bool) {
        if (_recover(digest, signature) == who && who != address(0)) return true;
        if (who.code.length == 0) return false;
        (bool ok, bytes memory ret) = who.staticcall(abi.encodeWithSelector(0x1626ba7e, digest, signature));
        return ok && ret.length >= 32 && abi.decode(ret, (bytes4)) == 0x1626ba7e;
    }

    function _recover(bytes32 digest, bytes memory signature) private pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := mload(add(signature, 0x20))
            s := mload(add(signature, 0x40))
            v := byte(0, mload(add(signature, 0x60)))
        }
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) return address(0);
        if (v < 27) v += 27;
        return ecrecover(digest, v, r, s);
    }

    function _mint(address to, uint256 amount) private {
        if (to == address(0)) revert ZeroAddress();
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function _transfer(address from, address to, uint256 value) private {
        if (to == address(0)) revert ZeroAddress();
        uint256 bal = balanceOf[from];
        if (bal < value) revert InsufficientBalance();
        unchecked { balanceOf[from] = bal - value; }
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
