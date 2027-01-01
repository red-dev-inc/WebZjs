// Copyright 2024 ChainSafe Systems
// SPDX-License-Identifier: Apache-2.0, MIT

use std::fmt::Display;
use wasm_bindgen::JsValue;

#[derive(thiserror::Error, Debug)]
pub enum Error {
    #[error("webzjs-common crate gives error: {0}")]
    WebzJSCommon(#[from] webzjs_common::Error),
    #[error("Invalid account id")]
    AccountIdConversion(#[from] zip32::TryFromIntError),
    #[error("Failed to derive key from seed")]
    // doesn't implement std::error. Should probably fix this upstream
    Derivation(#[from] zcash_keys::keys::DerivationError),
    // #[error("Failed to derive key from seed")] // doesn't implement std::error. Should probably fix this upstream
    // Decoding(#[from] zcash_keys::keys::DecodingError),
    #[error("Javascript error")]
    Js(JsValue),
    #[error("DomException {name} ({code}): {message}")]
    DomException {
        name: String,
        message: String,
        code: u16,
    },
    #[error("Address generation error")]
    AddressGeneration(#[from] zcash_keys::keys::AddressGenerationError),
    #[error("Error attempting to decode address: {0}")]
    AddressDecoding(#[from] zcash_address::ParseError),
    #[error("Error attempting to decode key: {0}")]
    KeyDecoding(String),
    #[error("Invalid network string given: {0}")]
    InvalidNetwork(String),
    #[error("Error returned from GRPC server: {0}")]
    Grpc(#[from] tonic::Status),
    #[error("Error handling wallet birthday")]
    Birthday,
    #[error("Memory client error: {0}")]
    MemoryClient(#[from] zcash_client_memory::Error),
    #[error("Error scanning: {0}")]
    Scan(zcash_client_backend::scanning::ScanError),
    #[error("IO Error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Error parsing min_confirmations. Must be an integer > 0 (e.g. at least 1)")]
    InvalidMinConformations,
    #[error("Error parsing zatoshi amount: {0}")]
    InvalidAmount(#[from] zcash_protocol::value::BalanceError),
    #[error("Failed to send transaction (code: {code}): {reason}")]
    SendFailed { code: i32, reason: String },
    #[error("Failed to parse key: {0}")]
    KeyParse(String),

    // TODO: The error type from librustzcash backend is generic. Handle that later.
    // Perhaps we make our error struct generic as well
    // See: zcash_client_backend::sync::Error
    #[error("Syncing Error: {0}")]
    Sync(String),

    #[error("Attempted to create a transaction with a memo to an unsupported recipient. Only shielded addresses are supported.")]
    UnsupportedMemoRecipient,
    #[error("Error decoding memo: {0}")]
    MemoDecoding(#[from] zcash_protocol::memo::Error),

    #[cfg(feature = "sqlite-db")]
    #[error("Sqlite error: {0}")]
    Sqlite(#[from] zcash_client_sqlite::error::SqliteClientError),
    #[error("Invalid seed phrase")]
    InvalidSeedPhrase,
    #[error("Failed when creating transaction")]
    FailedToCreateTransaction,
    #[error("Failed to serialize db using postcard: {0}")]
    FailedSerialization(#[from] postcard::Error),
    #[error("Account with given id not found: {0}")]
    AccountNotFound(u32),
    #[error("Transaction with given txid not found: {0}")]
    TransactionNotFound(zcash_primitives::transaction::TxId),
    #[error("Error constructing ZIP321 transaction request: {0}")]
    Zip321(#[from] zcash_client_backend::zip321::Zip321Error),
    #[error("serde wasm-bindgen error")]
    SerdeWasmBindgen(#[from] serde_wasm_bindgen::Error),
    #[error("Fail to parse TxIds")]
    TxIdParse,
    #[error("Failed to create Pczt: {0}")]
    PcztCreate(String),
    #[error("Failed to prove Pczt: {0}")]
    PcztProve(String),
    #[error("Failed to send Pczt: {0}")]
    PcztSend(String),
    #[error("Failed to combine Pczt: {0}")]
    PcztCombine(String),
    // A still-pending Sent tx may already be on-chain; a new payment that spends different notes
    // could pay the recipient twice. The caller must rebroadcast that tx or wait. Holds its txid.
    #[error("A previous payment ({0}) is still pending and may already be on-chain. Rebroadcast that transaction, or wait for it to confirm or expire, before creating a new payment.")]
    PendingTransaction(String),
    // The web wallet recognises this by its text (`parseInsufficientFunds`), so keep the two in step. It
    // is a separate variant so that text quoted from a server or a debug dump can't pass for it.
    #[error("Insufficient funds: available {available} zatoshis, required {required} zatoshis")]
    InsufficientFunds { available: u64, required: u64 },
    // TODO: Remove this. It is just to help with the inability to handle the generic tests from LRZ at the moment
    #[error("An generic error occurred: {0}")]
    Generic(String),
}

impl Error {
    /// Map a proposal error, keeping "the balance does not cover the fee" distinct from every other
    /// failure, which `other` describes.
    pub(crate) fn from_proposal<DE, TE, SE, FE, CE, N>(
        e: zcash_client_backend::data_api::error::Error<DE, TE, SE, FE, CE, N>,
        other: impl FnOnce(String) -> Error,
    ) -> Self
    where
        zcash_client_backend::data_api::error::Error<DE, TE, SE, FE, CE, N>: std::fmt::Debug,
    {
        use zcash_client_backend::data_api::error::Error as Backend;
        match e {
            Backend::InsufficientFunds {
                available,
                required,
            } => Error::InsufficientFunds {
                available: available.into(),
                required: required.into(),
            },
            e => other(format!("{e:?}")),
        }
    }
}

impl From<Error> for JsValue {
    fn from(e: Error) -> Self {
        js_sys::Error::new(&e.to_string()).into()
    }
}

impl From<JsValue> for Error {
    fn from(e: JsValue) -> Self {
        Error::Js(e)
    }
}

impl From<indexed_db_futures::web_sys::DomException> for Error {
    fn from(e: indexed_db_futures::web_sys::DomException) -> Self {
        Self::DomException {
            name: e.name(),
            message: e.message(),
            code: e.code(),
        }
    }
}

impl From<zcash_client_backend::scanning::ScanError> for Error {
    fn from(e: zcash_client_backend::scanning::ScanError) -> Self {
        Self::Scan(e)
    }
}

impl<A, B, C> From<zcash_client_backend::sync::Error<A, B, C>> for Error
where
    A: Display,
    B: Display,
    C: Display,
{
    fn from(e: zcash_client_backend::sync::Error<A, B, C>) -> Self {
        Self::Sync(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use zcash_client_backend::data_api::error::Error as Backend;
    use zcash_protocol::value::Zatoshis;

    use super::Error;

    type ProposalError = Backend<String, String, String, String, String, u32>;

    #[test]
    fn only_the_backends_own_shortfall_is_reported_as_insufficient_funds() {
        let short = ProposalError::InsufficientFunds {
            available: Zatoshis::const_from_u64(14_000),
            required: Zatoshis::const_from_u64(20_000),
        };
        // The exact text the web wallet parses.
        assert_eq!(
            Error::from_proposal(short, Error::Generic).to_string(),
            "Insufficient funds: available 14000 zatoshis, required 20000 zatoshis"
        );

        let other = ProposalError::DataSource("InsufficientFunds { .. }".into());
        assert!(matches!(
            Error::from_proposal(other, Error::Generic),
            Error::Generic(_)
        ));
    }
}
