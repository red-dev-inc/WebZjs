# Zcash + WebZjs: A Beginner's Guide to This Repository

> **Who this is for:** a developer who knows general programming (JS/TS, maybe some Rust) but
> has **never worked with Zcash**. Read top to bottom the first time. Each section builds on the
> one before it.
>
> **Reflects:** the `main` branch (commit `317d790`). Everything described here is in `main`
> today.

**Contents**

1. [Zcash in 10 minutes](#1-zcash-in-10-minutes)
2. [Why a Zcash wallet is hard to build (especially in a browser)](#2-why-a-zcash-wallet-is-hard-to-build-especially-in-a-browser)
3. [What this repository is](#3-what-this-repository-is)
4. [Architecture: who holds what key, and how a payment flows](#4-architecture-who-holds-what-key-and-how-a-payment-flows)
5. [The main problem solved: dialog spoofing (blind signing)](#5-the-main-problem-solved-dialog-spoofing-blind-signing)
6. [The second problem: NU6.3 / Ironwood migration](#6-the-second-problem-nu63--ironwood-migration)
7. [Real-world walkthrough: Alice pays Bob](#7-real-world-walkthrough-alice-pays-bob)
8. [How to run and test it yourself (3 levels)](#8-how-to-run-and-test-it-yourself-3-levels)
9. [Code map: where to look for what](#9-code-map-where-to-look-for-what)
10. [Review notes: things I noticed](#10-review-notes-things-i-noticed)
11. [Glossary](#11-glossary)

---

## 1. Zcash in 10 minutes

### 1.1 The one-line version

**Zcash is Bitcoin with an optional privacy layer.** It started in 2016 from Bitcoin's codebase.
Its coin is **ZEC**, and it adds cryptography (zero-knowledge proofs) that lets you send money
**without the public seeing who sent it, who received it, or how much**.

### 1.2 Units

| Unit | Value | Like... |
|---|---|---|
| 1 ZEC | 100,000,000 zatoshis | 1 BTC = 100,000,000 satoshis |
| 1 zatoshi ("zat") | 0.00000001 ZEC | the smallest unit |

The code always works in **zatoshis** (integers) to avoid floating-point errors. You'll see
`zecToZats()` and `zatsToZec()` helpers everywhere.

### 1.3 Bitcoin vs Ethereum vs Zcash: what can the public see?

| | Bitcoin | Ethereum | Zcash (shielded) |
|---|---|---|---|
| Sender visible? | Yes | Yes | **No** |
| Receiver visible? | Yes | Yes | **No** |
| Amount visible? | Yes | Yes | **No** |
| Your balance visible? | Yes (anyone can add up your coins) | Yes | **No** |

**Real-world analogy:**
- **Bitcoin/Ethereum** are like a bank statement posted on a public noticeboard. Your name is
  replaced by an account number, but anyone can read every line.
- **Zcash shielded** is like a sealed envelope dropped into a locked ballot box. Everyone can see
  that *an* envelope went in, and a mathematical proof guarantees it's valid (no money created
  from nothing, no double-spending). Only the recipient can open it.

### 1.4 "Pools": the different vaults inside Zcash

This is **the most important concept** for this repo. Zcash has several separate "vaults"
(called **pools**), each with different technology. Money in one pool must be explicitly moved to
another pool.

| Pool | Introduced | Address looks like | Private? | Notes |
|---|---|---|---|---|
| **Transparent** | 2016 | `t1...` | ❌ No, works exactly like Bitcoin | Exchanges often use this |
| Sprout | 2016 | `zc...` | ✅ | Old and deprecated. Ignore it. |
| **Sapling** | 2018 | `zs1...` | ✅ | Fast, widely used |
| **Orchard** | 2022 (NU5) | inside a `u1...` address | ✅ | Current standard. No "trusted setup" (Halo 2 proofs) |
| **Ironwood** | NU6.3 (see §6) | inside a `u1...` address | ✅ | New pool that this repo adds support for |

**Unified Address (UA)**, starting `u1...`: one address string that bundles several
"receivers" (an Orchard receiver, a Sapling receiver, maybe a transparent one). The sender's
wallet picks the best one it supports. Standard: ZIP-316.

**The turnstile:** when money moves *between* pools, the **amount** that crosses the boundary is
publicly visible on-chain. Moving from transparent → shielded is called **shielding**. Remember
this, because it matters for the migration warning in §6.

### 1.5 Notes: Zcash's version of "coins"

In Bitcoin, your wallet holds UTXOs ("unspent coins"). In shielded Zcash, the equivalent is a
**note**: an encrypted record that says "*value V belongs to address A*".

- **Note commitment** (`cmx` in Orchard, `cmu` in Sapling): a cryptographic fingerprint of a
  note that goes on-chain. It reveals nothing, but it *locks in* the note's contents.
  **This repo's security fix relies on this.** See §5.
- **Nullifier**: when you spend a note, you publish its nullifier. It marks the note as spent
  without revealing *which* note it was. This prevents double-spending.
- **Commitment tree / anchor**: all note commitments are put in a big Merkle tree. A spend
  proves "my note is somewhere in the tree at this root (the *anchor*)" without saying where.

### 1.6 Keys: spending vs viewing

Zcash splits keys into levels of power. **This is central to this repo's design.**

```
Seed phrase (24 words)                          ← master secret
   └── Unified Spending Key (USK)              ← CAN SPEND money. Most sensitive.
         └── Unified Full Viewing Key (UFVK)    ← can SEE everything in and out, CANNOT spend
               └── Incoming Viewing Key (IVK)   ← can see incoming only
                     └── Addresses (u1...)      ← safe to give out
```

**Analogy:** USK = the key to your safe. UFVK = a permanent CCTV feed of the safe (you see every
deposit and withdrawal, but you can't open it). Address = the slot in the door that people drop
money into.

Keys are derived from the seed via **ZIP-32** (Zcash's version of BIP-32 HD wallets). Zcash's
registered coin type is **133** (SLIP-44). You'll see `coinType: 133` in the Snap code.

### 1.7 Fees (ZIP-317)

Zcash uses a simple fee rule: **5,000 zats per "logical action", minimum 2 actions**. So most
simple sends cost **10,000 zats = 0.0001 ZEC**. The validation code in this repo enforces this
(`MARGINAL_FEE = 5_000`, `GRACE_ACTIONS = 2` in
[pczt_describe.rs](crates/webzjs-keys/src/pczt_describe.rs)).

### 1.8 Network Upgrades (NU)

Zcash changes its protocol through scheduled hard forks called **Network Upgrades**: NU5 (2022,
added Orchard; activation height 1,687,104, which you'll see as `NU5_ACTIVATION` in the
web-wallet), NU6, NU6.1, NU6.2, and **NU6.3**, which the current code targets. Each upgrade activates
at a specific **block height**. Wallet libraries must be updated or their transactions get
rejected after activation. This is why the librustzcash versions in `Cargo.toml` are pinned so
carefully.

### 1.9 Mainnet vs Testnet

- **Mainnet** (`"main"`): real ZEC, real money.
- **Testnet** (`"test"`): fake TAZ coins for testing, available from faucets.

⚠️ **Important for this repo:** the Snap and web-wallet are **hard-coded to mainnet**
(`const NETWORK = 'main'` in [signPczt.tsx](packages/snap/src/rpc/signPczt.tsx), and
`new WebWallet('main', ...)` in [WebzjsContext.tsx](packages/web-wallet/src/context/WebzjsContext.tsx)).
Any browser test that actually sends a transaction uses **real money**. See §8.

---

## 2. Why a Zcash wallet is hard to build (especially in a browser)

On Ethereum, a wallet asks a server "*what's the balance of 0xABC?*" and the server answers.
**On Zcash that's impossible**, because the server can't see whose notes are whose. That's the
whole point.

So a Zcash wallet must:

1. **Download every block** since the wallet was created (in compressed "compact block" form).
2. **Try to decrypt every single shielded output** with its viewing key ("trial decryption"). If
   decryption works, the note belongs to you.
3. **Maintain its own copy of the commitment tree**, so it can later prove its notes exist.
4. **Generate zero-knowledge proofs** when spending. This is CPU-heavy (seconds of computation).

**Analogy:** imagine a post office where every letter is in an identical sealed envelope with no
name on it. To find your mail you must try your key on *every envelope that has arrived since you
moved in*. That's syncing a Zcash wallet.

This creates the browser problems that WebZjs solves:

| Problem | WebZjs solution |
|---|---|
| Crypto is slow in JavaScript | Rust compiled to **WebAssembly (WASM)** |
| Trial-decrypting millions of outputs | **Multi-threaded WASM** (`wasm-bindgen-rayon`, Web Workers). This is why the server sets `Cross-Origin-Opener-Policy`/`Embedder-Policy` headers, which `SharedArrayBuffer` needs. |
| Where do blocks come from? | A **lightwalletd** server (e.g. `zec.rocks`) streams compact blocks over **gRPC** |
| Browsers can't speak raw gRPC | A **gRPC-Web proxy** sits in between. The web-wallet's default is `https://zjs.zec.rocks/mainnet`. You can run your own from the `traefik/` config. |
| Where to start scanning? | The **birthday height**: the block when the wallet was created. No need to scan older blocks. |

---

## 3. What this repository is

**WebZjs** is a **JavaScript/WASM SDK for building Zcash wallets in the browser**, plus two apps
built on it:

```
┌──────────────────────── WebZjs repo ─────────────────────────┐
│                                                              │
│  RUST CRATES (crates/)  ──compiled to WASM──►  JS packages   │
│   • webzjs-wallet   : sync, balances, build/prove/send txs   │
│   • webzjs-keys     : key derivation, PCZT sign/describe/    │
│                       validate  ◄── the security fix lives here
│   • webzjs-requests : ZIP-321 payment request URIs           │
│   • webzjs-common   : shared types (Network, Pczt, Summary)  │
│                                                              │
│  APPS (packages/)                                            │
│   • snap/       : MetaMask Snap = the "hardware wallet"      │
│                   (holds spending power, signs)              │
│   • web-wallet/ : React dApp = the UI (view-only wallet,     │
│                   syncs, builds transactions)                │
│   • e2e-tests/  : Playwright browser tests                   │
│                                                              │
│  INFRA                                                       │
│   • traefik/    : gRPC-Web proxy → zec.rocks lightwalletd    │
└──────────────────────────────────────────────────────────────┘
```

Under the hood it uses **librustzcash**, the official Zcash Rust libraries
(`zcash_client_backend`, `orchard`, `sapling-crypto`, `pczt`, …), pinned in
[Cargo.toml](Cargo.toml).

### 3.1 Who maintains it, and where it lives

ChainSafe originally built WebZjs. It is now published by **Zcash Community Grants (ZCG)** and
maintained by **red·dev**. Some older files and docs still mention ChainSafe (see §10).

| Thing | Value | Where it's set |
|---|---|---|
| npm scope for all packages | `@zcashcommunitygrants/…` | `package.json` files, `justfile` (`--scope zcashcommunitygrants`) |
| Snap package / version | `@zcashcommunitygrants/webzjs-zcash-snap` **v1.0.2**, named "Zcash WebZjs Wallet" | [snap.manifest.json](packages/snap/snap.manifest.json) |
| Production web-wallet (the only site allowed to talk to the Snap) | `https://webzjs.red.dev` | `allowedOrigins` in the manifest, `onInstall` in [index.tsx](packages/snap/src/index.tsx) |
| Default gRPC-Web proxy | `https://zjs.zec.rocks/mainnet` | [constants.ts](packages/web-wallet/src/config/constants.ts) |
| GitHub | `red-dev-inc/WebZjs` (this clone), with metadata pointing at `ZcashCommunityGrants/WebZjs` | `Cargo.toml` / `package.json` `repository` |

### What's a MetaMask Snap?

MetaMask natively supports only Ethereum-like chains. A **Snap** is a plugin that runs inside
MetaMask's sandbox and can add support for other chains. This Snap:

- asks MetaMask for entropy derived from the user's **MetaMask secret recovery phrase** at
  coin type 133 (`snap_getBip44Entropy`). So **the Zcash wallet comes from your existing
  MetaMask seed**, with no new seed phrase to write down.
- derives the Zcash spending key from that, **inside the sandbox**. The web page never sees it.
- shows **confirmation dialogs** (`snap_dialog`) that the web page cannot draw over or fake.

### What's a PCZT?

**PCZT = Partially Constructed Zcash Transaction.** It's a transaction file that is passed
between different parties ("roles"), and each one fills in its part:

```
Creator/Constructor → Signer → Prover → Extractor → broadcast
   (web-wallet)       (Snap)   (web-wallet)  (web-wallet)
```

It works like a contract that one person drafts, another signs, and a notary stamps. It's
what lets the **untrusted web page** do the heavy work while the **trusted Snap** only signs.

---

## 4. Architecture: who holds what key, and how a payment flows

### 4.1 Split of responsibilities

| Component | Holds | Trusted? | Does |
|---|---|---|---|
| **MetaMask + Snap** | Seed → **spending key (USK)** | ✅ Trusted (sandboxed) | Gives out the viewing key (with consent), **validates + displays + signs** PCZTs |
| **Web-wallet (dApp)** | **Viewing key (UFVK)** only | ⚠️ Untrusted (it's a web page: could be buggy, hacked, or phished) | Syncs the chain, shows balances, **creates** PCZTs, generates proofs, broadcasts |
| **gRPC-Web proxy** | nothing | — | Translates browser requests to lightwalletd |
| **lightwalletd** (`zec.rocks`) | nothing | — | Serves blocks, accepts transactions |

### 4.2 Setup flow (first time you connect)

```
User           Web-wallet (localhost:3000)          Snap (in MetaMask)
 │  click "Connect"  │                                     │
 │──────────────────►│  wallet_requestSnaps                │
 │                   │────────────────────────────────────►│ install, ask permissions
 │                   │  invokeSnap('getViewingKey')        │
 │                   │────────────────────────────────────►│ derive USK → UFVK
 │◄──────────────────┼─────── consent dialog ──────────────│ "Reveal Viewing Key to ..."
 │  approve          │                                     │
 │                   │◄──────────── UFVK (uview1...) ──────│
 │                   │ create_account_ufvk(UFVK, birthday) │
 │                   │ sync() via proxy → lightwalletd     │  (minutes; trial-decrypts blocks)
 │                   │ shows balance                       │
```

### 4.3 Send flow (where the security fix lives)

```
Web-wallet                                        Snap
  1. pczt_create(account, to, amount)   (builds the unsigned tx)
  2. invokeSnap('signPczt', { pcztHexTring, signDetails:{recipient, amount} })
     ───────────────────────────────────────────────►
                                    3. pczt_validate()  ← Layer B: hard gate, may REJECT
                                    4. pczt_describe()  ← Layer A: read the TRUTH from the PCZT
                                    5. snap_dialog: show verified outputs + any mismatch warning
                                    6. user approves → pczt_sign()
     ◄─────────────────────────────────────────────── signed PCZT (hex)
  7. pczt_prove()   (zero-knowledge proofs, CPU-heavy)
  8. pczt_send()    → proxy → lightwalletd → Zcash network
```

Code: [usePCZT.ts](packages/web-wallet/src/hooks/usePCZT.ts) (web-wallet side),
[signPczt.tsx](packages/snap/src/rpc/signPczt.tsx) (Snap side).

---

## 5. The main problem solved: dialog spoofing (blind signing)

### 5.1 The bug (what an unprotected Snap does)

Look at step 2 above. The web-wallet sends **two things** to the Snap:

1. `pcztHexTring`: the **actual transaction** (opaque bytes).
2. `signDetails: { recipient, amount }`: a **human-readable description** written by the web page.

A naive Snap would show the user `signDetails`, the web page's own description, and then sign
the PCZT bytes. **Nothing would check that the two matched.**

**Real-world analogy:** you hire an assistant to sign contracts. A scammer hands over a contract
with a sticky note saying *"pays your friend $10"*. The contract itself says *"pay the scammer
$1,000"*. Your assistant reads the sticky note, says "looks fine," and signs the contract.

**Who could exploit that?** Anyone who controls what the web page sends:
- a malicious site that the user allowed to talk to the Snap,
- an XSS bug or a compromised npm dependency in the web-wallet,
- a compromised hosting/CDN serving the web-wallet.

MetaMask Snaps exist precisely so that **a compromised web page can't steal your money**. Blind
signing would defeat that.

### 5.2 How `main` prevents it: "Show only what you can prove, sign only what you showed"

Two layers, both in Rust ([pczt_describe.rs](crates/webzjs-keys/src/pczt_describe.rs)), called
from [signPczt.tsx](packages/snap/src/rpc/signPczt.tsx):

**Layer A: `pczt_describe` (trusted display).**
Ignores `signDetails`. Reads each output straight from the PCZT and decodes the recipient and
value. Then it **recomputes the note commitment** from `(recipient, value, randomness)` and checks
it equals the commitment (`cmx`/`cmu`) that will actually be signed. If they match, the output is
marked `verified`. The displayed numbers are now *mathematically tied* to the signed bytes, so the
web page can't show one thing and sign another.

**Layer B: `pczt_validate` (hard gate).** It refuses to sign if:

| Check | Attack it blocks |
|---|---|
| Any input is **not under this user's key** | Tricking you into co-signing someone else's spend |
| Any value is **redacted/missing** | Hiding amounts so the balance can't be checked |
| A declared value **contradicts its value commitment** | Showing fake cleartext numbers |
| Any output is **not commitment-bound** (`verified = false`) | Displaying an output it can't prove |
| Outputs > inputs | Malformed tx |
| Fee < ZIP-317 minimum, or > 1000× the minimum | Draining funds through an absurd "fee" |

**Then the dialog** shows both views side by side: "*Verified from the PCZT*" (truth) and
"*Requested by site*" (the claim). If the amounts differ it shows **⚠ WARNING**.

Extra hardening:
- Rejecting amounts with more than 8 decimal places, so a truncated claim can't accidentally
  "match" ([signPczt.tsx `zecToZats`](packages/snap/src/rpc/signPczt.tsx)).
- **"FVK plant" defence**: an attacker pasting *your* key's derivation label onto *their* input to
  make it look like yours. Covered by
  [security_finding1.rs](crates/webzjs-keys/tests/security_finding1.rs).

### 5.3 Honest limitation: viewing-key exposure

The web-wallet needs your **UFVK** to sync, so `getViewingKey` hands it to the site after a
consent dialog. The dialog says plainly that **whoever gets the UFVK can see your
entire balance and history, forever, and it can't be revoked.** They still can't spend. Fixing
this properly (scanning inside the Snap) is a bigger redesign and is tracked separately (see
[packages/snap/README.md](packages/snap/README.md)).

---

## 6. The second problem: NU6.3 / Ironwood migration

> The details here come from this repo's code and comments ([Cargo.toml](Cargo.toml),
> [pczt_summary.rs](crates/webzjs-common/src/pczt_summary.rs)), which pin upstream librustzcash
> at a release-candidate revision. Treat the protocol-level facts as "what this repo
> implements". Check the official ZIPs before relying on them in production.

According to the repo, **NU6.3** adds a new shielded pool called **Ironwood**. It reuses
Orchard's key and address shape (same spending key, same ZIP-32 derivation), but it's a separate
pool. Users are expected to **migrate** funds from Orchard to Ironwood ("Path A: migrate
immediately", referenced as ZIP-318 in the code). The Cargo.toml comments list activation heights
of **3,428,143 (mainnet)** and **4,134,000 (testnet)**.

**Analogy:** your bank opens a new vault next to the old one. You carry your money from the old
vault to the new one. Two things matter:

1. **The walk between vaults is public.** Crossing a pool boundary (the turnstile, §1.4)
   **reveals the amount on-chain**. The user must be told this and must consent (the code calls
   this the "ZIP-315 public-amount warning").
2. **It must be *your* new vault.** A malicious site could label "send your funds to the
   attacker's Ironwood address" as a "migration". The wallet must check the destination is your
   own address.

**What the code does:**
- `pczt_describe` tags Ironwood outputs with `pool: "ironwood"`, and when any value goes into
  Ironwood it adds a `MigrationSummary`:
  - `amount`: how much is moving (taken from the PCZT, not from the site)
  - `to_self`: `true` only if **every** Ironwood output pays one of your own addresses
  - `is_clean_path_a`: exactly one Ironwood output, and everything else is change back to you
- The Snap dialog then leads with **"Migrate to Ironwood"**, the amount, the **public-amount
  warning**, and either ✓ *self-migration* or ⚠ ***WARNING: this does NOT migrate to your own
  wallet***.
- `pczt_sign` learned to sign Ironwood spends (`KeyRef::Ironwood` → `sign_ironwood`).

**Known gaps** (from [TEST_CASES.md](TEST_CASES.md) §C): detecting *incoming* Ironwood funds
(scanning) is **not built yet**, signing an Ironwood *spend* isn't end-to-end tested, and there's
no live MetaMask test against a network yet.

---

## 7. Real-world walkthrough: Alice pays Bob

**Setup:** Alice has a single Orchard note worth **1.0 ZEC** (100,000,000 zats). She orders coffee
beans from Bob's shop for **0.5 ZEC**.

### 7.1 The honest case

1. Alice opens the web-wallet, enters Bob's `u1...` address and `0.5`.
2. Web-wallet calls `pczt_create`. The PCZT contains:
   - **Input:** Alice's 1.0 ZEC note
   - **Output 1:** 0.5 ZEC → Bob
   - **Output 2:** 0.4999 ZEC → Alice's own *internal* (change) address
   - **Fee:** 1.0 − 0.5 − 0.4999 = **0.0001 ZEC** (2 logical actions × 5,000 zats ✓)
3. The Snap runs `pczt_validate`: the input is Alice's ✓, the commitments match ✓, the fee is in
   range ✓.
4. `pczt_describe` returns:
   ```
   Pays:                 u1bob…          0.50000000 ZEC (orchard) ✓ verified
   Change → your wallet: u1alice…        0.49990000 ZEC (orchard) ✓ verified
   Total sent: 0.50000000 ZEC · Fee: 0.00010000 ZEC
   Requested by site: 0.5 ZEC          ← matches, no warning
   ```
5. Alice approves. The Snap signs. The web-wallet proves and broadcasts. On-chain, the public sees
   *a shielded transaction happened and paid a 0.0001 fee*, and nothing else.

### 7.2 The attack (what the fix stops)

The web-wallet's hosting (e.g. the `webzjs.red.dev` deployment) gets compromised. The attacker's injected JavaScript still sends
`signDetails = { recipient: "u1bob…", amount: "0.5" }`, but builds a PCZT that pays
**0.9999 ZEC to the attacker**.

| | Naive Snap (blind signing) | This repo's Snap |
|---|---|---|
| Dialog shows | "Pay u1bob… 0.5 ZEC" (the lie) | "Pays **u1attacker…** 0.99990000 ZEC ✓ verified" |
| Warning | none | **⚠ WARNING: the site requested 0.5 ZEC but the PCZT actually sends 0.9999 ZEC** |
| Result | Alice signs, loses 0.9999 ZEC | Alice sees the truth and clicks Reject |

Variants the hard gate rejects **before Alice even sees a dialog**:
- PCZT strips the note randomness, so the output can't be proven → **rejected** (`unprovable_output_is_refused`)
- PCZT sets a fee of 0.9 ZEC → **rejected** (fee ceiling)
- PCZT includes someone else's note as an input → **rejected** (`foreign_input_is_rejected`)

### 7.3 Migration example

After NU6.3, Alice clicks "Migrate". The PCZT spends her 1.0 ZEC Orchard note and creates a
single Ironwood output of 0.9999 ZEC to **her own** address. The dialog says:

> **Migrate to Ironwood.** Moving **0.99990000 ZEC** from your Orchard balance into the Ironwood
> pool. ⚠ **This amount will be revealed publicly on-chain.** ✓ Destination is your own wallet.

If a malicious site instead pointed the Ironwood output at the attacker's address, `to_self` would
be `false` and the dialog would show **⚠ WARNING: this does NOT migrate to your own wallet.**

---

## 8. How to run and test it yourself (3 levels)

Start at Level 1. It needs no browser, no MetaMask, and **no money**, and it exercises the core
security logic.

### Level 1: Rust security tests (recommended first step, ~5–15 min the first time)

**Prerequisites:** [rustup](https://rustup.rs). That's it. The repo's
[rust-toolchain.toml](rust-toolchain.toml) makes rustup automatically download the right nightly
(`nightly-2025-06-15`) on first build. On Linux you also need a C compiler (`sudo apt install
build-essential`).

```bash
cd WebZjs
cargo test -p webzjs-keys                                 # quick pass/fail
cargo test -p webzjs-keys -- --nocapture --test-threads=1 # narrated: shows what each case does
```

**Expected:** `10 passed` in `spoof_pczt` + `1 passed` in `security_finding1` + `1 ignored`
(the fixture generator, not a test). **I ran this on `main` (`317d790`) on this machine and it
passes.** Sample narrated output:

```
┌─ CASE  spoofed_recipient_is_surfaced
└─ ✓ describe REVEALS the attacker as the true payee — the user/Snap can catch the lie
┌─ CASE  turnstile_migration_end_to_end
│    ⇒ MIGRATION recognised: amount 0.00090000 ZEC, to_self=true, clean_path_a=true
└─ ✓ full Orchard→Ironwood migration: in/out/fee correct, self-migration, ACCEPTED
```

**How these tests work:** the PCZTs under `crates/webzjs-keys/tests/fixtures` (generated by
`gen_fixtures.rs`) are pre-built transactions, some honest and some booby-trapped. Each test feeds
one to `pczt_describe_inner` / `pczt_validate_inner` and asserts accept/reject. See
[TEST_CASES.md](TEST_CASES.md) for the full SPOOF-xx / MIG-xx table.

**Learning exercise:** open [spoof_pczt.rs](crates/webzjs-keys/tests/spoof_pczt.rs), pick
`foreign_input_is_rejected`, and temporarily comment out the `if a.foreign_input { ... }` block in
`pczt_validate_inner`. Rerun the tests and watch them go red. That's the protection you just
disabled. (Revert afterwards.)

Other native checks:
```bash
cargo check            # whole workspace compiles
cargo clippy           # lints
```

### Level 2: Build WASM and run the Snap + web-wallet locally (no money needed to *look*)

**Extra prerequisites:**

| Tool | Install |
|---|---|
| `just` (command runner) | `cargo install --locked just` |
| `wasm-pack` | `cargo install --locked wasm-pack` |
| clang ≥ 17 | `sudo apt install clang` (Ubuntu 24.04 gives clang 18; needed to compile crypto C code to wasm). If `apt update` fails on a broken third-party PPA, run the install on its own rather than chained with `&&`. |
| Node ≥ 18.18 | already present (v24) |
| Yarn 4 | `corepack enable` (the repo pins `yarn@4.5.1`) |
| **MetaMask Flask** | the developer build of MetaMask. Required to load unpublished/local Snaps. Install it in a **separate browser profile** with a **brand-new seed phrase**, never your real one. |

**Build and run:**
```bash
cd WebZjs
just build          # Rust → WASM into packages/webzjs-{wallet,keys,requests}
yarn install        # JS dependencies
cp packages/web-wallet/.env.example packages/web-wallet/.env   # if not already present
yarn dev            # starts BOTH: web-wallet on http://localhost:3000
                    #              Snap dev server on http://localhost:8080
```

Then, in the Flask profile, open `http://localhost:3000`, click connect, approve the Snap install,
and approve the viewing-key dialog. The wallet will start syncing from its birthday height.

> ⚠️ `yarn dev` rewrites `packages/snap/snap.manifest.json` to add `http://localhost:3000` as an
> allowed origin. **Don't commit it in that state.** CI (`check-snap-allowed-origins.yml`) will
> fail, because it expects exactly `["https://webzjs.red.dev"]`. Run
> `yarn workspace @zcashcommunitygrants/webzjs-zcash-snap manifest:prod` to reset it.

By default the web-wallet syncs through `https://zjs.zec.rocks/mainnet`. The `/mainnet` path
prefix is required, because the proxy routes by prefix.

**Optional: run your own gRPC-Web proxy** instead:
```bash
cd traefik && docker compose up      # proxy on http://localhost:1234/{mainnet,testnet}
# then in packages/web-wallet/.env:
LIGHTWALLETD_PROXY=http://localhost:1234/mainnet
```

**Manual checks you can do without sending:** the receive page shows a `u1...` address, the
balance syncs, the viewing-key consent dialog shows the "permanent window" warning.

### Level 3: Real end-to-end send (⚠️ real money, because the apps are mainnet-only)

Only do this with a **throwaway Flask seed** and a **tiny amount** (e.g. 0.002 ZEC ≈ a few cents).

1. Get a little ZEC: buy on an exchange, or ask someone to send some from a mobile Zcash wallet
   (e.g. Zashi). Send it to the `u1...` address from the web-wallet's Receive page.
   - If it arrives as **transparent** (exchanges often send to `t1...`), use **Shield Balance** in
     the web-wallet first. Shielding is itself a PCZT that goes through the Snap's verified dialog. That's
     a good first test.
2. Wait for sync and confirmations (blocks are ~75 seconds).
3. **Send to yourself or a second wallet you control.** In the Snap dialog, check:
   - "Verified from the PCZT" shows the real recipient and amount, marked ✓ verified
   - Change is labelled "Change → your wallet"
   - Fee ≈ 0.0001 ZEC
4. Manual spoofing checks (SPOOF-09 / SPOOF-10 in [TEST_CASES.md](TEST_CASES.md)): temporarily
   edit `signPczt(...)` in [usePCZT.ts](packages/web-wallet/src/hooks/usePCZT.ts) to pass a
   **different `amount`** in `signDetails` than you typed. The Snap must show the ⚠ amount-mismatch
   warning. **Reject** it. Don't sign. Revert the edit.

There are also Playwright browser tests: `yarn test:e2e` (see
[packages/e2e-tests/README.md](packages/e2e-tests/README.md)), and web-wallet unit tests:
`yarn workspace @zcashcommunitygrants/webzjs-web-wallet test`.

> **Shortcut for just looking around:** the production web-wallet is deployed at
> `https://webzjs.red.dev` and uses the published npm Snap. Regular (non-Flask) MetaMask only
> installs Snaps that MetaMask has **allowlisted**. If this Snap isn't allowlisted yet, you'll need
> Flask there too. The same
> real-money rules apply.

---

## 9. Code map: where to look for what

| I want to understand... | Read |
|---|---|
| The security fix (core logic) | [crates/webzjs-keys/src/pczt_describe.rs](crates/webzjs-keys/src/pczt_describe.rs) |
| How signing finds "my" spends (Orchard/Ironwood/Sapling/transparent) | [crates/webzjs-keys/src/pczt_sign.rs](crates/webzjs-keys/src/pczt_sign.rs) |
| The data shown in the dialog | [crates/webzjs-common/src/pczt_summary.rs](crates/webzjs-common/src/pczt_summary.rs) |
| The Snap's RPC methods | [packages/snap/src/index.tsx](packages/snap/src/index.tsx) |
| The signing dialog (what the user sees) | [packages/snap/src/rpc/signPczt.tsx](packages/snap/src/rpc/signPczt.tsx) |
| How the Snap gets the seed from MetaMask | [packages/snap/src/utils/getSeed.ts](packages/snap/src/utils/getSeed.ts) |
| Snap permissions / allowed origins | [packages/snap/snap.manifest.json](packages/snap/snap.manifest.json) |
| Web-wallet send flow (create → sign → prove → send) | [packages/web-wallet/src/hooks/usePCZT.ts](packages/web-wallet/src/hooks/usePCZT.ts) |
| Web-wallet connect / sync / account setup | [packages/web-wallet/src/hooks/useWebzjsActions.ts](packages/web-wallet/src/hooks/useWebzjsActions.ts) |
| The JS-facing wallet API | [crates/webzjs-wallet/src/bindgen/wallet.rs](crates/webzjs-wallet/src/bindgen/wallet.rs) |
| Sync / tx building internals | [crates/webzjs-wallet/src/wallet.rs](crates/webzjs-wallet/src/wallet.rs) |
| Test scenarios in plain English | [TEST_CASES.md](TEST_CASES.md) |
| Deployment / handover from ChainSafe | [DEPLOYMENT_PLAN.md](DEPLOYMENT_PLAN.md) (partly outdated, see §10) |
| Build commands | [justfile](justfile) |

**Suggested reading order:** this guide → [TEST_CASES.md](TEST_CASES.md) → `pczt_summary.rs` →
`signPczt.tsx` → `pczt_describe.rs` → `spoof_pczt.rs`.

---

## 10. Review notes: things I noticed

These came up while reading the code on `main` (`317d790`). None of them block the security fix,
but they're worth knowing.

**Leftovers from the ChainSafe → ZCG handover**
- The top-level [README.md](README.md) Quickstart still says to install `@chainsafe/webzjs-wallet`,
  constructs `new WebWallet("main", "https://zcash-mainnet.chainsafe.dev", …)`, and links to
  `chainsafe.github.io` docs. A new developer copying it would get the old package and old proxy.
  It should say `@zcashcommunitygrants/webzjs-wallet` and `https://zjs.zec.rocks/mainnet`.
- [DEPLOYMENT_PLAN.md](DEPLOYMENT_PLAN.md) §1 and §4 still describe the rename as a to-do and
  suggest a `@red-dev/…` scope. The rename is done, and the scope chosen was
  `@zcashcommunitygrants`. Mark those items done.
- The e2e tests ([wallet_recovery.spec.ts](packages/e2e-tests/e2e/wallet_recovery.spec.ts)) still
  hard-code `https://zcash-mainnet.chainsafe.dev` as the proxy (3 places). If ChainSafe turns that
  host off, those tests break.
- `crates/webzjs-common/Cargo.toml` still has `repository = "https://github.com/ChainSafe/WebZjs"`.
  The other three crates were updated. [packages/snap/README.md](packages/snap/README.md) still
  links to the ChainSafe repo.
- The Snap install dialog in [dialogs.tsx](packages/snap/src/utils/dialogs.tsx) still says
  "Zcash Shielded Wallet", but the manifest's `proposedName` is now "Zcash WebZjs Wallet".

**Docs / housekeeping**
- [TEST_CASES.md](TEST_CASES.md) refers to `TEST_PLAN_SPOOFING_MIGRATION.md`, and code comments
  refer to `SECURITY_REPORT.md` and `Architecture/Snap Issue Resolution Plan …md`. **None of
  these files are in the repo.** Add them or remove the references.
- [PCZT_ERROR_TEST_PLAN.md](PCZT_ERROR_TEST_PLAN.md) has a hard-coded path
  (`/home/skynet/ztest/WebZjs`) from someone else's machine.
- `docs/docs/intro.md` is just `TODO!!`. [packages/web-wallet/README.md](packages/web-wallet/README.md)
  is the unedited Vite template (and the app actually uses Parcel).
- The top-level README's "Testing" section is empty. The Level 1 command above belongs there.

**Code**
- RPC method names are misspelled: `getSnapStete` / `setSnapStete`, and the param `pcztHexTring`.
  They're consistent on both sides, so they work. Renaming them is a breaking API change for any
  other dApp, so only do it deliberately (e.g. accept both names for a while).
- `setSnapStete` passes `request.params` straight through without a schema check
  (`as unknown as SnapState`), unlike `signPczt`, which uses `superstruct`. Only allowed origins
  can call it, but validating it would be cheap.
- `onUserInput` in [index.tsx](packages/snap/src/index.tsx) has a `case` with no `break`, so it
  falls through to `default`. Harmless today, but easy to break later.
- The Snap and web-wallet hard-code `'main'`. There's no testnet mode, which makes safe
  end-to-end testing (Level 3) cost real money. A testnet build flag would help QA a lot.
- `recipientMatches` in `signPczt.tsx` compares strings, but a full Unified Address won't
  string-match the Orchard-only re-encoding. So the "confirm the recipient" notice will show on
  almost every send. The comment acknowledges this. It's safe, but users may learn to ignore it.
- The production origin `https://webzjs.red.dev` is hard-coded in three places that must stay in
  sync: the manifest `allowedOrigins`, `onInstall` in [index.tsx](packages/snap/src/index.tsx), and
  both CI workflows. Changing the domain means updating all of them, publishing a new Snap
  version, and having users re-approve it.

---

## 11. Glossary

| Term | Meaning |
|---|---|
| **ZEC / zatoshi** | Zcash coin / 1e-8 ZEC |
| **Transparent (t-addr)** | Public, Bitcoin-like pool and address (`t1…`) |
| **Shielded** | Private (Sapling, Orchard, Ironwood) |
| **Pool** | A separate "vault" of value with its own cryptography |
| **Turnstile** | Moving value between pools. The crossing amount is public. |
| **Shielding** | Moving transparent → shielded funds |
| **Unified Address (UA)** | `u1…` address bundling multiple receivers (ZIP-316) |
| **Note** | An encrypted "coin" in a shielded pool |
| **Note commitment (cmx / cmu)** | On-chain fingerprint that locks in a note's contents |
| **Nullifier** | Published when a note is spent. Prevents double-spends without revealing which note. |
| **Anchor** | A commitment-tree root that a spend proves membership against |
| **USK** | Unified Spending Key. Can spend. |
| **UFVK** | Unified Full Viewing Key (`uview1…`). Sees everything, can't spend. |
| **IVK / OVK** | Incoming / Outgoing viewing keys (parts of the UFVK) |
| **Internal vs external scope** | Change addresses vs addresses you hand out |
| **ZIP** | Zcash Improvement Proposal (like Bitcoin's BIPs). Specs at zips.z.cash. |
| **ZIP-32** | HD key derivation for Zcash |
| **ZIP-317** | Fee rule: 5,000 zats/action, min 2 actions |
| **ZIP-321** | Payment request URIs (`zcash:…?amount=…`) |
| **NU (Network Upgrade)** | Scheduled protocol hard fork (NU5, NU6, …, NU6.3) |
| **Birthday height** | Block height the wallet was created at. Scanning starts here. |
| **Compact block** | Stripped-down block with just what wallets need to scan |
| **lightwalletd** | Server that streams compact blocks to light wallets over gRPC |
| **gRPC-Web proxy** | Translates browser HTTP requests into gRPC for lightwalletd |
| **Trial decryption** | Trying to decrypt every output to find your own |
| **PCZT** | Partially Constructed Zcash Transaction, passed between roles |
| **Proving** | Generating the zero-knowledge proof for a shielded tx |
| **Blind signing** | Signing something you can't actually read. The bug fixed in §5. |
| **MetaMask Snap / Flask** | MetaMask plugin / MetaMask's developer build that can load local Snaps |
| **Ironwood** | The new NU6.3 shielded pool, per this repo |
| **Path-A migration** | Moving your whole Orchard balance into one Ironwood note |
