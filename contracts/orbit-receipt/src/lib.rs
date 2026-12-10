//! The receipt book, and the quote it answers.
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
//! Version 3 puts the *price* on chain before the money moves, so a buyer does not
//! have to trust the merchant's server to remember what it quoted:
//!   * `open_quote(nonce, resource, asset, amount, expires_at)` is written by the
//!     merchant before the 402 challenge is sent, and publishes an
//!     `orbit`/`quote_opened` event, so anyone can read the price that was offered
//!     at a given time;
//!   * `quote(nonce)` reads it back — resource, asset, amount, expiry, paid flag;
//!   * `settle_quote(...)` books the receipt **only if** the payment matches the
//!     open quote exactly (same resource, same asset, same amount, not expired) and
//!     then marks the quote paid, so one quote cannot pay for two calls;
//!   * a quote that expires is never silently reusable: `quote_state` reports
//!     `open`, `expired`, `paid` or `unknown`, and the meter refuses anything else.
//! This is what turns "the price was quoted" from a sentence in a merchant's README
//! into a fact with a ledger number.
//!
//! What is *not* claimed here: the contract does not verify the payment itself.
//! The meter verifies it against Horizon before serving the call, and then records
//! it. A receipt book that could be written by anyone would be worthless, so the
//! merchant's key is the gate; the accuracy of the number is the meter's duty, and
//! `npm run audit` re-checks every recorded transaction against the chain, and
//! `npm run network` re-checks every recorded event against the same chain.
#![no_std]
use soroban_sdk::{contract, contracterror, contractevent, contractimpl, contracttype, Address, Env, Symbol, Vec};

pub const VERSION: u32 = 3;

/// How long a quote's storage entry is kept alive, in ledgers (~5s each):
/// threshold 1 day, extend to 7 days. A quote is short-lived by design, but the
/// entry must outlive the quote's own expiry by enough that an auditor can still
/// read what was offered.
const QUOTE_TTL_THRESHOLD: u32 = 17_280;
const QUOTE_TTL_EXTEND: u32 = 120_960;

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

/// A price committed on chain before the buyer pays.
///
/// Topics (`orbit`, `quote_opened`) plus the nonce, so a reader can find the exact
/// quote a payment carried in its memo, and an indexer can replay the price history
/// of a merchant without trusting any server.
#[contractevent(topics = ["orbit", "quote_opened"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteOpened {
    #[topic]
    pub nonce: Symbol,
    pub resource: Symbol,
    pub asset: Symbol,
    pub amount: i128,
    pub expires_at: u64,
}

#[contractevent(topics = ["orbit", "quote_settled"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteSettled {
    #[topic]
    pub nonce: Symbol,
    pub resource: Symbol,
    pub ledger: u64,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyRecorded = 1,
    NotPositive = 2,
    QuoteExists = 3,
    QuoteUnknown = 4,
    QuoteAlreadyExpired = 5,
    QuoteExpired = 6,
    QuoteMismatch = 7,
    QuoteAlreadyPaid = 8,
}

/// One quote as stored: the whole offer, so a reader never needs the merchant's
/// server to interpret it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Quote {
    pub resource: Symbol,
    pub asset: Symbol,
    pub amount: i128,
    pub expires_at: u64,
    pub paid: bool,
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
    Quote(Symbol),              // quote nonce -> Quote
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

    /// Commit a price before the 402 challenge goes out.
    ///
    /// Only the merchant can open a quote (else anyone could mint a cheap price and
    /// present it as if the merchant had offered it). The nonce is the payment memo,
    /// so a second open with the same nonce is refused rather than overwriting the
    /// price a buyer may already hold.
    pub fn open_quote(
        env: Env,
        nonce: Symbol,
        resource: Symbol,
        asset: Symbol,
        amount: i128,
        expires_at: u64,
    ) -> Result<(), Error> {
        let merchant: Address = env.storage().instance().get(&DataKey::Merchant).unwrap();
        merchant.require_auth();

        if amount <= 0 {
            return Err(Error::NotPositive);
        }
        let now = env.ledger().timestamp();
        if expires_at <= now {
            return Err(Error::QuoteAlreadyExpired);
        }
        let key = DataKey::Quote(nonce.clone());
        if env.storage().persistent().has(&key) {
            return Err(Error::QuoteExists);
        }
        env.storage().persistent().set(
            &key,
            &Quote {
                resource: resource.clone(),
                asset: asset.clone(),
                amount,
                expires_at,
                paid: false,
            },
        );
        env.storage()
            .persistent()
            .extend_ttl(&key, QUOTE_TTL_THRESHOLD, QUOTE_TTL_EXTEND);

        QuoteOpened {
            nonce,
            resource,
            asset,
            amount,
            expires_at,
        }
        .publish(&env);
        Ok(())
    }

    /// Read a quote back. `None` means no such nonce was ever opened.
    pub fn quote(env: Env, nonce: Symbol) -> Option<Quote> {
        env.storage().persistent().get(&DataKey::Quote(nonce))
    }

    /// `open`, `expired`, `paid` or `unknown` — the four answers the meter needs.
    /// A paid quote reports `paid` even after its expiry: the money did move.
    pub fn quote_state(env: Env, nonce: Symbol) -> Symbol {
        match env.storage().persistent().get::<_, Quote>(&DataKey::Quote(nonce)) {
            None => Symbol::new(&env, "unknown"),
            Some(q) if q.paid => Symbol::new(&env, "paid"),
            Some(q) if q.expires_at <= env.ledger().timestamp() => Symbol::new(&env, "expired"),
            Some(_) => Symbol::new(&env, "open"),
        }
    }

    /// Book a paid call against the quote the buyer paid.
    ///
    /// This is the strict path: the receipt is booked only if the payment carries
    /// exactly the quote's resource, asset and amount, before the quote expires, and
    /// the quote has not already been settled. Anything else is a refusal, which is
    /// the whole point — a merchant cannot take a cheaper payment and still book it
    /// as if the quoted price had been paid.
    pub fn settle_quote(
        env: Env,
        nonce: Symbol,
        payer: Address,
        resource: Symbol,
        asset: Symbol,
        amount: i128,
        ledger: u64,
    ) -> Result<(), Error> {
        let merchant: Address = env.storage().instance().get(&DataKey::Merchant).unwrap();
        merchant.require_auth();

        let key = DataKey::Quote(nonce.clone());
        let mut quote: Quote = env.storage().persistent().get(&key).ok_or(Error::QuoteUnknown)?;
        if quote.paid {
            return Err(Error::QuoteAlreadyPaid);
        }
        if quote.expires_at <= env.ledger().timestamp() {
            return Err(Error::QuoteExpired);
        }
        if quote.resource != resource || quote.asset != asset || quote.amount != amount {
            return Err(Error::QuoteMismatch);
        }

        quote.paid = true;
        env.storage().persistent().set(&key, &quote);
        env.storage()
            .persistent()
            .extend_ttl(&key, QUOTE_TTL_THRESHOLD, QUOTE_TTL_EXTEND);

        Self::book(&env, payer, resource.clone(), asset, amount, ledger)?;

        QuoteSettled {
            nonce,
            resource,
            ledger,
        }
        .publish(&env);
        Ok(())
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
        Self::book(&env, payer, resource, asset, amount, ledger)
    }

    /// The booking itself, shared by `record` (no quote) and `settle_quote`
    /// (quote-checked first). Not a public entry point: the checks live here and the
    /// auth check lives in the callers, so there is one place where a receipt is
    /// written and one place where a quote is honoured.
    fn book(
        env: &Env,
        payer: Address,
        resource: Symbol,
        asset: Symbol,
        amount: i128,
        ledger: u64,
    ) -> Result<(), Error> {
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
        .publish(env);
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
    use soroban_sdk::testutils::{Address as _, Ledger as _};

    fn setup(env: &Env) -> (ReceiptBookClient<'_>, Address) {
        env.mock_all_auths();
        let merchant = Address::generate(env);
        let id = env.register(ReceiptBook, ());
        let client = ReceiptBookClient::new(env, &id);
        client.init(&merchant);
        (client, merchant)
    }

    fn sym(env: &Env, s: &str) -> Symbol {
        Symbol::new(env, s)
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
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        let usdc = sym(&env, "usdc");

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
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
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
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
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
        let nothing = sym(&env, "never_sold");
        let native = sym(&env, "native");
        assert_eq!(client.total(&nothing, &native), 0);
        assert_eq!(client.calls(&nothing), 0);
        assert_eq!(client.payers(&nothing), 0);
        assert_eq!(client.resources().len(), 0);
    }

    // ---- v3: the on-chain quote registry ------------------------------------

    #[test]
    fn an_opened_quote_reads_back_and_reports_open() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let nonce = sym(&env, "a1b2c3");
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");

        assert_eq!(client.quote_state(&nonce), sym(&env, "unknown"));
        client.open_quote(&nonce, &btc, &native, &1_000_000, &1_300);

        let q = client.quote(&nonce).unwrap();
        assert_eq!(q.resource, btc);
        assert_eq!(q.asset, native);
        assert_eq!(q.amount, 1_000_000);
        assert_eq!(q.expires_at, 1_300);
        assert!(!q.paid);
        assert_eq!(client.quote_state(&nonce), sym(&env, "open"));
    }

    #[test]
    fn a_second_open_with_the_same_nonce_is_refused() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let nonce = sym(&env, "dup");
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        client.open_quote(&nonce, &btc, &native, &1_000_000, &1_300);
        // The first price must stand: a buyer may already hold it.
        let err = client
            .try_open_quote(&nonce, &btc, &native, &1, &1_300)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteExists);
        assert_eq!(client.quote(&nonce).unwrap().amount, 1_000_000);
    }

    #[test]
    fn open_quote_refuses_a_price_that_is_already_expired_or_not_positive() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        let err = client
            .try_open_quote(&sym(&env, "past"), &btc, &native, &1_000_000, &1_000)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteAlreadyExpired);
        let err = client
            .try_open_quote(&sym(&env, "zero"), &btc, &native, &0, &1_300)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::NotPositive);
    }

    #[test]
    fn a_quote_reads_as_expired_once_its_time_has_passed() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let nonce = sym(&env, "short");
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        client.open_quote(&nonce, &btc, &native, &1_000_000, &1_300);
        env.ledger().set_timestamp(1_300);
        assert_eq!(client.quote_state(&nonce), sym(&env, "expired"));
    }

    #[test]
    fn settling_a_quote_books_the_receipt_and_marks_it_paid_once() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let payer = Address::generate(&env);
        let nonce = sym(&env, "paid01");
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        client.open_quote(&nonce, &btc, &native, &1_000_000, &1_300);

        client.settle_quote(&nonce, &payer, &btc, &native, &1_000_000, &20);
        assert_eq!(client.calls(&btc), 1);
        assert_eq!(client.total(&btc, &native), 1_000_000);
        assert!(client.quote(&nonce).unwrap().paid);
        assert_eq!(client.quote_state(&nonce), sym(&env, "paid"));

        // One quote, one call: the money moved once.
        let err = client
            .try_settle_quote(&nonce, &payer, &btc, &native, &1_000_000, &21)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteAlreadyPaid);
        assert_eq!(client.calls(&btc), 1);
    }

    #[test]
    fn settling_refuses_an_amount_an_asset_or_a_resource_that_differs_from_the_quote() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let payer = Address::generate(&env);
        let nonce = sym(&env, "strict");
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        let usdc = sym(&env, "usdc");
        client.open_quote(&nonce, &btc, &native, &1_000_000, &1_300);

        // Underpay: refused, and nothing is booked.
        let err = client
            .try_settle_quote(&nonce, &payer, &btc, &native, &999_999, &20)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteMismatch);
        // Asset swap: refused.
        let err = client
            .try_settle_quote(&nonce, &payer, &btc, &usdc, &1_000_000, &20)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteMismatch);
        // Resource swap: refused even at the quoted amount.
        let err = client
            .try_settle_quote(&nonce, &payer, &sym(&env, "deep_btc"), &native, &1_000_000, &20)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteMismatch);
        assert_eq!(client.calls(&btc), 0);
        assert!(!client.quote(&nonce).unwrap().paid);
    }

    #[test]
    fn settling_refuses_a_quote_that_has_expired_or_was_never_opened() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let payer = Address::generate(&env);
        let nonce = sym(&env, "late");
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        client.open_quote(&nonce, &btc, &native, &1_000_000, &1_300);
        env.ledger().set_timestamp(1_301);
        let err = client
            .try_settle_quote(&nonce, &payer, &btc, &native, &1_000_000, &30)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteExpired);

        let err = client
            .try_settle_quote(&sym(&env, "ghost"), &payer, &btc, &native, &1_000_000, &31)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::QuoteUnknown);
        assert_eq!(client.calls(&btc), 0);
    }

    #[test]
    fn a_quote_settle_still_rejects_a_ledger_that_was_already_booked() {
        let env = Env::default();
        env.ledger().set_timestamp(1_000);
        let (client, _merchant) = setup(&env);
        let payer = Address::generate(&env);
        let btc = sym(&env, "market_btc");
        let native = sym(&env, "native");
        // A plain record already booked ledger 40 for this resource.
        client.record(&payer, &btc, &native, &1_000_000, &40);

        let nonce = sym(&env, "reuse");
        client.open_quote(&nonce, &btc, &native, &1_000_000, &1_300);
        let err = client
            .try_settle_quote(&nonce, &payer, &btc, &native, &1_000_000, &40)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, Error::AlreadyRecorded);
        // The quote is not burned by a booking that did not happen.
        assert!(!client.quote(&nonce).unwrap().paid);
        assert_eq!(client.calls(&btc), 1);
    }
}
