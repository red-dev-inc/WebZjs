use std::num::NonZeroUsize;

use bip0039::{English, Mnemonic};
use nonempty::NonEmpty;
use secrecy::{ExposeSecret, SecretVec, Zeroize};
use tonic::{
    client::GrpcService,
    codegen::{Body, Bytes, StdError},
};

use crate::chain_params::{change_pool_at, orchard_circuit_version, WalletClock};
use crate::error::Error;
use crate::BlockRange;
use webzjs_common::Network;

use pczt::roles::combiner::Combiner;
use pczt::roles::prover::Prover;

use pczt::roles::updater::Updater;
use pczt::Pczt;
use sapling::ProofGenerationKey;
use serde::de::DeserializeOwned;
use serde::Serialize;
use std::fmt::Debug;
use std::hash::Hash;
use std::sync::Arc;
use subtle::ConditionallySelectable;
use tokio::sync::RwLock;
use zcash_address::ZcashAddress;
use zcash_client_backend::data_api::wallet::input_selection::{LockedInputPolicy, SpendPolicy};
use zcash_client_backend::data_api::wallet::{
    create_pczt_from_proposal, create_proposed_transactions,
    extract_and_store_transaction_from_pczt, input_selection::GreedyInputSelector,
    propose_send_max_transfer, propose_shielding, propose_transfer, ConfirmationsPolicy,
    SpendingKeys,
};
use zcash_client_backend::data_api::CoinbaseFilter;
use zcash_client_backend::data_api::{
    Account, AccountBirthday, AccountPurpose, InputSource, MaxSpendMode, WalletRead, WalletSummary,
    WalletWrite,
};
use zcash_client_backend::data_api::{WalletCommitmentTrees, Zip32Derivation};
use zcash_client_backend::fees::standard::MultiOutputChangeStrategy;
use zcash_client_backend::fees::{DustOutputPolicy, SplitPolicy, StandardFeeRule};
use zcash_client_backend::proposal::Proposal;
use zcash_client_backend::proto::service::{
    self, compact_tx_streamer_client::CompactTxStreamerClient,
};
use zcash_client_backend::wallet::OvkPolicy;
use zcash_client_backend::zip321::{Payment, TransactionRequest};
use zcash_client_memory::{MemBlockCache, MemoryWalletDb};
use zcash_keys::keys::{UnifiedFullViewingKey, UnifiedSpendingKey};
use zcash_primitives::transaction::builder::BundlePadding;
use zcash_primitives::transaction::fees::FeeRule;
use zcash_primitives::transaction::TxId;
use zcash_proofs::prover::LocalTxProver;

use zcash_client_backend::sync::run;

use zcash_protocol::consensus::Parameters;
use zcash_protocol::consensus::{BlockHeight, BranchId};
use zcash_protocol::value::Zatoshis;
use zcash_protocol::ShieldedPool;
use zip32;
use zip32::fingerprint::SeedFingerprint;

const BATCH_SIZE: u32 = 10000; // Smaller batches = shorter CPU bursts with I/O pauses between them

/// Minimum transparent balance for proposing a shielding transaction. Set just above the
/// ZIP 317 shielding fee (at least 15,000 zat) rather than an arbitrary 100,000,
/// so small transparent balances can still be shielded instead of being stuck unspendable.
/// Keep in sync with `SHIELDING_THRESHOLD_ZATS` in the web wallet.
const SHIELDING_THRESHOLD: Zatoshis = Zatoshis::const_from_u64(20000);

/// # A Zcash wallet
///
/// A wallet is a set of accounts that can be synchronized together with the blockchain.
/// Once synchronized these can be used to build transactions that spend notes
///
/// ## Adding Accounts
///
/// TODO
///
/// ## Synchronizing
///
/// A wallet can be syncced with the blockchain by feeding it blocks. The accounts currently managed by the wallet will be used to
/// scan the blocks and retrieve relevant transactions. The wallet itself keeps track of blocks it has seen and can be queried for
/// the suggest range of blocks that should be retrieved for it to process next.
///
/// ## Building Transactions
///
/// TODO
///
/// Outcome of a store-and-broadcast. Broadcast can fail after the network accepted the tx, so
/// the txid is returned either way and the caller rebroadcasts it rather than building a new tx.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PcztSendOutcome {
    /// The tx was stored and the server accepted the broadcast.
    Sent { txid: String },
    /// The tx was stored but the broadcast failed; it may still be on-chain.
    BroadcastFailed {
        txid: String,
        code: i32,
        reason: String,
    },
}

/// When rebroadcasting our own stored tx, a rejection mentioning "already"/"duplicate" means the
/// network already has (or mined) it — success, not failure. Only valid on rebroadcast, not first send.
fn tx_already_known(reason: &str) -> bool {
    let r = reason.to_ascii_lowercase();
    // A double-spend conflict ("inputs already spent") also says "already" but does NOT identify
    // this tx as accepted — exclude spend/conflict/missing wording so it stays a failure.
    if r.contains("spent") || r.contains("conflict") || r.contains("missing") {
        return false;
    }
    // Require wording that specifically places THIS tx in the mempool or chain, not a bare
    // "already"/"duplicate", which could describe an unrelated rejection.
    let names_this_tx = r.contains("mempool")
        || r.contains("memory pool")
        || r.contains("block chain")
        || r.contains("blockchain")
        || r.contains("already known")
        || r.contains("txn-already");
    (r.contains("already") || r.contains("duplicate")) && names_this_tx
}

pub struct Wallet<W, T> {
    /// Internal database used to maintain wallet data (e.g. accounts, transactions, cached blocks)
    pub(crate) db: Arc<RwLock<W>>,
    // gRPC client used to connect to a lightwalletd instance for network data
    pub(crate) client: CompactTxStreamerClient<T>,
    pub(crate) network: Network,
    pub(crate) min_confirmations: ConfirmationsPolicy,
    /// Note management: the number of notes to maintain in the wallet
    pub(crate) target_note_count: usize,
    /// Note management: the minimum allowed value for split change amounts
    pub(crate) min_split_output_value: u64,
}

impl<W, T: Clone> Clone for Wallet<W, T> {
    fn clone(&self) -> Self {
        Self {
            db: self.db.clone(),
            client: self.client.clone(),
            network: self.network,
            min_confirmations: self.min_confirmations,
            target_note_count: self.target_note_count,
            min_split_output_value: self.min_split_output_value,
        }
    }
}

impl<P: Parameters, T> Wallet<MemoryWalletDb<P>, T> {
    // Encodes the MemoryWallet into protobuf bytes
    pub async fn db_to_bytes(&self) -> Result<Vec<u8>, Error> {
        let mut memory_wallet_bytes = Vec::new();
        self.db.read().await.encode(&mut memory_wallet_bytes)?;
        Ok(memory_wallet_bytes)
    }
}

impl<W, T, AccountId, NoteRef> Wallet<W, T>
where
    W: WalletRead<AccountId = AccountId>
        + WalletWrite
        + InputSource<
            AccountId = <W as WalletRead>::AccountId,
            Error = <W as WalletRead>::Error,
            NoteRef = NoteRef,
        > + WalletCommitmentTrees,

    AccountId: Copy
        + Debug
        + Eq
        + Hash
        + Default
        + Send
        + Sync
        + ConditionallySelectable
        + Serialize
        + DeserializeOwned
        + 'static,
    NoteRef: Copy + Eq + Ord + Debug,
    Error: From<<W as WalletRead>::Error>,

    <W as WalletRead>::Error: std::error::Error + Send + Sync + 'static,
    <W as WalletCommitmentTrees>::Error: std::error::Error + Send + Sync + 'static,

    // GRPC connection Trait Bounds
    T: GrpcService<tonic::body::Body> + Clone,
    T::Error: Into<StdError>,
    T::ResponseBody: Body<Data = Bytes> + std::marker::Send + 'static,
    <T::ResponseBody as Body>::Error: Into<StdError> + std::marker::Send,
{
    /// Create a new instance of a Zcash wallet for a given network
    pub fn new(
        db: W,
        client: T,
        network: Network,
        min_confirmations: ConfirmationsPolicy,
    ) -> Result<Self, Error> {
        Ok(Wallet {
            db: Arc::new(RwLock::new(db)),
            client: CompactTxStreamerClient::new(client),
            network,
            min_confirmations,
            target_note_count: 4,
            min_split_output_value: 10000000,
        })
    }

    /// Add a new account to the wallet
    ///
    /// # Arguments
    /// seed_phrase - mnemonic phrase to initialise the wallet
    /// account_id - The HD derivation index to use. Can be any integer
    /// birthday_height - The block height at which the account was created, optionally None and the current height is used
    ///
    pub async fn create_account(
        &self,
        account_name: &str,
        seed_phrase: &str,
        account_hd_index: u32,
        birthday_height: Option<u32>,
        key_source: Option<&str>,
    ) -> Result<AccountId, Error> {
        // decode the mnemonic and derive the first account
        let (usk, seed_fp) = usk_from_seed_str(seed_phrase, account_hd_index, &self.network)?;
        let ufvk = usk.to_unified_full_viewing_key();

        let derivation =
            Zip32Derivation::new(seed_fp, zip32::AccountId::try_from(account_hd_index)?);

        tracing::info!("Key successfully decoded. Importing into wallet");

        self.import_account_ufvk(
            account_name,
            &ufvk,
            birthday_height,
            AccountPurpose::Spending {
                derivation: Some(derivation),
            },
            key_source,
        )
        .await
    }

    pub async fn import_ufvk(
        &self,
        account_name: &str,
        ufvk: &UnifiedFullViewingKey,
        purpose: AccountPurpose,
        birthday_height: Option<u32>,
        key_source: Option<&str>,
    ) -> Result<AccountId, Error> {
        self.import_account_ufvk(account_name, ufvk, birthday_height, purpose, key_source)
            .await
    }

    /// Helper method for importing an account directly from a Ufvk or from seed.
    async fn import_account_ufvk(
        &self,
        account_name: &str,
        ufvk: &UnifiedFullViewingKey,
        birthday_height: Option<u32>,
        purpose: AccountPurpose,
        key_source: Option<&str>,
    ) -> Result<AccountId, Error> {
        tracing::info!("Importing account");
        let mut client = self.client.clone();
        let birthday = match birthday_height {
            Some(height) => height,
            None => {
                let chain_tip: u32 = client
                    .get_latest_block(service::ChainSpec::default())
                    .await?
                    .into_inner()
                    .height
                    .try_into()
                    .expect("block heights must fit into u32");
                chain_tip - 100
            }
        };
        // Construct an `AccountBirthday` for the account's birthday.
        let birthday = {
            // Fetch the tree state corresponding to the last block prior to the wallet's
            // birthday height. NOTE: THIS APPROACH LEAKS THE BIRTHDAY TO THE SERVER!
            let request = service::BlockId {
                height: (birthday - 1).into(),
                ..Default::default()
            };
            let treestate = client.get_tree_state(request).await?.into_inner();
            AccountBirthday::from_treestate(treestate, None).map_err(|_| Error::Birthday)?
        };

        Ok(self
            .db
            .write()
            .await
            .import_account_ufvk(account_name, ufvk, &birthday, purpose, key_source)?
            .id())
    }

    pub async fn suggest_scan_ranges(&self) -> Result<Vec<BlockRange>, Error> {
        Ok(self.db.read().await.suggest_scan_ranges().map(|ranges| {
            ranges
                .iter()
                .map(|scan_range| {
                    BlockRange(
                        scan_range.block_range().start.into(),
                        scan_range.block_range().end.into(),
                    )
                })
                .collect()
        })?)
    }

    pub async fn sync(&self) -> Result<(), Error> {
        let mut client = self.client.clone();
        // TODO: This should be held in the Wallet struct so we can download in parallel
        let db_cache = MemBlockCache::new();

        let mut db = self.db.write().await;
        run(
            &mut client,
            &self.network.clone(),
            &db_cache,
            &mut *db,
            BATCH_SIZE,
        )
        .await
        .map_err(Into::into)
    }

    pub async fn get_wallet_summary(&self) -> Result<Option<WalletSummary<AccountId>>, Error> {
        Ok(self
            .db
            .read()
            .await
            .get_wallet_summary(self.min_confirmations)?)
    }

    /// Returns the pool that change goes to in a transaction mined next, chosen from the network
    /// upgrade in force at that height (Ironwood since NU6.3).
    async fn change_pool(&self) -> Result<ShieldedPool, Error> {
        let tip = self.db.read().await.chain_height()?.ok_or_else(|| {
            Error::Generic("Wallet has not been synced yet. Please sync first.".to_string())
        })?;
        let target_height: BlockHeight = tip + 1;
        Ok(change_pool_at(&self.network, target_height))
    }

    ///
    /// Create a transaction proposal to send funds from the wallet to a given address
    ///
    pub async fn propose_transfer(
        &self,
        account_id: AccountId,
        to_address: ZcashAddress,
        value: u64,
    ) -> Result<Proposal<StandardFeeRule, NoteRef>, Error> {
        let input_selector = GreedyInputSelector::new();

        let change_pool = self.change_pool().await?;
        let change_strategy = MultiOutputChangeStrategy::new(
            StandardFeeRule::Zip317,
            None,
            change_pool,
            DustOutputPolicy::default(),
            SplitPolicy::with_min_output_value(
                NonZeroUsize::new(self.target_note_count)
                    .ok_or(Error::FailedToCreateTransaction)?,
                Zatoshis::from_u64(self.min_split_output_value)?,
            ),
        );
        let request = TransactionRequest::new(vec![Payment::without_memo(
            to_address,
            Zatoshis::from_u64(value)?,
        )])?;

        tracing::info!("Chain height: {:?}", self.db.read().await.chain_height()?);
        tracing::info!(
            "target and anchor heights: {:?}",
            self.db
                .read()
                .await
                .get_target_and_anchor_heights(self.min_confirmations.trusted())?
        );
        let mut db = self.db.write().await;
        let proposal = propose_transfer::<_, _, _,_, <W as WalletCommitmentTrees>::Error>(
            &mut *db,
            &self.network,
            account_id,
            &input_selector,
            &change_strategy,
            request,
            self.min_confirmations,
            // client_backend 0.24 added a spend policy (which pools/transparent
            // sources may be spent) and an explicit proposed tx version. Default
            // spend policy preserves prior behaviour; `None` lets the builder pick
            // the tx version for the target height (v6 post-NU6.3 activation).
            &SpendPolicy::default(),
            // client_backend 0.25 added optional input locking; no locks are held across calls.
            None,
            None,
        )
        .map_err(|_e| Error::Generic("something bad happened when calling propose transfer. Possibly insufficient balance..".to_string()))?;
        tracing::info!("Transfer proposal created");
        Ok(proposal)
    }

    ///
    /// Do the proving and signing required to create one or more transaction from the proposal. Created transactions are stored in the wallet database.
    ///
    /// Note: At the moment this requires a USK but ideally we want to be able to hand the signing off to a separate service
    ///     e.g. browser plugin, hardware wallet, etc. Will need to look into refactoring librustzcash create_proposed_transactions to allow for this
    ///
    pub async fn create_proposed_transactions(
        &self,
        proposal: Proposal<StandardFeeRule, NoteRef>,
        usk: &UnifiedSpendingKey,
    ) -> Result<NonEmpty<TxId>, Error> {
        let prover = LocalTxProver::bundled();
        let mut db = self.db.write().await;
        let transactions = create_proposed_transactions::<
            _,
            _,
            <MemoryWalletDb<Network> as InputSource>::Error,
            _,
            <StandardFeeRule as FeeRule>::Error,
            _,
        >(
            &mut *db,
            &self.network,
            &WalletClock,
            &mut rand10::rng(),
            &prover,
            &prover,
            &SpendingKeys::from_unified_spending_key(usk.clone()),
            OvkPolicy::Sender,
            &proposal,
            // client_backend 0.24 added an explicit expiry height; `None` keeps the
            // builder's default expiry behaviour.
            None,
        )
        .map_err(|_| Error::FailedToCreateTransaction)?;
        Ok(transactions)
    }

    pub async fn send_authorized_transactions(&self, txids: &NonEmpty<TxId>) -> Result<(), Error> {
        let mut client = self.client.clone();
        for txid in txids.iter() {
            let (txid, raw_tx) = self
                .db
                .read()
                .await
                .get_transaction(*txid)?
                .map(|tx| {
                    let mut raw_tx = service::RawTransaction::default();
                    tx.write(&mut raw_tx.data).unwrap(); // safe to unwrap here as we know the tx is valid
                    (tx.txid(), raw_tx)
                })
                .ok_or(Error::TransactionNotFound(*txid))?;

            let response = client.send_transaction(raw_tx).await?.into_inner();

            if response.error_code != 0 {
                tracing::error!(
                    "Transaction rejected by network: code={}, reason={}",
                    response.error_code,
                    response.error_message
                );

                // Provide actionable hint for common rejection reasons
                let hint = if response.error_message.contains("unknown-anchor") {
                    " (Wallet out of sync - try resyncing)"
                } else if response.error_message.contains("missingorspent") {
                    " (UTXO already spent - try resyncing)"
                } else if response.error_message.contains("duplicate-nullifier") {
                    " (Note already spent - try resyncing)"
                } else {
                    ""
                };

                return Err(Error::SendFailed {
                    code: response.error_code,
                    reason: format!("{}{}", response.error_message, hint),
                });
            } else {
                tracing::info!("Transaction {} sent successfully :)", txid);
            }
        }
        Ok(())
    }

    ///
    /// A helper function that creates a proposal, creates a transaction from the proposal and then submits it
    ///
    pub async fn transfer(
        &self,
        seed_phrase: &str,
        account_hd_index: u32,
        from_account_id: AccountId,
        to_address: ZcashAddress,
        value: u64,
    ) -> Result<(), Error> {
        let (usk, _) = usk_from_seed_str(seed_phrase, account_hd_index, &self.network)?;
        let proposal = self
            .propose_transfer(from_account_id, to_address, value)
            .await?;
        // TODO: Add callback for approving the transaction here
        let txids = self.create_proposed_transactions(proposal, &usk).await?;

        // send the transactions to the network!!
        tracing::info!("Sending transactions");
        self.send_authorized_transactions(&txids).await
    }

    pub async fn pczt_shield(&self, account_id: AccountId) -> Result<Pczt, Error> {
        tracing::info!("pczt_shield: Starting for account {:?}", account_id);

        // Ensure wallet is synced to latest block before creating transaction
        // This prevents anchor mismatch errors where the commitment tree is out of sync
        let mut client = self.client.clone();
        let chain_tip: u32 = client
            .get_latest_block(service::ChainSpec::default())
            .await?
            .into_inner()
            .height
            .try_into()
            .expect("block heights must fit into u32");

        let wallet_height = self.db.read().await.chain_height()?;
        if let Some(wallet_height) = wallet_height {
            let wallet_height_u32: u32 = wallet_height.into();
            if chain_tip.saturating_sub(wallet_height_u32) > 10 {
                tracing::warn!(
                    "Wallet not fully synced: wallet={} < chain_tip={}. Syncing now...",
                    wallet_height_u32,
                    chain_tip
                );
                // Trigger sync before proceeding to ensure valid anchors
                drop(client); // Release client before sync
                self.sync().await?;
                tracing::info!("pczt_shield: Sync completed, proceeding with transaction creation");
            }
        } else {
            return Err(Error::Generic(
                "Wallet has not been synced yet. Please sync before shielding.".to_string(),
            ));
        }

        let change_pool = self.change_pool().await?;
        let change_strategy = MultiOutputChangeStrategy::new(
            StandardFeeRule::Zip317,
            None,
            change_pool,
            DustOutputPolicy::default(),
            SplitPolicy::with_min_output_value(
                NonZeroUsize::new(self.target_note_count)
                    .ok_or(Error::FailedToCreateTransaction)?,
                Zatoshis::from_u64(self.min_split_output_value)?,
            ),
        );

        let input_selector = GreedyInputSelector::new();
        let mut db = self.db.write().await;

        // Shield all funds immediately
        let max_height = match db.chain_height()? {
            Some(max_height) => {
                tracing::info!("pczt_shield: max_height = {:?}", max_height);
                max_height
            }
            // If we haven't scanned anything, there's nothing to do.
            None => {
                tracing::error!("pczt_shield: No chain height - haven't scanned yet");
                return Err(Error::Generic(
                    "Havent scanned yet, cant shield".to_string(),
                ));
            }
        };

        let transparent_balances =
            db.get_transparent_balances(account_id, max_height.into(), self.min_confirmations)?;
        tracing::info!(
            "pczt_shield: transparent_balances count: {}",
            transparent_balances.len()
        );
        for (addr, balance) in &transparent_balances {
            tracing::info!("pczt_shield: address {:?} has balance {:?}", addr, balance);
        }

        let from_addrs = transparent_balances.into_keys().collect::<Vec<_>>();
        tracing::info!("pczt_shield: from_addrs count: {}", from_addrs.len());
        for addr in &from_addrs {
            tracing::info!("pczt_shield: shielding from address {:?}", addr);
        }

        tracing::info!(
            "pczt_shield: Calling propose_shielding with threshold {:?}",
            SHIELDING_THRESHOLD
        );
        let proposal = propose_shielding::<_, _, _, _, <W as WalletCommitmentTrees>::Error>(
            &mut *db,
            &self.network,
            &input_selector,
            &change_strategy,
            SHIELDING_THRESHOLD, // use a shielding threshold above a marginal fee transaction plus some value like Zashi does.
            &from_addrs,
            account_id,
            self.min_confirmations, // librustzcash operates under the assumption of zero or one conf being the same but that could change.
            CoinbaseFilter::AllTransparentOutputs, // shield all transparent outputs (preserves pre-0.23 behavior, before this filter existed)
            None,                                  // no input locking
        )
        .map_err(|e| {
            tracing::error!("pczt_shield: propose_shielding failed: {:?}", e);
            Error::from_proposal(e, |e| Error::Generic(format!("Error when shielding: {e}")))
        })?;
        tracing::info!("pczt_shield: proposal created successfully");

        tracing::info!("pczt_shield: Creating PCZT from proposal");
        let pczt = create_pczt_from_proposal::<
            _,
            _,
            <MemoryWalletDb<Network> as InputSource>::Error,
            _,
            <StandardFeeRule as FeeRule>::Error,
            _,
        >(
            &mut *db,
            &self.network,
            &WalletClock,
            &mut rand10::rng(),
            account_id,
            OvkPolicy::Sender,
            &proposal,
            // Explicit expiry height (None = builder default) and the padding of the
            // Orchard-family bundles of the created PCZT.
            None,
            BundlePadding::DEFAULT,
        )
        .map_err(|e| {
            tracing::error!("pczt_shield: create_pczt_from_proposal failed: {:?}", e);
            Error::PcztCreate(format!("{e:?}"))
        })?;
        tracing::info!("pczt_shield: PCZT created from proposal successfully");

        Ok(pczt)
    }
    ///
    /// Create a PCZT
    ///
    pub async fn pczt_create(
        &self,
        account_id: AccountId,
        to_address: ZcashAddress,
        value: u64,
    ) -> Result<Pczt, Error> {
        // Ensure wallet is synced before creating transaction to prevent expiry errors
        let mut client = self.client.clone();
        let chain_tip: u32 = client
            .get_latest_block(service::ChainSpec::default())
            .await?
            .into_inner()
            .height
            .try_into()
            .expect("block heights must fit into u32");

        let wallet_height = self.db.read().await.chain_height()?;
        if let Some(wallet_height) = wallet_height {
            let wallet_height_u32: u32 = wallet_height.into();
            if chain_tip.saturating_sub(wallet_height_u32) > 10 {
                tracing::warn!(
                    "pczt_create: Wallet not fully synced: wallet={} < chain_tip={}. Syncing now...",
                    wallet_height_u32,
                    chain_tip
                );
                drop(client);
                self.sync().await?;
                tracing::info!("pczt_create: Sync completed, proceeding with transaction creation");
            }
        } else {
            return Err(Error::Generic(
                "Wallet has not been synced yet. Please sync before transferring.".to_string(),
            ));
        }

        // Create the PCZT.
        let change_pool = self.change_pool().await?;
        let change_strategy = MultiOutputChangeStrategy::new(
            StandardFeeRule::Zip317,
            None,
            change_pool,
            DustOutputPolicy::default(),
            SplitPolicy::with_min_output_value(
                NonZeroUsize::new(self.target_note_count)
                    .ok_or(Error::FailedToCreateTransaction)?,
                Zatoshis::from_u64(self.min_split_output_value)?,
            ),
        );

        let input_selector = GreedyInputSelector::new();
        let request = TransactionRequest::new(vec![Payment::without_memo(
            to_address,
            Zatoshis::from_u64(value)?,
        )])?;
        let mut db = self.db.write().await;
        let proposal = propose_transfer::<_, _, _, _, <W as WalletCommitmentTrees>::Error>(
            &mut *db,
            &self.network,
            account_id,
            &input_selector,
            &change_strategy,
            request,
            self.min_confirmations,
            &SpendPolicy::default(),
            // client_backend 0.25 added optional input locking; no locks are held across calls.
            None,
            None,
        )
        .map_err(|e| {
            Error::from_proposal(e, |e| {
                Error::Generic(format!("Could not build the payment: {e}"))
            })
        })?;
        tracing::info!("PCZT proposal created");
        let pczt = create_pczt_from_proposal::<
            _,
            _,
            <MemoryWalletDb<Network> as InputSource>::Error,
            _,
            <StandardFeeRule as FeeRule>::Error,
            _,
        >(
            &mut *db,
            &self.network,
            &WalletClock,
            &mut rand10::rng(),
            account_id,
            OvkPolicy::Sender,
            &proposal,
            // Explicit expiry height (None = builder default) and the padding of the
            // Orchard-family bundles of the created PCZT.
            None,
            BundlePadding::DEFAULT,
        )
        .map_err(|e| {
            tracing::error!("pczt_create: create_pczt_from_proposal failed: {:?}", e);
            Error::PcztCreate(format!("{e:?}"))
        })?;
        Ok(pczt)
    }

    /// Sweep an account's entire spendable shielded balance (all pools) to `to_address`
    /// with no change — the v1 → v2 migration. Transparent funds are not swept.
    pub async fn pczt_sweep(
        &self,
        account_id: AccountId,
        to_address: ZcashAddress,
    ) -> Result<Pczt, Error> {
        // Ensure the wallet is synced before building, to avoid expiry/anchor errors.
        let mut client = self.client.clone();
        let chain_tip: u32 = client
            .get_latest_block(service::ChainSpec::default())
            .await?
            .into_inner()
            .height
            .try_into()
            .expect("block heights must fit into u32");

        let wallet_height = self.db.read().await.chain_height()?;
        if let Some(wallet_height) = wallet_height {
            let wallet_height_u32: u32 = wallet_height.into();
            if chain_tip.saturating_sub(wallet_height_u32) > 10 {
                drop(client);
                self.sync().await?;
            }
        } else {
            return Err(Error::Generic(
                "Wallet has not been synced yet. Please sync before migrating.".to_string(),
            ));
        }

        let spend_pools = [
            ShieldedPool::Sapling,
            ShieldedPool::Orchard,
            ShieldedPool::Ironwood,
        ];

        let mut db = self.db.write().await;
        let proposal = propose_send_max_transfer::<_, _, _, <W as WalletCommitmentTrees>::Error>(
            &mut *db,
            &self.network,
            account_id,
            &spend_pools,
            &StandardFeeRule::Zip317,
            to_address,
            None,
            // Fail rather than hand back a partial sweep that looks complete.
            MaxSpendMode::Everything,
            self.min_confirmations,
            &LockedInputPolicy::Exclude,
            None,
        )
        .map_err(|e| {
            Error::from_proposal(e, |e| {
                Error::Generic(format!(
                    "Could not build the migration sweep. Wait for sync to finish and shield any \
                     transparent funds first, then retry. ({e})"
                ))
            })
        })?;

        let pczt = create_pczt_from_proposal::<
            _,
            _,
            <MemoryWalletDb<Network> as InputSource>::Error,
            _,
            <StandardFeeRule as FeeRule>::Error,
            _,
        >(
            &mut *db,
            &self.network,
            &WalletClock,
            &mut rand10::rng(),
            account_id,
            OvkPolicy::Sender,
            &proposal,
            None,
            BundlePadding::DEFAULT,
        )
        .map_err(|e| Error::PcztCreate(format!("{e:?}")))?;
        Ok(pczt)
    }

    ///
    /// Prove a PCZT
    ///
    pub async fn pczt_prove(
        &self,
        pczt: Pczt,
        sapling_proof_gen_key: Option<ProofGenerationKey>,
    ) -> Result<Pczt, Error> {
        // Add Sapling proof generation key.
        // TODO: Check to see if there is any sapling in here in the first place
        let pczt = if let Some(sapling_proof_gen_key) = sapling_proof_gen_key {
            Updater::new(pczt)
                .update_sapling_with(|mut updater| {
                    let non_dummy_spends = updater
                        .bundle()
                        .spends()
                        .iter()
                        .enumerate()
                        // Dummy spends will already have a proof generation key.
                        .filter(|(_, spend)| spend.proof_generation_key().is_none())
                        .map(|(index, spend)| {
                            (
                                index,
                                spend
                                    .zip32_derivation()
                                    .as_ref()
                                    .map(|d| (*d.seed_fingerprint(), d.derivation_path().clone())),
                            )
                        })
                        .collect::<Vec<_>>();

                    // Assume all non-dummy spent notes are from the same account.
                    for (index, _) in non_dummy_spends {
                        updater.update_spend_with(index, |mut spend_updater| {
                            spend_updater.set_proof_generation_key(sapling_proof_gen_key.clone())
                        })?;
                    }

                    Ok(())
                })
                .map_err(|e| {
                    Error::PcztProve(format!("Failed to add Sapling proof generation key: {e:?}"))
                })?
                .finish()
        } else {
            pczt
        };

        let branch = BranchId::try_from(*pczt.global().consensus_branch_id()).map_err(|e| {
            Error::PcztProve(format!("PCZT has an unknown consensus branch id: {e:?}"))
        })?;

        let prover = LocalTxProver::bundled();
        let mut proofs = Prover::new(pczt);
        if proofs.requires_orchard_proof() || proofs.requires_ironwood_proof() {
            // Orchard-family bundles need a circuit version (from the consensus branch).
            // Computed lazily, so a transparent/Sapling-only PCZT never needs it.
            let orchard_circuit_version = orchard_circuit_version(branch).ok_or_else(|| {
                Error::PcztProve(format!(
                    "Cannot create Orchard proofs for consensus branch {branch:?}"
                ))
            })?;
            let proving_key = orchard::circuit::ProvingKey::build(orchard_circuit_version);
            if proofs.requires_orchard_proof() {
                proofs = proofs
                    .create_orchard_proof(rand10::rng(), &proving_key)
                    .map_err(|e| {
                        Error::PcztProve(format!("Failed to create Orchard proof: {e:?}"))
                    })?;
            }
            if proofs.requires_ironwood_proof() {
                proofs = proofs
                    .create_ironwood_proof(rand10::rng(), &proving_key)
                    .map_err(|e| {
                        Error::PcztProve(format!("Failed to create Ironwood proof: {e:?}"))
                    })?;
            }
        }
        let pczt = proofs
            .create_sapling_proofs(rand10::rng(), &prover, &prover)
            .map_err(|e| Error::PcztProve(format!("Failed to create Sapling proofs: {e:?}")))?
            .finish();
        Ok(pczt)
    }

    /// Extracts, stores and broadcasts the transaction in `pczt`, returning its txid as
    /// raw-byte hex (matching the transaction-history encoding) so callers can track when
    /// it is mined — the migration flow waits for ≥1 confirmation before switching.
    pub async fn pczt_send(&self, pczt: Pczt) -> Result<PcztSendOutcome, Error> {
        // Verify the wallet is sufficiently synced before sending
        // The network only accepts anchors within the last 100 blocks
        let mut client = self.client.clone();
        let chain_tip: u32 = client
            .get_latest_block(service::ChainSpec::default())
            .await?
            .into_inner()
            .height
            .try_into()
            .expect("block heights must fit into u32");

        let db_read = self.db.read().await;
        let fully_scanned = db_read.chain_height()?;
        drop(db_read);

        if let Some(scanned_height) = fully_scanned {
            let scanned_height_u32: u32 = scanned_height.into();
            let blocks_behind = chain_tip.saturating_sub(scanned_height_u32);
            if blocks_behind > 100 {
                tracing::error!(
                    "Wallet too far behind: scanned={}, chain_tip={}, blocks_behind={}",
                    scanned_height_u32,
                    chain_tip,
                    blocks_behind
                );
                return Err(Error::Generic(format!(
                    "Wallet is {blocks_behind} blocks behind the chain tip. Please sync before sending (max allowed: 100 blocks)."
                )));
            }
            tracing::info!(
                "pczt_send: Anchor validation passed. Wallet is {} blocks behind chain tip.",
                blocks_behind
            );
        } else {
            return Err(Error::Generic(
                "Wallet has not been synced yet. Please sync before sending.".to_string(),
            ));
        }

        // Build the Orchard verifying key with the circuit version for this PCZT's target
        // branch (Nu6_3 -> PostNu6_3, else FixedPostNu6_2), matching how the proof was
        // created. See the proving-key derivation in the pczt_prove path.
        let branch = BranchId::try_from(*pczt.global().consensus_branch_id()).map_err(|e| {
            Error::PcztSend(format!("PCZT has an unknown consensus branch id: {e:?}"))
        })?;
        let orchard_circuit_version = orchard_circuit_version(branch).ok_or_else(|| {
            Error::PcztSend(format!(
                "Cannot verify Orchard proofs for consensus branch {branch:?}"
            ))
        })?;
        let prover = LocalTxProver::bundled();
        let (spend_vk, output_vk) = prover.verifying_keys();
        let mut db = self.db.write().await;
        let txid = extract_and_store_transaction_from_pczt::<_, ()>(
            &mut *db,
            &WalletClock,
            &mut rand10::rng(),
            pczt,
            Some((&spend_vk, &output_vk)),
            Some(&orchard::circuit::VerifyingKey::build(
                orchard_circuit_version,
            )),
        )
        .map_err(|e| {
            Error::PcztSend(format!(
                "Failed to extract and store transaction from PCZT: {e:?}"
            ))
        })?;
        drop(db);
        // Tx is stored and notes marked spent; broadcast can still fail after the network accepts it.
        // Return the txid either way so the caller rebroadcasts this tx, not a second payment.
        let txid_hex = hex::encode(txid.as_ref());
        match self
            .send_authorized_transactions(&NonEmpty::new(txid))
            .await
        {
            Ok(()) => Ok(PcztSendOutcome::Sent { txid: txid_hex }),
            Err(Error::SendFailed { code, reason }) => Ok(PcztSendOutcome::BroadcastFailed {
                txid: txid_hex,
                code,
                reason,
            }),
            Err(Error::Grpc(status)) => Ok(PcztSendOutcome::BroadcastFailed {
                txid: txid_hex,
                code: -1,
                reason: status.to_string(),
            }),
            Err(e) => Err(e),
        }
    }

    /// Rebroadcast an already-stored transaction by txid. Idempotent: a txid is mined at most
    /// once, so resending a tx the network already has can never create a second payment.
    pub async fn rebroadcast_transaction(&self, txid: TxId) -> Result<PcztSendOutcome, Error> {
        let txid_hex = hex::encode(txid.as_ref());
        match self
            .send_authorized_transactions(&NonEmpty::new(txid))
            .await
        {
            Ok(()) => Ok(PcztSendOutcome::Sent { txid: txid_hex }),
            // The network already knowing this tx is success, not failure.
            Err(Error::SendFailed { reason, .. }) if tx_already_known(&reason) => {
                Ok(PcztSendOutcome::Sent { txid: txid_hex })
            }
            Err(Error::SendFailed { code, reason }) => Ok(PcztSendOutcome::BroadcastFailed {
                txid: txid_hex,
                code,
                reason,
            }),
            Err(Error::Grpc(status)) => Ok(PcztSendOutcome::BroadcastFailed {
                txid: txid_hex,
                code: -1,
                reason: status.to_string(),
            }),
            Err(e) => Err(e),
        }
    }

    pub fn pczt_combine(&self, pczts: Vec<Pczt>) -> Result<Pczt, Error> {
        Combiner::new(pczts)
            .combine()
            .map_err(|e| Error::PcztCombine(format!("Failed to combine PCZT: {e:?}")))
    }
}

pub(crate) fn usk_from_seed_str(
    seed: &str,
    account_id: u32,
    network: &Network,
) -> Result<(UnifiedSpendingKey, SeedFingerprint), Error> {
    let mnemonic = <Mnemonic<English>>::from_phrase(seed).map_err(|_| Error::InvalidSeedPhrase)?;
    let seed = {
        let mut seed = mnemonic.to_seed("");
        let secret = seed.to_vec();
        seed.zeroize();
        SecretVec::new(secret)
    };
    let seed_fingerprint =
        SeedFingerprint::from_seed(seed.expose_secret()).expect("seed fingerprint");
    let usk = UnifiedSpendingKey::from_seed(network, seed.expose_secret(), account_id.try_into()?)?;
    Ok((usk, seed_fingerprint))
}

#[cfg(test)]
mod pczt_send_outcome_tests {
    use super::{tx_already_known, PcztSendOutcome};

    #[test]
    fn already_known_broadcast_errors_are_treated_as_success() {
        for r in [
            "tx already in mempool",
            "txn-already-known",
            "txn-already-in-mempool",
            "transaction already in the memory pool",
            "already in block chain",
        ] {
            assert!(tx_already_known(r), "should treat as already-known: {r}");
        }
        for r in [
            "temporary failure, please try again",
            "insufficient fee",
            "",
            // Generic wording with no mempool/chain context must NOT be read as acceptance.
            "Duplicate transaction",
            "already rejected",
            // A conflicting double-spend: our inputs are gone, but THIS tx was not accepted.
            "inputs already spent",
            "txn-mempool-conflict",
            "missing or spent inputs",
        ] {
            assert!(!tx_already_known(r), "must NOT treat as already-known: {r}");
        }
    }

    #[test]
    fn outcome_serializes_with_status_tag_and_txid() {
        let sent = serde_json::to_value(PcztSendOutcome::Sent { txid: "ab".into() }).unwrap();
        assert_eq!(sent["status"], "sent");
        assert_eq!(sent["txid"], "ab");

        let failed = serde_json::to_value(PcztSendOutcome::BroadcastFailed {
            txid: "cd".into(),
            code: 7,
            reason: "boom".into(),
        })
        .unwrap();
        assert_eq!(failed["status"], "broadcast_failed");
        assert_eq!(failed["txid"], "cd");
        assert_eq!(failed["code"], 7);
    }
}
