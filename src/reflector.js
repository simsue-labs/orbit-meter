// Read XLM/USD from Reflector, the on-chain price oracle, instead of trusting a
// web API.
//
// Reflector implements SEP-40. A price feed is a Soroban contract, so a meter can
// ask it the same way a smart contract would: simulate a read-only call to
// `lastprice(Asset::Other("XLM"))` and get `{ price, timestamp }` back. Values are
// integers scaled by `decimals()` (14 on the live feeds), so no float is involved
// until the last step.
//
// Feed contracts (from developers.stellar.org/docs/data/oracles/oracle-providers):
//   testnet  CEX/DEX  CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63
//   testnet  DEX      CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP
//   mainnet  CEX/DEX  CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN
//
// A read-only simulation needs no account, no key and no fee, which is why this is
// safe to run from a price desk on every cache miss.
import { Contract, TransactionBuilder, Networks, Account, nativeToScVal, scValToNative, rpc, xdr } from '@stellar/stellar-sdk';

export const REFLECTOR = {
  testnet: {
    cex: 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63',
    dex: 'CAVLP5DH2GJPZMVO7IJY4CVOD5MWEFTJFVPD2YY2FQXOQHRGHK4D6HLP',
  },
  mainnet: {
    cex: 'CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN',
    dex: 'CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M',
  },
};

export const RPC_URLS = {
  testnet: 'https://soroban-testnet.stellar.org',
  mainnet: 'https://mainnet.sorobanrpc.com',
};

// Asset is a contract-type enum: Stellar(Address) | Other(Symbol). Soroban encodes
// an enum variant that carries a value as a two-element vector [name, value].
export function assetArg(symbol) {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Other'), xdr.ScVal.scvSymbol(String(symbol))]);
}

/**
 * readPrice({ symbol, contractId, rpcUrl, network, server })
 *   -> { price: bigint|string, decimals, base, timestamp, ageSeconds, raw }
 * Throws on a missing feed entry so the caller can fall back to another source.
 */
export async function readPrice({
  symbol = 'XLM',
  contractId,
  rpcUrl = RPC_URLS.testnet,
  network = 'testnet',
  server = null,
  now = () => Math.floor(Date.now() / 1000),
} = {}) {
  const id = contractId || REFLECTOR[network]?.cex;
  if (!id) throw new Error(`no Reflector contract for ${network}`);
  const S = server || new rpc.Server(rpcUrl);
  const contract = new Contract(id);

  // Any valid public key works as the source of a simulated read; nothing is signed.
  const source = new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
  const tx = new TransactionBuilder(source, {
    fee: '100',
    networkPassphrase: network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
  })
    .addOperation(contract.call('lastprice', assetArg(symbol)))
    .setTimeout(30)
    .build();

  const sim = await S.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`simulation failed: ${sim.error}`);

  const retval = sim.result?.retval;
  if (!retval) throw new Error('no return value');
  const native = scValToNative(retval); // { price: bigint, timestamp: bigint } or null
  if (!native) throw new Error(`no price for ${symbol}`);

  const decimals = await readDecimals({ contractId: id, S, network });
  const timestamp = Number(native.timestamp);
  const price = BigInt(native.price);
  const scale = 10n ** BigInt(decimals);

  return {
    symbol,
    contractId: id,
    price,
    decimals,
    // USD per unit of the asset, as a float only at the boundary for display/quoting.
    rate: Number(price) / Number(scale),
    timestamp,
    ageSeconds: now() - timestamp,
  };
}

async function readDecimals({ contractId, S, network }) {
  const contract = new Contract(contractId);
  const source = new Account('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF', '0');
  const tx = new TransactionBuilder(source, {
    fee: '100',
    networkPassphrase: network === 'mainnet' ? Networks.PUBLIC : Networks.TESTNET,
  })
    .addOperation(contract.call('decimals'))
    .setTimeout(30)
    .build();
  const sim = await S.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`decimals failed: ${sim.error}`);
  return Number(scValToNative(sim.result.retval));
}

export { nativeToScVal };
