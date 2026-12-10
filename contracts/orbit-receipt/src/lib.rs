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
//! What is *not* claimed here: the contract does not verify the payment itself.
//! The meter verifies it against Horizon before serving the call, and then records
//! it. A receipt book that could be written by anyone would be worthless, so the
//! merchant's key is the gate; the accuracy of the number is the meter's duty, and
//! `npm run audit` re-checks every recorded transaction against the chain.
#![no_std]
use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Symbol};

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
    Total(Symbol),
    Calls(Symbol),
    Payers(Symbol),
    Seen(Symbol, u64),       // (resource, payment ledger) — one entry per paid call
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

    /// Record one paid call. `ledger` is the Stellar ledger the payment closed in;
    /// using it as the key makes a double record of the same payment a no-op error
    /// rather than an inflated total.
    pub fn record(
        env: Env,
        payer: Address,
        resource: Symbol,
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

        let total_key = DataKey::Total(resource.clone());
        let total: i128 = env.storage().persistent().get(&total_key).unwrap_or(0);
        env.storage().persistent().set(&total_key, &(total + amount));

        let calls_key = DataKey::Calls(resource.clone());
        let calls: u32 = env.storage().persistent().get(&calls_key).unwrap_or(0);
        env.storage().persistent().set(&calls_key, &(calls + 1));

        // Distinct payers per resource, without an unbounded list: a marker per
        // (resource, payer) pair that is written once.
        let marker = DataKey::PayerMark(resource.clone(), payer.clone());
        if !env.storage().persistent().has(&marker) {
            env.storage().persistent().set(&marker, &true);
            let payer_key = DataKey::Payers(resource.clone());
            let payers: u32 = env.storage().persistent().get(&payer_key).unwrap_or(0);
            env.storage().persistent().set(&payer_key, &(payers + 1));
        }
        Ok(())
    }

    pub fn total(env: Env, resource: Symbol) -> i128 {
        env.storage().persistent().get(&DataKey::Total(resource)).unwrap_or(0)
    }

    pub fn calls(env: Env, resource: Symbol) -> u32 {
        env.storage().persistent().get(&DataKey::Calls(resource)).unwrap_or(0)
    }

    pub fn payers(env: Env, resource: Symbol) -> u32 {
        env.storage().persistent().get(&DataKey::Payers(resource)).unwrap_or(0)
    }
}
