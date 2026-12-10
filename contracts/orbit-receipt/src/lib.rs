//! The receipt book.
//!
//! The meter already writes a receipt for every paid call: a Stellar payment whose
//! memo is the quote's nonce. That receipt is verifiable by anyone who has the
//! transaction hash, but to answer "how much has this merchant sold this month?"
//! someone has to walk the chain and re-verify each transaction.
//!
//! This contract is that walk, done once and kept: the merchant records each paid
//! call (only the merchant can, `require_auth`), and the totals are readable by
//! anyone, from any contract, without trusting the merchant's database.
//!
//! Version 2 adds what a public tracker needs:
//!   * every `record` publishes an `orbit`/`receipt` event carrying
//!     (resource, asset, payer, amount, ledger), so an indexer can rebuild a whole
//!     network of merchants from the event stream instead of polling each book;
//!   * totals are kept per (resource, asset), so a merchant that quotes in XLM,
//!     USDC and EURC does not add apples to oranges;
//!   * `resources()` enumerates what a book has ever sold, so a reader can walk a
//!     book's catalogue without knowing it in advance.
//!
//! What is *not* claimed here: the contract does not verify the payment itself.
//! The meter verifies it against Horizon before serving the call, and then records
//! it. A receipt book that could be written by anyone would be worthless, so the
//! merchant's key is the gate; the accuracy of the number is the meter's duty, and
//! `npm run audit` re-checks every recorded transaction against the chain, and
//! `npm run network` re-checks every recorded event against the same chain.
#![no_std]
use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, Symbol, Vec};

pub const VERSION: u32 = 2;

/// One paid call, as it appears in the chain's event stream.
///
/// Topics are fixed (`orbit`, `receipt`) plus the resource symbol, so an indexer can
/// ask the RPC for exactly this event type and filter by product. The body carries
/// the receipt in a map, which is what the Node indexer decodes.
#[contractevent(topics = ["orbit", "receipt"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReceiptRecorded {
    #[topic]
    pub resource: Symbol,
    pub asset: Symbol,
    pub payer: Address,
    pub amount: i128,
    pub ledger: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyRecorded = 1,
    NotPositive = 2,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Merchant,
    ResourceCount,
    ResourceAt(u32),
    Total(Symbol, Symbol),      // (resource, asset) -> i128
    Calls(Symbol),              // resource -> u32
    Payers(Symbol),             // resource -> u32
    Seen(Symbol, u64),          // (resource, payment ledger) — one entry per paid call
    PayerMark(Symbol, Address), // (resource, payer) — set once per distinct payer
}

#[contract]
pub struct ReceiptBook;

#[contractimpl]
impl ReceiptBook {
    /// Called once, by the merchant, to become the only writer.
    pub fn init(env: Env, merchant: Address) {
        merchant.require_auth();
        if env.storage().instance().has(&DataKey::Merchant) {
            return; // idempotent: a second init cannot steal the book
        }
        env.storage().instance().set(&DataKey::Merchant, &merchant);
    }

    pub fn merchant(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Merchant).unwrap()
    }

    pub fn version(_env: Env) -> u32 {
        VERSION
    }

    /// Record one paid call. `ledger` is the Stellar ledger the payment closed in;
    /// using it as the key makes a double record of the same payment a no-op error
    /// rather than an inflated total. `asset` is the asset code the buyer paid in
    /// ("native" for XLM), so totals stay per currency.
    pub fn record(
        env: Env,
        payer: Address,
        resource: Symbol,
        asset: Symbol,
        amount: i128,
        ledger: u64,
    ) -> Result<(), Error> {
        let merchant: Address = env.storage().instance().get(&DataKey::Merchant).unwrap();
        merchant.require_auth();
        if amount <= 0 {
            return Err(Error::NotPositive);
        }
        let seen = DataKey::Seen(resource.clone(), ledger);
        if env.storage().persistent().has(&seen) {
            return Err(Error::AlreadyRecorded);
        }
        env.storage().persistent().set(&seen, &amount);

        let total_key = DataKey::Total(resource.clone(), asset.clone());
        let total: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
        env.storage().persistent().set(&total_key, &(total + amount));

        let calls_key = DataKey::Calls(resource.clone());
        let calls: u32 = env.storage().persistent().get(&calls_key).unwrap_or(0);
        env.storage().persistent().set(&calls_key, &(calls + 1));
        if calls == 0 {
            // First sale of this resource: add it to the book's catalogue so a reader
            // can enumerate what this merchant sells.
            let n: u32 = env.storage().instance().get(&DataKey::ResourceCount).unwrap_or(0);
            env.storage().persistent().set(&DataKey::ResourceAt(n), &resource);
            env.storage().instance().set(&DataKey::ResourceCount, &(n + 1));
        }

        // Distinct payers per resource, without an unbounded list: a marker per
        // (resource, payer) pair that is written once.
        let marker = DataKey::PayerMark(resource.clone(), payer.clone());
        if !env.storage().persistent().has(&marker) {
            env.storage().persistent().set(&marker, &true);
            let payer_key = DataKey::Payers(resource.clone());
            let payers: u32 = env.storage().persistent().get(&payer_key).unwrap_or(0);
            env.storage().persistent().set(&payer_key, &(payers + 1));
        }

        // The log line every indexer reads: fixed topics plus the product, and the
        // receipt itself in the body.
        ReceiptRecorded {
            resource,
            asset,
            payer,
            amount,
            ledger,
        }
        .publish(&env);
        Ok(())
    }

    /// Recorded volume for one resource in one asset, in that asset's base units.
    pub fn total(env: Env, resource: Symbol, asset: Symbol) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Total(resource, asset))
            .unwrap_or(0)
    }

    pub fn calls(env: Env, resource: Symbol) -> u32 {
        env.storage().persistent().get(&DataKey::Calls(resource)).unwrap_or(0)
    }

    pub fn payers(env: Env, resource: Symbol) -> u32 {
        env.storage().persistent().get(&DataKey::Payers(resource)).unwrap_or(0)
    }

    /// Every resource this book has sold at least one call of, in first-sale order.
    pub fn resources(env: Env) -> Vec<Symbol> {
        let n: u32 = env.storage().instance().get(&DataKey::ResourceCount).unwrap_or(0);
        let mut out = Vec::new(&env);
        for i in 0..n {
            if let Some(r) = env.storage().persistent().get(&DataKey::ResourceAt(i)) {
                out.push_back(r);
            }
        }
        out
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::Address as _;

    fn setup(env: &Env) -> (ReceiptBookClient<'_>, Address) {
        env.mock_all_auths();
        let merchant = Address::generate(env);
        let id = env.register(ReceiptBook, ());
        let client = ReceiptBookClient::new(env, &id);
        client.init(&merchant);
        (client, merchant)
    }

    #[test]
    fn init_is_idempotent_and_pins_the_merchant() {
        let env = Env::default();
        let (client, merchant) = setup(&env);
        // A second init by anybody must not take the book over.
        let thief = Address::generate(&env);
        client.init(&thief);
        assert_eq!(client.merchant(), merchant);
        assert_eq!(client.version(), VERSION);
    }

    #[test]
    fn records_totals_per_asset_calls_payers_and_catalogue() {
        let env = Env::default();
        let (client, _merchant) = setup(&env);
        let alice = Address::generate(&env);
        let bob = Address::generate(&env);
        let btc = Symbol::new(&env, "market_btc");
        let native = Symbol::new(&env, "native");
        let usdc = Symbol::new(&env, "usdc");

        client.record(&alice, &btc, &native, &1_000_000, &10);
        client.record(&alice, &btc, &native, &2_500_000, &11);
        client.record(&bob, &btc, &usdc, &100_000, &12);

        // XLM and USDC volumes are never summed together.
        assert_eq!(client.total(&btc, &native), 3_500_000);
        assert_eq!(client.total(&btc, &usdc), 100_000);
        assert_eq!(client.calls(&btc), 3);
        assert_eq!(client.payers(&btc), 2);

        let resources = client.resources();
        assert_eq!(resources.len(), 1);
        assert_eq!(resources.get(0).unwrap(), btc);
    }

    #[test]
    fn rejects_a_second_record_of_the_same_ledger() {
        let env = Env::default();
        let (client, _merchant) = setup(&env);
        let payer = Address::generate(&env);
        let btc = Symbol::new(&env, "market_btc");
        let native = Symbol::new(&env, "native");
        client.record(&payer, &btc, &native, &1_000_000, &10);
        // The same payment cannot be booked twice: the ledger is the idempotency key.
        let err = client
            .try_record(&payer, &btc, &native, &1_000_000, &10)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::AlreadyRecorded);
        assert_eq!(client.calls(&btc), 1);
        assert_eq!(client.total(&btc, &native), 1_000_000);
    }

    #[test]
    fn rejects_a_non_positive_amount() {
        let env = Env::default();
        let (client, _merchant) = setup(&env);
        let payer = Address::generate(&env);
        let btc = Symbol::new(&env, "market_btc");
        let native = Symbol::new(&env, "native");
        let err = client
            .try_record(&payer, &btc, &native, &0, &10)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::NotPositive);
        assert_eq!(client.calls(&btc), 0);
    }

    #[test]
    fn an_unknown_resource_reads_as_zero() {
        let env = Env::default();
        let (client, _merchant) = setup(&env);
        let nothing = Symbol::new(&env, "never_sold");
        let native = Symbol::new(&env, "native");
        assert_eq!(client.total(&nothing, &native), 0);
        assert_eq!(client.calls(&nothing), 0);
        assert_eq!(client.payers(&nothing), 0);
        assert_eq!(client.resources().len(), 0);
    }
}
