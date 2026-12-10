// Write each served call into the on-chain receipt book.
//
// The receipt log is the merchant's own record; the contract is the same fact
// written where a buyer (or a judge, or another contract) can read it without
// asking the merchant. Both are kept: the log is what `npm run audit` checks
// against Horizon, the contract is the public tally.
//
// Recording is optional and off by default (`ONCHAIN_RECEIPTS=1`), because it
// spends a fee and adds a ledger round-trip per call. When it is on, a failure
// never affects the response the buyer already paid for: the call is served and
// the record is reported as a warning.
import {
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  rpc,
  nativeToScVal,
  scValToNative,
} from '@stellar/stellar-sdk';
import { assetLabel } from './assets.js';

const RPC_URL = process.env.SOROBAN_RPC || 'https://soroban-testnet.stellar.org';

/** An asset code as a Soroban symbol: native -> native, USDC -> USDC. */
export function assetSymbol(asset) {
  const label = typeof asset === 'string' ? asset : assetLabel(asset);
  return String(label || 'native')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .slice(0, 32);
}

export function resourceSymbol(pathname) {
  // A Soroban symbol is [A-Za-z0-9_]; map /v1/market/BTC -> market_BTC.
  return String(pathname)
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .join('_')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .slice(0, 32);
}

export function createReceiptBook({
  contractId,
  signer,
  rpcUrl = RPC_URL,
  network = 'testnet',
  server = null,
  log = () => {},
} = {}) {
  if (!contractId) return null;
  const S = server || new rpc.Server(rpcUrl);
  const contract = new Contract(contractId);

  async function submit(tx) {
    const prepared = await S.prepareTransaction(tx);
    prepared.sign(signer);
    const sent = await S.sendTransaction(prepared);
    if (sent.status === 'ERROR') throw new Error(`send: ${JSON.stringify(sent.errorResult)}`);
    let got = await S.getTransaction(sent.hash);
    for (let i = 0; i < 30 && got.status === 'NOT_FOUND'; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      got = await S.getTransaction(sent.hash);
    }
    if (got.status !== 'SUCCESS') throw new Error(`tx ${sent.hash}: ${got.status}`);
    return sent.hash;
  }

  return {
    contractId,
    /**
     * record({ resource, asset, payer, amountStroops, ledger }) -> tx hash
     *
     * `asset` is the asset code the buyer paid in ("native" for XLM). Totals on the
     * book are kept per (resource, asset), so a merchant that quotes in several
     * assets does not add them together.
     */
    async record({ resource, asset = 'native', payer, amountStroops, ledger }) {
      const account = await S.getAccount(signer.publicKey());
      const tx = new TransactionBuilder(account, {
        fee: '1000000',
        networkPassphrase: network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
      })
        .addOperation(
          contract.call(
            'record',
            Address.fromString(payer).toScVal(),
            nativeToScVal(resourceSymbol(resource), { type: 'symbol' }),
            nativeToScVal(assetSymbol(asset), { type: 'symbol' }),
            nativeToScVal(BigInt(amountStroops), { type: 'i128' }),
            nativeToScVal(BigInt(ledger), { type: 'u64' }),
          ),
        )
        .setTimeout(60)
        .build();
      const hash = await submit(tx);
      log(`[receipt-book] recorded ${resourceSymbol(resource)} ${assetSymbol(asset)} ${amountStroops} at ledger ${ledger} -> ${hash}`);
      return hash;
    },
    async total(resource, asset = 'native') {
      const account = await S.getAccount(signer.publicKey());
      const tx = new TransactionBuilder(account, {
        fee: '1000000',
        networkPassphrase: network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
      })
        .addOperation(
          contract.call(
            'total',
            nativeToScVal(resourceSymbol(resource), { type: 'symbol' }),
            nativeToScVal(assetSymbol(asset), { type: 'symbol' }),
          ),
        )
        .setTimeout(60)
        .build();
      const sim = await S.simulateTransaction(tx);
      return scValToNative(sim.result.retval);
    },
  };
}

/** Build the book from the environment, or null when the feature is off. */
export function receiptBookFromEnv({ log = () => {} } = {}) {
  if (process.env.ONCHAIN_RECEIPTS !== '1') return null;
  const contractId = process.env.RECEIPT_CONTRACT;
  const secret = process.env.RECEIPT_SIGNER_SECRET;
  if (!contractId || !secret) return null;
  return createReceiptBook({ contractId, signer: Keypair.fromSecret(secret), log });
}
