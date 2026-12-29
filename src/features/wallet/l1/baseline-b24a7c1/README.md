# Wallet files at b24a7c1

Verbatim copies of five wallet files at b24a7c1dde0e5f6f7d0b8783621f99373b466870, the last commit
before the proving-window feature. The no-window comparison tests load them instead of reading git
history. Check a copy with `git show b24a7c1:src/features/wallet/l1/bridge/SolanaWithdraw.jsx | cmp - SolanaWithdraw.jsx.txt`
(`lib/` for `rpc-client.js` and `tx-builder.js`).

One sentence differs from b24a7c1 on purpose: the mention of Ethereum in `SolanaWithdraw.jsx.txt` went when the bridge became Solana only (28 December 2026).
