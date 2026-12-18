# WalletConnect Sepolia checkout

A standalone local checkout for native Sepolia test ETH (chain ID `11155111`). A disposable payer wallet signs the transfer directly to a configured test merchant. There is no Spec session token, `/api` proxy, backend, token approval, or contract deployment. Do not use this example for mainnet funds, billing, or fulfillment.

## Run locally

Use Bun 1.3 or newer. From `examples/walletconnect-gateway/`:

```sh
bun install --frozen-lockfile --ignore-scripts
cp .env.example .env.local
# Fill in .env.local, then start the checkout:
bun run dev
```

Open **http://127.0.0.1:5174** in a desktop browser. Use a second device with a WalletConnect v2 wallet that supports Sepolia to scan the QR. If your WalletConnect project uses origin restrictions, allow the exact checkout origin.

| Variable | Value |
| --- | --- |
| `VITE_WALLETCONNECT_PROJECT_ID` | Public project ID from the [WalletConnect dashboard](https://dashboard.reown.com/). |
| `VITE_SEPOLIA_MERCHANT_ADDRESS` | A nonzero, 20-byte `0x` address you control for testing, different from the payer. Verify it independently before signing. |
| `VITE_SEPOLIA_RPC_URL` | A trusted Sepolia HTTPS JSON-RPC URL that allows requests from `http://127.0.0.1:5174` (CORS). It must support `eth_chainId`, `eth_getTransactionReceipt`, and `eth_getTransactionByHash`. |

All `VITE_` values are visible in the browser and the configured RPC sees the lookup and the checkout origin. Use a public endpoint or a browser-safe, origin-restricted endpoint, not an RPC secret. Restart Vite after configuration changes. Never put seed phrases, private keys, or pairing QR codes or URIs in config, logs, issue reports, or commits.

## Faucet-funded acceptance check

1. Create a **disposable test wallet** that supports Sepolia and switch it to Sepolia. Use the [Sepolia PoW Faucet](https://sepolia-faucet.pk910.de/) with only the wallet's public address; follow the faucet's work and claim steps. If it is unavailable, use [Ethereum.org's Sepolia faucet list](https://ethereum.org/en/developers/docs/networks/#sepolia). Eligibility and availability vary; do not buy mainnet funds for this test. Verify the funding transaction on Sepolia and make sure the wallet has enough test ETH for the amount and gas.
2. On the checkout, select **Connect wallet**, scan the QR in the funded wallet, and approve only the Sepolia session. Verify the displayed network, sender, test merchant, and amount (default `0.001` test ETH). Select **Pay with WalletConnect** once and approve the matching transfer in the wallet.
3. A returned hash shows **Submitted**, not **Confirmed**. Use **Check receipt** if automatic checking pauses. Use the displayed Sepolia explorer link to independently check the successful receipt, sender, merchant, and amount. Record only public testnet funding and payment hashes and the result; do not record the QR code or pairing URI. Disconnect the wallet when finished.

The checkout allows one submission per page after a hash or an ambiguous wallet response. Do not refresh or send again while the outcome is unknown; inspect the wallet history first. Confirmation here means a successful matching receipt in an included block from the configured RPC, not finality, reconciliation, or durable idempotency. The app does not store payment state across reloads.

**Live acceptance:** pending a tester with a configured project ID, disposable wallet, and faucet funding. The automated tests mock the wallet and RPC and do not claim faucet funds or broadcast transactions.

## Checks

```sh
bun test
bun run typecheck
bun run build
```
