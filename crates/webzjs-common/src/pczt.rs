use wasm_bindgen::prelude::*;

#[wasm_bindgen]
#[derive(Clone, Debug)]
pub struct Pczt(pczt::Pczt);

impl From<pczt::Pczt> for Pczt {
    fn from(pczt: pczt::Pczt) -> Self {
        Self(pczt)
    }
}

impl From<Pczt> for pczt::Pczt {
    fn from(pczt: Pczt) -> Self {
        pczt.0
    }
}

// NU6.3 (librustzcash @413717da): the version-agnostic `pczt::Pczt` no longer
// derives serde `Serialize`/`Deserialize` (only the inner versioned wire structs
// do), and `serialize` now takes `self` by value and returns a `Result`. The old
// serde-based `to_json`/`from_json` wrappers were unused, so they were dropped;
// the byte round-trip below is the supported path.
#[wasm_bindgen]
impl Pczt {
    /// Returns the postcard serialization of the Pczt (latest PCZT version).
    pub fn serialize(&self) -> Vec<u8> {
        self.0
            .clone()
            .serialize()
            .expect("serializing a PCZT to its latest version should not fail")
    }

    /// Deserialize to a Pczt from postcard bytes. Returns an error (thrown to JS) rather than
    /// panicking the WASM instance when the dApp supplies malformed bytes.
    pub fn from_bytes(bytes: &[u8]) -> Result<Pczt, JsError> {
        pczt::Pczt::parse(bytes)
            .map(Self)
            .map_err(|e| JsError::new(&format!("invalid PCZT bytes: {e:?}")))
    }

    /// Total value of the transparent inputs, in zatoshis. For a shield this is the amount actually
    /// being shielded (fee included), which can be less than the account's transparent balance.
    pub fn transparent_input_total(&self) -> u64 {
        self.0
            .transparent()
            .inputs()
            .iter()
            .map(|input| *input.value())
            .fold(0, u64::saturating_add)
    }

    /// The block height after which this transaction can no longer be mined (0 means never expires).
    pub fn expiry_height(&self) -> u32 {
        *self.0.global().expiry_height()
    }
}
