//! The Anthropic API key, kept in the OS keychain – never in a plain file.

const SERVICE: &str = "hu.matekos.manimai";
const USER: &str = "anthropic-api-key";

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, USER).map_err(|e| e.to_string())
}

/// Keychain first; the ANTHROPIC_API_KEY variable is a fallback for development.
pub fn get_key() -> Option<String> {
    entry().ok().and_then(|e| e.get_password().ok()).filter(|k| !k.is_empty())
        .or_else(|| std::env::var("ANTHROPIC_API_KEY").ok().filter(|k| !k.is_empty()))
}

#[tauri::command]
pub fn set_api_key(key: String) -> Result<(), String> {
    entry()?.set_password(key.trim()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn has_api_key() -> bool {
    get_key().is_some()
}

#[tauri::command]
pub fn delete_api_key() -> Result<(), String> {
    match entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}
