use grr_cli::core::ConfigLoader;
use std::env;
use std::ffi::{OsStr, OsString};
use tempfile::tempdir;
use tokio::sync::{Mutex, MutexGuard};

static ENV_LOCK: Mutex<()> = Mutex::const_new(());

const ENV_KEYS: [&str; 3] = [
    "GRR_CONFIG_PATH",
    "GRR_OAUTH__CLIENT_ID",
    "GRR_OAUTH__CLIENT_SECRET",
];

struct EnvGuard {
    saved: Vec<(&'static str, Option<OsString>)>,
    _lock: MutexGuard<'static, ()>,
}

impl EnvGuard {
    async fn lock() -> Self {
        let lock = ENV_LOCK.lock().await;
        let saved = ENV_KEYS
            .into_iter()
            .map(|k| (k, env::var_os(k)))
            .collect::<Vec<_>>();
        for key in ENV_KEYS {
            unsafe {
                env::remove_var(key);
            }
        }
        Self { saved, _lock: lock }
    }

    fn set(&self, key: &str, value: impl AsRef<OsStr>) {
        unsafe {
            env::set_var(key, value);
        }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (key, value) in &self.saved {
            unsafe {
                match value {
                    Some(v) => env::set_var(key, v),
                    None => env::remove_var(key),
                }
            }
        }
    }
}

#[tokio::test]
async fn test_config_loads_from_toml_file() {
    let guard = EnvGuard::lock().await;
    let dir = tempdir().unwrap();
    let config_path = dir.path().join("config.toml");
    tokio::fs::write(
        &config_path,
        r#"
        [oauth]
        client-id = "test-client-id"
    "#,
    )
    .await
    .unwrap();

    guard.set("GRR_CONFIG_PATH", &config_path);
    let config = ConfigLoader::load().await.unwrap();
    assert_eq!(config.oauth.client_id, "test-client-id");
}

#[tokio::test]
async fn test_secret_absent_without_config_line() {
    // Secret-less (PKCE-only) configs must parse with client_secret == None.
    let guard = EnvGuard::lock().await;
    let dir = tempdir().unwrap();
    let config_path = dir.path().join("config.toml");
    tokio::fs::write(
        &config_path,
        r#"
        [oauth]
        client-id = "test-client-id"
    "#,
    )
    .await
    .unwrap();

    guard.set("GRR_CONFIG_PATH", &config_path);
    let config = ConfigLoader::load().await.unwrap();
    assert_eq!(config.oauth.client_id, "test-client-id");
    assert_eq!(config.oauth.client_secret, None);
}

#[tokio::test]
async fn test_env_vars_override_toml() {
    let guard = EnvGuard::lock().await;
    let dir = tempdir().unwrap();
    let config_path = dir.path().join("config.toml");
    tokio::fs::write(
        &config_path,
        r#"
        [oauth]
        client-id = "from-toml"
    "#,
    )
    .await
    .unwrap();

    guard.set("GRR_CONFIG_PATH", &config_path);
    guard.set("GRR_OAUTH__CLIENT_ID", "from-env");

    let config = ConfigLoader::load().await.unwrap();
    assert_eq!(config.oauth.client_id, "from-env");
}
