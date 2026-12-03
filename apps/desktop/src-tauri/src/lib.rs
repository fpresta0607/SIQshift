//! The Tauri host behind the React timer.
//!
//! Responsibilities the webview cannot hold safely: the Neon Auth session token
//! lives in the OS credential store, recovery state lives on disk without any
//! token in it, and stops that fail offline are queued for retry.

mod agent_runtimes;
mod agent_usage;
mod api;
mod app_icons;
// Shared with the `siqshift-browser-host` binary; the host calls these from
// its own `main`, and the app calls them to register the host and drain spans.
pub mod browser;
mod codex_sessions;
// Shared with the `siqshift-hook` binary; it reads the shift's starting HEAD
// when a `Started` line is written.
pub mod git_evidence;
// Shared with the `siqshift-hook` binary, which ends its git with its own life;
// the git probes put each probe's whole process tree in one.
#[cfg(windows)]
pub mod kill_on_close_job;
mod login_item;
mod monitor;
#[cfg(target_os = "macos")]
#[doc(hidden)]
pub use monitor::lock_probe as macos_lock_probe;
pub mod native_messaging;
mod permissions;
mod quota;
mod recovery;
mod shift_commits;
mod update_health;
mod uploader;
// Shared with the `siqshift-hook` binary; the uploader drains it from here.
pub mod spool;

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, State,
};
use tokio::sync::Mutex;

use api::{
    AgentShiftCursor, AgentShiftRows, AgentShifts, AgentShiftsQuery, ApiClient, ApiResult,
    BridgeError, ErrorKind, LiveAgentSessions, MeStats, Organization, ProjectUsage,
    RepositoryChoice, TimerProject, TimerUser, ViewPreferences, WorkspaceReport,
};
use monitor::{MonitorSettings, MonitorStatus, SettingsPatch};
use recovery::RecoveryState;
use update_health::{UpdateHealth, UpdateOutcome};

const KEYRING_SERVICE: &str = "siqshift";
const KEYRING_ACCOUNT: &str = "neon-auth-session";

/// Reads the session token the OS is holding for us, if any. A free function
/// so the monitor's upload task can mint tokens without borrowing `AppState`.
pub(crate) fn read_session_token() -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
        .ok()
        .and_then(|entry| entry.get_password().ok())
}

/// Persists recovery state so an unexpected exit cannot lose a recorded
/// session. Shared with the monitor, which updates it on every poll.
pub(crate) fn write_recovery_file(path: &Path, state: &RecoveryState) -> ApiResult<()> {
    let encoded = serde_json::to_vec(state)
        .map_err(|_| BridgeError::unknown("Could not record the session locally."))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|_| BridgeError::unknown("Could not record the session locally."))?;
    }
    std::fs::write(path, encoded)
        .map_err(|_| BridgeError::unknown("Could not record the session locally."))
}

/// Compiled in, not read at runtime. An empty value counts as unset so a CI
/// variable that was never defined falls back rather than yielding a bad URL;
/// build.rs refuses a release build that reaches that fallback.
fn compiled_url(value: Option<&str>, fallback: &str) -> String {
    match value {
        Some(url) if !url.trim().is_empty() => url.trim().to_string(),
        _ => fallback.to_string(),
    }
}

fn auth_base_url() -> String {
    compiled_url(
        option_env!("SIQSHIFT_AUTH_URL"),
        "http://localhost:4000/auth",
    )
}

fn api_base_url() -> String {
    compiled_url(option_env!("SIQSHIFT_API_URL"), "http://localhost:3977")
}

/// The `BootstrapSnapshot` union the React bridge decodes. Signed-out carries no
/// account; every other variant flattens the account beside its own fields.
#[derive(Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
// Built once per command and serialized immediately, so boxing the large variant
// would buy indirection and nothing else.
#[allow(clippy::large_enum_variant)]
enum Snapshot {
    SignedOut {
        kind: &'static str,
    },
    Account {
        kind: &'static str,
        user: TimerUser,
        projects: Vec<TimerProject>,
        /// Where time lands when nothing else names a project.
        default_project_id: Option<String>,
        /// The project the person pinned recording to, if they pinned one.
        selected_project_id: Option<String>,
    },
}

impl Snapshot {
    fn signed_out() -> Self {
        Self::SignedOut { kind: "signed-out" }
    }

    fn account(
        account: Account,
        default_project_id: Option<String>,
        selected_project_id: Option<String>,
    ) -> Self {
        Self::Account {
            kind: "ready",
            user: account.user,
            projects: account.projects,
            default_project_id,
            selected_project_id,
        }
    }
}

struct Account {
    user: TimerUser,
    projects: Vec<TimerProject>,
}

pub struct AppState {
    client: ApiClient,
    recovery: Arc<Mutex<RecoveryState>>,
    recovery_path: Mutex<PathBuf>,
    monitor: monitor::Monitor,
    /// Reads how much of each coding agent's plan is left, from the evidence
    /// those CLIs already keep on this machine. Never uploaded, never on the
    /// critical path: the command answers from cache and refreshes behind it.
    quota: quota::QuotaMonitor,
    /// Whether update attempts keep failing, kept beside the other app data
    /// so the run of failures survives a restart.
    update_health: std::sync::Mutex<UpdateHealth>,
    update_health_path: PathBuf,
}

impl AppState {
    /// Reads the session token the OS is holding for us, if any.
    fn session_token(&self) -> Option<String> {
        read_session_token()
    }

    fn store_session_token(&self, token: &str) -> ApiResult<()> {
        keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT)
            .and_then(|entry| entry.set_password(token))
            .map_err(|_| BridgeError::unknown("Could not save the sign-in securely."))
    }

    fn clear_session_token(&self) {
        if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
            let _ = entry.delete_credential();
        }
    }

    /// Every command mints a fresh access token.
    // ponytail: one extra round-trip per user action beats tracking expiry; cache
    // the JWT against its exp claim if action latency ever matters.
    async fn access_token(&self) -> ApiResult<String> {
        let session = self
            .session_token()
            .ok_or_else(|| BridgeError::auth("Sign in to continue."))?;
        self.client.fetch_access_token(&session).await
    }

    async fn load_account(&self, access_token: &str) -> ApiResult<Account> {
        let (user, projects) = tokio::try_join!(
            self.client.me(access_token),
            self.client.projects(access_token)
        )?;
        Ok(Account { user, projects })
    }

    async fn read_recovery(&self) -> RecoveryState {
        self.recovery.lock().await.clone()
    }

    /// Removes a recovered open session only after it has been handed to the
    /// matching account's scoped session spool.
    async fn clear_recovery_for(&self, user_id: &str) -> ApiResult<()> {
        let path = self.recovery_path.lock().await.clone();
        let mut recovery = self.recovery.lock().await;
        recovery.open_sessions.remove(user_id);
        write_recovery_file(&path, &recovery)?;
        Ok(())
    }

    async fn start_recording_for_account(&self) -> ApiResult<()> {
        let user_id = self
            .monitor
            .account_id()
            .ok_or_else(|| BridgeError::unknown("Could not prepare recording for this account."))?;
        let carried = self.read_recovery().await;
        self.monitor.carry_over(&carried, &user_id);
        self.clear_recovery_for(&user_id).await?;
        self.monitor.ensure_running().await;
        // Browser attribution is best-effort: recording must proceed even if
        // the host cannot be enabled for this account right now.
        if let Err(error) = browser::enable_collection(&spool::browser_dir(), &user_id) {
            eprintln!(
                "siqshift: could not enable browser attribution: {}",
                error.message
            );
        }
        Ok(())
    }

    /// Builds the snapshot the UI boots from, given a valid access token.
    /// Establishing the default project is part of booting: without one there
    /// is nowhere for automatic time to land.
    async fn snapshot(&self, access_token: &str) -> ApiResult<Snapshot> {
        let account = self.load_account(access_token).await?;
        // `/projects` is alphabetized for people. The automatic fallback is
        // the oldest project, using its creation time explicitly.
        self.monitor.begin_account(&account.user.id);
        let default_project_id = oldest_project_id(&account.projects);
        self.monitor.cache_mappings(
            self.client
                .path_mappings(access_token)
                .await
                .unwrap_or_default(),
        );
        self.monitor.set_default_project(default_project_id.clone());
        let selected_project_id = self.monitor.status().await.selected_project_id;
        Ok(Snapshot::account(
            account,
            default_project_id,
            selected_project_id,
        ))
    }
}

fn oldest_project_id(projects: &[TimerProject]) -> Option<String> {
    projects
        .iter()
        .min_by(|left, right| {
            left.created_at
                .cmp(&right.created_at)
                .then_with(|| left.id.cmp(&right.id))
        })
        .map(|project| project.id.clone())
}

/// The bundle identifier before the SIQshift rename. Tauri keys the app data
/// directory off the identifier, so `com.clock-in.desktop` -> `com.siqshift.desktop`
/// moved the whole directory. It is not only settings: `segments-spool.jsonl`
/// and `sessions-spool.jsonl` live there too, and those are activity already
/// recorded and NOT yet uploaded. An upgrade that looked only at the new path
/// would open with defaults AND silently abandon real customer work.
const LEGACY_BUNDLE_IDENTIFIER: &str = "com.clock-in.desktop";

/// Prefer the current app data directory; adopt the pre-rename one when that is
/// the only one present.
///
/// A read, not a migration, matching `spool::resolve_data_dir`. Only this
/// process touches these files, so a move would be safe here, but a move that
/// half-completes loses the very spools it was meant to save, and the upside is
/// a directory name nobody sees. The identifier is the LAST path component on
/// every platform Tauri supports, so swapping it is portable.
fn resolve_app_data_dir(current: PathBuf) -> PathBuf {
    resolve_app_data_dir_with(current, |path| path.exists())
}

fn resolve_app_data_dir_with(current: PathBuf, exists: impl Fn(&Path) -> bool) -> PathBuf {
    if exists(&current) {
        return current;
    }
    let legacy = current
        .parent()
        .map(|parent| parent.join(LEGACY_BUNDLE_IDENTIFIER));
    match legacy {
        Some(legacy) if exists(&legacy) => legacy,
        _ => current,
    }
}

fn load_recovery_from_disk(path: &PathBuf) -> RecoveryState {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

#[tauri::command]
async fn timer_bootstrap(state: State<'_, AppState>) -> ApiResult<Snapshot> {
    let access_token = match state.access_token().await {
        Ok(token) => token,
        // No stored session, or the stored one no longer works: show sign-in
        // rather than an error the user cannot act on.
        Err(error) if error.kind == ErrorKind::Auth => return Ok(Snapshot::signed_out()),
        Err(error) => return Err(error),
    };
    let snapshot = state.snapshot(&access_token).await?;
    state.start_recording_for_account().await?;
    Ok(snapshot)
}

#[tauri::command]
async fn auth_login(state: State<'_, AppState>, input: LoginInput) -> ApiResult<Snapshot> {
    state.monitor.stop().await;
    let session = state.client.sign_in(&input.email, &input.password).await?;
    state.store_session_token(&session)?;
    let access_token = state.client.fetch_access_token(&session).await?;
    let snapshot = state.snapshot(&access_token).await?;
    state.start_recording_for_account().await?;
    Ok(snapshot)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginInput {
    email: String,
    password: String,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignupInput {
    email: String,
    password: String,
    name: String,
    #[serde(default)]
    invite_code: Option<String>,
}

#[tauri::command]
async fn auth_signup(state: State<'_, AppState>, input: SignupInput) -> ApiResult<Snapshot> {
    state.monitor.stop().await;
    // Provisioning runs first and the session is kept only after it: any other
    // authenticated call would create a personal workspace before the invite
    // code could be applied.
    let code = input
        .invite_code
        .as_deref()
        .map(str::trim)
        .filter(|code| !code.is_empty());
    let signed_up = state
        .client
        .sign_up_and_provision(&input.email, &input.password, &input.name, code)
        .await?;
    state.store_session_token(&signed_up.session)?;

    let snapshot = state.snapshot(&signed_up.access_token).await?;
    state.start_recording_for_account().await?;
    Ok(snapshot)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OrganizationOverview {
    organization: Organization,
}

#[tauri::command]
async fn org_join(state: State<'_, AppState>, input: JoinInput) -> ApiResult<OrganizationOverview> {
    let access_token = state.access_token().await?;
    state
        .client
        .join_organization(&access_token, input.invite_code.trim())
        .await?;
    // Return the new workspace so the window updates without a reload.
    let organization = state.client.organization(&access_token).await?;
    Ok(OrganizationOverview { organization })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinInput {
    invite_code: String,
}

#[tauri::command]
async fn org_rename(
    state: State<'_, AppState>,
    input: RenameInput,
) -> ApiResult<OrganizationOverview> {
    let access_token = state.access_token().await?;
    let organization = state
        .client
        .rename_organization(&access_token, input.name.trim())
        .await?;
    Ok(OrganizationOverview { organization })
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameInput {
    name: String,
}

#[tauri::command]
async fn org_overview(state: State<'_, AppState>) -> ApiResult<OrganizationOverview> {
    let access_token = state.access_token().await?;
    let organization = state.client.organization(&access_token).await?;
    Ok(OrganizationOverview { organization })
}

#[tauri::command]
async fn auth_logout(state: State<'_, AppState>) -> ApiResult<()> {
    // Signing out stops the monitor: nothing is recorded while there is no
    // account the evidence could belong to.
    state.monitor.stop().await;
    state.clear_session_token();
    state.monitor.clear_account();
    if let Err(error) = browser::deactivate_collection(&spool::browser_dir()) {
        eprintln!(
            "siqshift: could not disable browser attribution: {}",
            error.message
        );
    }
    Ok(())
}

/// Pins recording to one project, or clears the pin so agent working
/// directories and the default project decide again. The open session closes
/// at its last active moment on the next tick, so a switch never backdates
/// work into the project just chosen.
#[tauri::command]
async fn session_select_project(
    state: State<'_, AppState>,
    project_id: Option<String>,
) -> ApiResult<MonitorStatus> {
    state.monitor.select_project(project_id);
    Ok(state.monitor.status().await)
}

#[tauri::command]
async fn monitor_status(state: State<'_, AppState>) -> ApiResult<MonitorStatus> {
    Ok(state.monitor.status().await)
}

/// The browser cards' health: one entry per installed browser, in the state
/// order a setup flows through. Only installed browsers appear, so an empty
/// list means no supported browser is on this machine.
#[tauri::command]
async fn browser_status() -> Vec<browser::BrowserHealth> {
    browser::health_all(&spool::browser_dir())
}

/// The [Fix] button's repair: re-register the host, then report the resulting
/// health so the card updates from the answer rather than a second poll.
#[tauri::command]
async fn browser_repair(browser_id: String) -> ApiResult<browser::BrowserHealth> {
    browser::repair(&spool::browser_dir(), &browser_id)
}

/// The [Add extension] button: open that browser's store page in the system
/// browser. The host cannot install the extension for a person (no one may,
/// by the browsers' design), so this is the one step that must leave the app.
#[tauri::command]
async fn browser_open_store(browser_id: String) -> ApiResult<()> {
    let browser = browser::Browser::from_id(&browser_id)
        .ok_or_else(|| BridgeError::new(ErrorKind::Validation, "Unknown browser."))?;
    open_url(browser.store_url())
        .map_err(|_| BridgeError::unknown("The extension store page could not be opened."))
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_default()
}

async fn app_data_dir(state: &AppState) -> PathBuf {
    state
        .recovery_path
        .lock()
        .await
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default()
}

/// The plist the autostart plugin names after the app, which is the login
/// start before macOS 13 and what an update from an older build moves away
/// from after it.
fn legacy_login_plist(app: &tauri::AppHandle) -> PathBuf {
    home_dir()
        .join("Library/LaunchAgents")
        .join(format!("{}.plist", app.package_info().name))
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn login_item_paths(app: &tauri::AppHandle, data_dir: &Path) -> login_item::LoginItemPaths {
    login_item::LoginItemPaths {
        legacy_plist: legacy_login_plist(app),
        off_marker: data_dir.join("login-item-off"),
    }
}

/// Where the macOS grants are visible on disk: the old login plist, and the
/// folders answer beside the monitor's own state.
async fn permission_paths(
    app: &tauri::AppHandle,
    state: &AppState,
) -> permissions::PermissionPaths {
    permissions::PermissionPaths {
        login_item_plist: legacy_login_plist(app),
        folders_answer: app_data_dir(state).await.join("protected-folders-answer"),
        home: home_dir(),
    }
}

/// The macOS grants recording depends on, for the main screen. Empty on every
/// other platform. Never raises a prompt.
#[tauri::command]
async fn permissions_status(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> ApiResult<Vec<permissions::PermissionStatus>> {
    let paths = permission_paths(&app, &state).await;
    tauri::async_runtime::spawn_blocking(move || permissions::statuses(&paths))
        .await
        .map_err(|_| BridgeError::unknown("The permissions could not be read."))
}

/// The [Ask] button: raises macOS's own prompts, which block until answered,
/// so it runs on the blocking pool.
#[tauri::command]
async fn permission_request(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    permission_id: String,
) -> ApiResult<Vec<permissions::PermissionStatus>> {
    let id = permissions::PermissionId::from_id(&permission_id)?;
    let paths = permission_paths(&app, &state).await;
    tauri::async_runtime::spawn_blocking(move || permissions::request(&paths, id))
        .await
        .map_err(|_| BridgeError::unknown("The permission could not be requested."))?
}

/// The [Not needed] button: the folders stay unread and stop being offered.
#[tauri::command]
async fn permission_decline(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    permission_id: String,
) -> ApiResult<Vec<permissions::PermissionStatus>> {
    let id = permissions::PermissionId::from_id(&permission_id)?;
    permissions::decline(&permission_paths(&app, &state).await, id)
}

/// The [Open System Settings] button: the exact pane that holds the grant.
/// For start at login on macOS 13 and later it first registers the agent
/// when it is not registered, such as after an update that carried an off
/// choice over, so the pane has SIQshift to list.
#[tauri::command]
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
async fn permission_open_settings(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    permission_id: String,
) -> ApiResult<()> {
    let id = permissions::PermissionId::from_id(&permission_id)?;
    #[cfg(target_os = "macos")]
    if id == permissions::PermissionId::LoginItem && !this_launch_is_translocated() {
        let paths = login_item_paths(&app, &app_data_dir(&state).await);
        let turned_on = tauri::async_runtime::spawn_blocking(move || {
            login_item::ServiceManagement::on_this_mac()
                .map_or(Ok(()), |service| login_item::turn_on(&service, &paths))
        })
        .await
        .unwrap_or_else(|_| Err("the login item call did not finish".to_string()));
        if let Err(error) = turned_on {
            eprintln!("siqshift: could not register the login start: {error}");
        }
    }
    open_url(id.settings_url())
        .map_err(|_| BridgeError::unknown("System Settings could not be opened."))
}

const PASSWORD_RESET_URL: &str = "https://siqshift.siqstack.com/forgot-password";

/// The sign-in screen's [Forgot password?] link. It takes no argument, so the
/// webview can only ever open this one address.
#[tauri::command]
async fn open_password_reset() -> ApiResult<()> {
    open_url(PASSWORD_RESET_URL).map_err(|_| {
        BridgeError::unknown(
            "The password reset page could not be opened. Visit siqshift.siqstack.com/forgot-password in your browser.",
        )
    })
}

/// Opens a URL in the OS default browser. Hand-rolled rather than a new
/// dependency: the app targets one desktop at a time and these three
/// invocations cover it.
fn open_url(url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/c", "start", "", url])
            .spawn()
            .map(|_| ())
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(url)
            .spawn()
            .map(|_| ())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(url)
            .spawn()
            .map(|_| ())
    }
}

/// Opt-in hook registration for one agent CLI, triggered from the settings
/// UI. Never silent: the user clicks, and the result says whether the CLI's
/// config was merged or a paste-it-yourself snippet came back.
#[tauri::command]
async fn hook_register(source: String) -> ApiResult<monitor::HookRegisterResult> {
    monitor::register_hook(&source)
}

#[tauri::command]
async fn monitor_set_enabled(
    state: State<'_, AppState>,
    enabled: bool,
) -> ApiResult<MonitorSettings> {
    state
        .monitor
        .apply_patch(&SettingsPatch {
            enabled: Some(enabled),
            ..SettingsPatch::default()
        })
        .await
}

#[tauri::command]
async fn settings_get(state: State<'_, AppState>) -> ApiResult<MonitorSettings> {
    Ok(state.monitor.settings())
}

#[tauri::command]
async fn settings_update(
    state: State<'_, AppState>,
    input: SettingsPatch,
) -> ApiResult<MonitorSettings> {
    let next = state.monitor.apply_patch(&input).await?;
    if input.browser_auto_install.is_some() {
        browser::sync_extension_policies(next.browser_auto_install);
    }
    Ok(next)
}

#[tauri::command]
async fn me_stats(
    state: State<'_, AppState>,
    from_at: Option<String>,
    to_exclusive_at: Option<String>,
    user_id: Option<String>,
    scope: Option<String>,
) -> ApiResult<MeStats> {
    let access_token = state.access_token().await?;
    state
        .client
        .me_stats(
            &access_token,
            from_at.as_deref(),
            to_exclusive_at.as_deref(),
            user_id.as_deref(),
            scope.as_deref(),
        )
        .await
}

/// Puts up the signed-in member's own picture, already drawn small by the
/// window, and answers with their account under the new picture version.
#[tauri::command]
async fn picture_upload(state: State<'_, AppState>, bytes: Vec<u8>) -> ApiResult<TimerUser> {
    let access_token = state.access_token().await?;
    state.client.upload_picture(&access_token, bytes).await
}

#[tauri::command]
async fn picture_remove(state: State<'_, AppState>) -> ApiResult<TimerUser> {
    let access_token = state.access_token().await?;
    state.client.remove_picture(&access_token).await
}

/// A teammate's picture bytes under the version their board row named.
#[tauri::command]
async fn member_picture(
    state: State<'_, AppState>,
    user_id: String,
    version: String,
) -> ApiResult<Vec<u8>> {
    let access_token = state.access_token().await?;
    state
        .client
        .member_picture(&access_token, &user_id, &version)
        .await
}

/// The team view All stats opens on, over the overlay's range. Bounds arrive
/// together or not at all; both absent asks for all time.
#[tauri::command]
async fn workspace_report(
    state: State<'_, AppState>,
    from_at: Option<String>,
    to_exclusive_at: Option<String>,
    scope: Option<String>,
) -> ApiResult<WorkspaceReport> {
    let access_token = state.access_token().await?;
    state
        .client
        .workspace_report(
            &access_token,
            from_at.as_deref(),
            to_exclusive_at.as_deref(),
            scope.as_deref(),
        )
        .await
}

/// Every shift under `query` grouped by the codebase it worked, for the
/// dashboard's agents cards.
#[tauri::command]
async fn agent_shifts(
    state: State<'_, AppState>,
    query: AgentShiftsQuery,
) -> ApiResult<AgentShifts> {
    let access_token = state.access_token().await?;
    state.client.agent_shifts(&access_token, &query).await
}

/// One page of one group's shifts, asked for when a drawer opens. The `query`
/// is the one the group heads were read with: a drawer that asked under a
/// different range, for someone else or for another project would list shifts
/// its own head never counted.
#[tauri::command]
async fn agent_shift_rows(
    state: State<'_, AppState>,
    group_key: String,
    after_started_at: Option<String>,
    after_id: Option<String>,
    project_tied: Option<bool>,
    query: AgentShiftsQuery,
) -> ApiResult<AgentShiftRows> {
    let access_token = state.access_token().await?;
    // Half a cursor names no shift, so it asks for the first page rather than
    // for something the API would have to invent a meaning for.
    let after = after_started_at
        .zip(after_id)
        .map(|(started_at, id)| AgentShiftCursor {
            started_at,
            id,
            project_tied,
        });
    state
        .client
        .agent_shift_rows(&access_token, &group_key, after.as_ref(), &query)
        .await
}

/// Who is running an agent right now, grouped by person, for the dashboard's
/// Live now card. No bounds: the view reads now. A `scope` narrows it to one
/// project.
#[tauri::command]
async fn agent_live_sessions(
    state: State<'_, AppState>,
    scope: Option<String>,
) -> ApiResult<LiveAgentSessions> {
    let access_token = state.access_token().await?;
    state
        .client
        .live_agent_sessions(&access_token, scope.as_deref())
        .await
}

/// How much of each coding agent's plan is left, read from what those CLIs
/// already store on this machine. Answers from cache immediately; a stale
/// reading refreshes on a background thread rather than holding the UI.
#[tauri::command]
fn quota_status(state: State<'_, AppState>) -> quota::QuotaSnapshot {
    state.quota.snapshot()
}

/// Real OS icons for the executables the usage meter lists, as PNG data URIs
/// keyed by the names the caller sent. Total by design: a name that cannot be
/// resolved maps to `None`, never an error for the batch. Extraction reads
/// the process table, the registry, and disk, so it runs on the blocking
/// pool; results are cached for the process lifetime.
#[tauri::command]
async fn app_icons(process_names: Vec<String>) -> HashMap<String, Option<String>> {
    tauri::async_runtime::spawn_blocking(move || app_icons::lookup(process_names))
        .await
        .unwrap_or_default()
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCreateInput {
    name: String,
    /// The repository picked in the New project box, when one was.
    #[serde(default)]
    repo_key: Option<String>,
}

#[tauri::command]
async fn project_create(
    state: State<'_, AppState>,
    input: ProjectCreateInput,
) -> ApiResult<TimerProject> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(BridgeError::new(
            ErrorKind::Validation,
            "Project names must be 1 to 80 characters.",
        ));
    }
    let access_token = state.access_token().await?;
    state
        .client
        .create_project(&access_token, name, input.repo_key.as_deref())
        .await
}

/// The member's own repositories no folder link claims yet, for the New
/// project box.
#[tauri::command]
async fn project_repositories(state: State<'_, AppState>) -> ApiResult<Vec<RepositoryChoice>> {
    let access_token = state.access_token().await?;
    state.client.repository_choices(&access_token).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectUpdateInput {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    is_archived: Option<bool>,
    #[serde(default)]
    icon: Option<String>,
    #[serde(default)]
    color: Option<String>,
}

#[tauri::command]
async fn project_update(
    state: State<'_, AppState>,
    id: String,
    input: ProjectUpdateInput,
) -> ApiResult<TimerProject> {
    let access_token = state.access_token().await?;
    state
        .client
        .update_project(
            &access_token,
            &id,
            input.name.as_deref().map(str::trim),
            input.is_archived,
            input.icon.as_deref(),
            input.color.as_deref(),
        )
        .await
}

#[tauri::command]
async fn preferences_get(state: State<'_, AppState>) -> ApiResult<ViewPreferences> {
    let access_token = state.access_token().await?;
    state.client.view_preferences(&access_token).await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ViewPreferencesInput {
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    range: Option<String>,
}

#[tauri::command]
async fn preferences_set(
    state: State<'_, AppState>,
    input: ViewPreferencesInput,
) -> ApiResult<ViewPreferences> {
    let access_token = state.access_token().await?;
    state
        .client
        .set_view_preferences(
            &access_token,
            input.scope.as_deref(),
            input.range.as_deref(),
        )
        .await
}

#[tauri::command]
async fn project_usage(state: State<'_, AppState>, id: String) -> ApiResult<ProjectUsage> {
    let access_token = state.access_token().await?;
    state.client.project_usage(&access_token, &id).await
}

#[tauri::command]
async fn project_delete(
    state: State<'_, AppState>,
    id: String,
    reassign_to: Option<String>,
) -> ApiResult<()> {
    let access_token = state.access_token().await?;
    state
        .client
        .delete_project(&access_token, &id, reassign_to.as_deref())
        .await
}

/// Set once the exit flush starts. `AppHandle::exit` itself re-triggers
/// `RunEvent::ExitRequested`, and this is what tells that second request —
/// ours — apart from the user's, so it is let through instead of starting
/// another flush.
static EXIT_FLUSH_STARTED: AtomicBool = AtomicBool::new(false);

/// Stops the monitor (flushing and spooling the open activity segment) and
/// pushes the freshly closed segment to the server. Bounded by design: the
/// upload gives up within its timeout, so an offline quit stays prompt.
async fn flush_monitor(app: &tauri::AppHandle) {
    let state = app.state::<AppState>();
    state.monitor.stop().await;
    // The session the flush just spooled reaches the server before the
    // process dies; otherwise it sits invisible until the next launch.
    // Offline, the pass gives up within its timeout and quit proceeds.
    state.monitor.upload_flush().await;
}

/// Flushes the monitor and only then exits the process. Tauri's tray menu and
/// run-event callbacks are synchronous and cannot await, so the stop runs on
/// the async runtime and the exit happens once the segment is safely on disk.
/// Only manually verifiable: a test would need a live event loop. A force quit
/// (Task Manager kill) still runs no code at all — durability there is what is
/// already spooled, so at most the trailing open span since the last transition
/// is lost.
fn flush_monitor_and_exit(app: &tauri::AppHandle, code: i32) {
    EXIT_FLUSH_STARTED.store(true, Ordering::SeqCst);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        flush_monitor(&app).await;
        app.exit(code);
    });
}

fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "Show SIQshift", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Hide", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &quit])?;

    TrayIconBuilder::new()
        .icon(
            app.default_window_icon()
                .cloned()
                .ok_or_else(|| tauri::Error::AssetNotFound("default window icon".to_string()))?,
        )
        .menu(&menu)
        .tooltip("SIQshift")
        .on_menu_event(|app, event| {
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            match event.id().as_ref() {
                "show" => {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                "hide" => {
                    let _ = window.hide();
                }
                "quit" => flush_monitor_and_exit(app, 0),
                _ => {}
            }
        })
        .build(app)?;
    Ok(())
}

/// How often the app looks for a new build after the launch check. Six hours
/// keeps a machine that is never restarted current without making the release
/// host answer on a loop. It is wall-clock time: see `wait_for_next_update_check`.
const UPDATE_CHECK_INTERVAL: Duration = Duration::from_secs(6 * 3_600);

/// How often the wait for the next update check reads the wall clock.
const UPDATE_WAIT_TICK: Duration = Duration::from_secs(5 * 60);

/// Looks for a newer build and installs it, returning how the attempt ended.
///
/// One failure is silent. A laptop on a plane, a blocked release host, a
/// half-written manifest: none of that is the person's problem, and none of it
/// may interrupt recording, so every failure path logs and returns, because the
/// next check is at most `UPDATE_CHECK_INTERVAL` away. Only a run of failures
/// reaches the window, through `record_update_outcome`.
///
/// On Windows the NSIS installer replaces the app in place and Tauri restarts
/// it, so the download happens quietly in the background and only the final
/// swap is visible. On a Mac the new bundle replaces the old one on disk and
/// `restart_into_staged_update` relaunches into it.
async fn install_available_update(handle: &tauri::AppHandle) -> UpdateOutcome {
    use tauri_plugin_updater::UpdaterExt;

    let updater = match handle.updater() {
        Ok(updater) => updater,
        Err(error) => {
            eprintln!("siqshift: the updater is unavailable: {error}");
            return UpdateOutcome::Failed;
        }
    };
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => return UpdateOutcome::UpToDate,
        Err(error) => {
            eprintln!("siqshift: could not check for an update: {error}");
            return UpdateOutcome::of_error(&error);
        }
    };

    // The one visible moment: the UI shows a banner while the download and
    // swap happen, so the restart that follows is announced, not a surprise.
    let _ = handle.emit("update-available", update.version.clone());

    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => {
            eprintln!("siqshift: staged update {}", update.version);
            UpdateOutcome::Staged
        }
        Err(error) => {
            eprintln!("siqshift: could not install the update: {error}");
            UpdateOutcome::of_error(&error)
        }
    }
}

/// Folds one attempt into the run of failures, keeps it on disk, and tells the
/// window when this copy starts or stops being unable to update itself.
fn record_update_outcome(handle: &tauri::AppHandle, outcome: UpdateOutcome) {
    let state = handle.state::<AppState>();
    let mut health = state
        .update_health
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let was_failing = health.is_failing();
    health.record(outcome);
    if let Err(error) = health.save(&state.update_health_path) {
        eprintln!("siqshift: could not record the update attempt: {error}");
    }
    let is_failing = health.is_failing();
    if is_failing != was_failing {
        let _ = handle.emit("update-failing", is_failing);
    }
}

/// Whether this copy has failed to update itself too many times in a row,
/// which the window answers with one notice to install the newest build by hand.
#[tauri::command]
fn update_is_failing(state: State<'_, AppState>) -> bool {
    state
        .update_health
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .is_failing()
}

/// Whether `interval` has passed since a wait began, by the wall clock or by
/// the time the process was awake, whichever is further. On macOS the clock
/// tokio's timers run on stops while the Mac sleeps, so a Mac that mostly
/// sleeps took days to wait six hours on it; the awake time still ends a wait
/// whose wall clock was set back.
fn update_wait_is_over(
    started_at: SystemTime,
    now: SystemTime,
    awake: Duration,
    interval: Duration,
) -> bool {
    awake >= interval
        || now
            .duration_since(started_at)
            .is_ok_and(|elapsed| elapsed >= interval)
}

/// Waits `UPDATE_CHECK_INTERVAL` of wall-clock time, reading the clock every
/// `UPDATE_WAIT_TICK` so a wake from sleep is noticed within one tick.
async fn wait_for_next_update_check() {
    let started_at = SystemTime::now();
    let awake_since = Instant::now();
    while !update_wait_is_over(
        started_at,
        SystemTime::now(),
        awake_since.elapsed(),
        UPDATE_CHECK_INTERVAL,
    ) {
        tokio::time::sleep(UPDATE_WAIT_TICK).await;
    }
}

/// How often a Mac holding a staged update looks again for a moment between
/// work sessions to restart into it.
#[cfg(target_os = "macos")]
const RESTART_RETRY_INTERVAL: Duration = Duration::from_secs(60);

/// macOS swaps the `.app` bundle on disk but leaves this process running the
/// old build, and nothing else relaunches it, so the app restarts itself. It
/// waits until no work session is open, because the restart's flush closes the
/// open session and doing it mid-session would cut one stretch of work in two.
/// A build launched during a screen lock reads the lock from its first poll,
/// so relaunching at a lock records no locked time.
///
/// The new build is launched through LaunchServices (`open -n`) rather than as
/// a plain child of this process, which is how Tauri's own restart does it.
/// The login start is a launchd job (the bundled agent from macOS 13, a plist
/// auto-launch 0.5.0 wrote before it) whose plist sets no
/// `AbandonProcessGroup`, so launchd kills the login job's process
/// group when this process exits, and a child spawned by Tauri's restart would
/// die with it. `open` passes this launch's arguments on, so a login launch
/// stays hidden, and the new process checks for updates at its own launch.
///
/// The single-instance socket is released first, so the new build claims it
/// instead of handing its launch to this one. This process then ends through
/// `cleanup_before_exit` and `exit` on the main thread, where AppKit removes
/// the tray icon, rather than through `AppHandle::exit`: Tauri's exit runs the
/// single-instance plugin's `RunEvent::Exit` hook, which would delete the
/// socket the new build may already have bound. With no bundle to open, or
/// when `open` fails, it falls back to Tauri's restart, which ignores
/// `prevent_exit`; that is why the flush runs here first. Claiming the flush
/// first lets both exit paths through without flushing again, and a quit or
/// logout that claimed it already wins: the restart gives way rather than
/// relaunch an app the person chose to quit.
///
/// Proven only by a login-started instance on a real signed Mac release: a
/// test would need a live event loop and launchd.
#[cfg(target_os = "macos")]
async fn restart_into_staged_update(handle: &tauri::AppHandle) {
    let state = handle.state::<AppState>();
    state
        .monitor
        .wait_until_between_sessions(RESTART_RETRY_INTERVAL)
        .await;
    if EXIT_FLUSH_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    flush_monitor(handle).await;
    tauri_plugin_single_instance::destroy(handle);
    if let Err(error) = open_this_bundle_as_a_new_instance() {
        eprintln!("siqshift: could not relaunch through LaunchServices: {error}");
        handle.request_restart();
        return;
    }
    let main_thread_handle = handle.clone();
    if let Err(error) = handle.run_on_main_thread(move || {
        main_thread_handle.cleanup_before_exit();
        std::process::exit(0);
    }) {
        eprintln!("siqshift: could not reach the main thread to exit: {error}");
        std::process::exit(0);
    }
}

/// Launches the `.app` bundle this process runs from as a new instance with
/// this launch's arguments, returning once `open` has handed it off.
#[cfg(target_os = "macos")]
fn open_this_bundle_as_a_new_instance() -> std::io::Result<()> {
    let executable = std::env::current_exe()?;
    let bundle = enclosing_app_bundle(&executable).ok_or_else(|| {
        std::io::Error::other(format!(
            "{} is not inside a .app bundle",
            executable.display()
        ))
    })?;
    let status = std::process::Command::new("/usr/bin/open")
        .args(launch_services_relaunch_arguments(
            bundle,
            std::env::args_os().skip(1),
        ))
        .status()?;
    if !status.success() {
        return Err(std::io::Error::other(format!("open exited with {status}")));
    }
    Ok(())
}

/// The `.app` bundle holding `executable` at `<bundle>.app/Contents/MacOS/`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn enclosing_app_bundle(executable: &Path) -> Option<&Path> {
    let macos_directory = executable.parent()?;
    let contents_directory = macos_directory.parent()?;
    let bundle = contents_directory.parent()?;
    let is_bundle_layout = macos_directory.file_name() == Some(OsStr::new("MacOS"))
        && contents_directory.file_name() == Some(OsStr::new("Contents"))
        && bundle.extension() == Some(OsStr::new("app"));
    is_bundle_layout.then_some(bundle)
}

/// `open`'s arguments for a new instance of `bundle` (`-n`, even though this
/// one is still running) that receives `launch_arguments` (after `--args`).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn launch_services_relaunch_arguments(
    bundle: &Path,
    launch_arguments: impl IntoIterator<Item = OsString>,
) -> Vec<OsString> {
    let mut arguments = vec![
        OsString::from("-n"),
        bundle.as_os_str().to_owned(),
        OsString::from("--args"),
    ];
    arguments.extend(launch_arguments);
    arguments
}

/// Checks at launch and then on a timer, for the lifetime of the app.
fn spawn_update_checks(handle: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            // A staged update ends this loop: the app is about to be replaced,
            // and checking again from a process that is on its way out would
            // only race the installer. On Windows the installer restarts the
            // app; a Mac restarts itself into the new build.
            let outcome = install_available_update(&handle).await;
            record_update_outcome(&handle, outcome);
            if outcome == UpdateOutcome::Staged {
                #[cfg(target_os = "macos")]
                restart_into_staged_update(&handle).await;
                return;
            }
            wait_for_next_update_check().await;
        }
    });
}

/// git only runs on a shift's `Ended` line and here, once a day — never on
/// the monitor's per-tick polling.
const VERIFICATION_CHECK_INTERVAL: Duration = Duration::from_secs(24 * 3_600);

/// Verifies captured shift commits at launch and then once a day, for the
/// lifetime of the app. Re-resolves the active identity's path every pass,
/// so an account switch mid-run verifies that account's evidence, not
/// whichever account was signed in when the app started. A decided
/// verdict rides the next five-minute upload pass, not this one.
fn spawn_verification_checks() {
    tauri::async_runtime::spawn(async move {
        loop {
            shift_commits::run_verification_pass(&spool::shift_commits_path()).await;
            tokio::time::sleep(VERIFICATION_CHECK_INTERVAL).await;
        }
    });
}

/// Whether `executable` runs from an App Translocation copy. macOS runs a
/// quarantined app opened from its disk image, or copied into Applications by
/// anything but the Finder, from a randomized copy under
/// `.../AppTranslocation/<uuid>/d/` that is gone once that launch ends, so
/// nothing may be registered by that path.
fn is_translocated(executable: &Path) -> bool {
    executable
        .components()
        .any(|component| component.as_os_str() == OsStr::new("AppTranslocation"))
}

fn this_launch_is_translocated() -> bool {
    std::env::current_exe().is_ok_and(|executable| is_translocated(&executable))
}

/// Whether this launch runs from a translocated copy, which the window answers
/// with one notice to move SIQshift to Applications.
#[tauri::command]
fn app_is_translocated() -> bool {
    this_launch_is_translocated()
}

/// Start at login: from macOS 13 the agent the bundle carries, registered
/// through `SMAppService` so System Settings lists it as SIQshift (see
/// `login_item`). Before macOS 13 the autostart plugin's LaunchAgent plist, and
/// on Windows its Run key, as always.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
fn register_login_start(app: &tauri::AppHandle, data_dir: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Some(service) = login_item::ServiceManagement::on_this_mac() {
        return login_item::sync(&service, &login_item_paths(app, data_dir));
    }
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().enable().map_err(|error| error.to_string())
}

/// The login autostart launches with `--hidden`, so a second `--hidden`
/// launch is the OS pointing at the already-running tray app, not a person
/// asking for the window. Only a hand launch (no `--hidden`) surfaces it.
fn second_launch_surfaces_window(arguments: &[String]) -> bool {
    !arguments.iter().any(|argument| argument == "--hidden")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // A second launch is someone looking for the window, not asking for a
        // second monitor: surface the running instance and let the new one die.
        .plugin(tauri_plugin_single_instance::init(
            |app, arguments, _working_dir| {
                if !second_launch_surfaces_window(&arguments) {
                    return;
                }
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            },
        ))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Closing the window is not quitting: hours only count while the app
        // runs, so the X hides to the tray and recording continues. Quit lives
        // in the tray menu; an OS session end still flushes before exit.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .setup(|app| {
            spawn_verification_checks();
            let recovery_path = app
                .path()
                .app_data_dir()
                .map(|dir| resolve_app_data_dir(dir).join("recovery.json"))
                .unwrap_or_else(|_| PathBuf::from("recovery.json"));
            let data_dir = recovery_path
                .parent()
                .filter(|parent| !parent.as_os_str().is_empty())
                .map(Path::to_path_buf)
                .unwrap_or_else(|| PathBuf::from("."));
            let client = ApiClient::new(
                auth_base_url(),
                api_base_url(),
                app.package_info().version.to_string(),
            )
            .map_err(|error| std::io::Error::other(error.message))?;
            let recovery = Arc::new(Mutex::new(load_recovery_from_disk(&recovery_path)));

            let monitor = monitor::Monitor::new(monitor::MonitorConfig {
                client: client.clone(),
                settings_path: data_dir.join("settings.json"),
                segments_path: data_dir.join("segments-spool.jsonl"),
                sessions_path: data_dir.join("sessions-spool.jsonl"),
                agent_path: spool::agent_spool_path(),
                recovery_path: recovery_path.clone(),
                shift_windows_path: spool::shift_windows_path(),
                shift_commits_path: spool::shift_commits_path(),
                agent_usage_path: spool::agent_usage_path(),
                recovery: Arc::clone(&recovery),
            });

            let browser_auto_install = monitor.settings().browser_auto_install;
            let update_health_path = data_dir.join("update-health.json");
            app.manage(AppState {
                client,
                recovery,
                recovery_path: Mutex::new(recovery_path),
                monitor,
                quota: quota::QuotaMonitor::new(),
                update_health: std::sync::Mutex::new(UpdateHealth::load(&update_health_path)),
                update_health_path,
            });
            // After the state exists: a Mac restarting into a staged update
            // reads the monitor from it.
            spawn_update_checks(app.handle().clone());

            // The browser host registers itself silently on every launch; a
            // broken registration surfaces on the browser card, never blocks
            // startup.
            browser::ensure_registered(&spool::browser_dir());

            // Same posture for the extension force-install policy: syncing on
            // every launch repairs a policy entry deleted by hand while the
            // setting is on, and strips it when the user opted out.
            browser::sync_extension_policies(browser_auto_install);

            build_tray(app.handle())?;

            // The app keeps the machine's hours, so it registers to start
            // with the OS on every launch - re-enabling also repairs an entry
            // a cleanup tool removed. The login start passes `--hidden` and
            // stays in the tray; a person opening it by hand gets the window.
            // A translocated launch leaves the entry as it is: written now it
            // would name a copy that is gone at the next login, and the next
            // launch from Applications writes it.
            if this_launch_is_translocated() {
                eprintln!("siqshift: running from a translocated copy, so the login autostart is left as it is");
            } else if let Err(error) = register_login_start(app.handle(), &data_dir) {
                eprintln!("siqshift: could not register the login autostart: {error}");
            }
            if !std::env::args().any(|argument| argument == "--hidden") {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            timer_bootstrap,
            auth_login,
            auth_signup,
            auth_logout,
            org_overview,
            org_join,
            org_rename,
            session_select_project,
            monitor_status,
            browser_status,
            browser_repair,
            browser_open_store,
            open_password_reset,
            permissions_status,
            app_is_translocated,
            update_is_failing,
            permission_request,
            permission_decline,
            permission_open_settings,
            quota_status,
            hook_register,
            monitor_set_enabled,
            settings_get,
            settings_update,
            me_stats,
            picture_upload,
            picture_remove,
            member_picture,
            workspace_report,
            agent_shifts,
            agent_shift_rows,
            agent_live_sessions,
            app_icons,
            project_create,
            project_repositories,
            project_update,
            project_usage,
            preferences_get,
            preferences_set,
            project_delete,
        ])
        .build(tauri::generate_context!())
        .expect("the SIQshift desktop host failed to start")
        .run(|app_handle, event| match event {
            // A preventable exit request (tray Quit, and a close that destroys
            // the window on platforms without a tray-resident flow) is held
            // until the monitor's open segment is flushed to the spool, then
            // the process exits itself. The `app.exit` that finishes the flush
            // re-triggers this event; the flag lets that one through instead
            // of looping.
            tauri::RunEvent::ExitRequested { api, code, .. } => {
                if EXIT_FLUSH_STARTED.load(Ordering::SeqCst) {
                    return;
                }
                api.prevent_exit();
                flush_monitor_and_exit(app_handle, code.unwrap_or(0));
            }
            // Windows logoff/shutdown never surfaces as ExitRequested: tao's
            // WM_ENDSESSION calls loop_destroyed(), and the loop is already
            // gone by the time this event lands. Nothing is left to prevent,
            // so flush synchronously and let the process finish.
            tauri::RunEvent::Exit if !EXIT_FLUSH_STARTED.load(Ordering::SeqCst) => {
                EXIT_FLUSH_STARTED.store(true, Ordering::SeqCst);
                tauri::async_runtime::block_on(flush_monitor(app_handle));
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account() -> Account {
        Account {
            user: TimerUser {
                id: "u1".to_string(),
                email: "alex@example.com".to_string(),
                name: "Alex Morgan".to_string(),
                picture_version: None,
            },
            projects: vec![TimerProject {
                id: "p1".to_string(),
                name: "General".to_string(),
                color: None,
                icon: None,
                created_at: "2026-08-10T12:00:00Z".to_string(),
            }],
        }
    }

    #[test]
    fn signed_out_carries_no_account_fields() {
        let json = serde_json::to_value(Snapshot::signed_out()).expect("snapshot serializes");

        assert_eq!(json["kind"], "signed-out");
        assert!(json.get("user").is_none());
        assert!(json.get("projects").is_none());
    }

    #[test]
    fn an_account_snapshot_carries_the_projects_and_where_time_lands() {
        let json = serde_json::to_value(Snapshot::account(account(), Some("p1".to_string()), None))
            .expect("snapshot serializes");

        assert_eq!(json["kind"], "ready");
        assert_eq!(json["user"]["email"], "alex@example.com");
        assert_eq!(json["projects"][0]["name"], "General");
        assert_eq!(json["defaultProjectId"], "p1");
        assert!(json["selectedProjectId"].is_null());
    }

    #[test]
    fn an_account_snapshot_reports_a_project_the_person_pinned() {
        let json = serde_json::to_value(Snapshot::account(
            account(),
            Some("p1".to_string()),
            Some("p2".to_string()),
        ))
        .expect("snapshot serializes");

        assert_eq!(json["selectedProjectId"], "p2");
    }

    #[test]
    fn the_default_project_is_the_oldest_not_the_first_alphabetical_result() {
        let projects = vec![
            TimerProject {
                id: "p-zebra".to_string(),
                name: "Zebra".to_string(),
                color: None,
                icon: None,
                created_at: "2026-08-10T12:00:00Z".to_string(),
            },
            TimerProject {
                id: "p-alpha".to_string(),
                name: "Alpha".to_string(),
                color: None,
                icon: None,
                created_at: "2026-08-09T12:00:00Z".to_string(),
            },
        ];

        assert_eq!(oldest_project_id(&projects).as_deref(), Some("p-alpha"));
    }

    #[test]
    fn recovery_state_round_trips_through_disk_without_holding_a_token() {
        let state = RecoveryState {
            open_sessions: [(
                "u1".to_string(),
                monitor::OpenSession {
                    client_id: "c1".to_string(),
                    project: monitor::SessionProject {
                        project_id: "p1".to_string(),
                        attribution: monitor::Attribution::Default,
                    },
                    started_at: 1_000,
                    idle_seconds: 60,
                    last_active_at: 2_000,
                },
            )]
            .into_iter()
            .collect(),
        };

        let encoded = serde_json::to_string(&state).expect("state serializes");
        let decoded: RecoveryState = serde_json::from_str(&encoded).expect("state parses");

        assert_eq!(decoded, state);
        assert!(!encoded.contains("token"));
        assert!(!encoded.contains("password"));
    }

    #[test]
    fn missing_or_corrupt_recovery_files_start_from_a_clean_slate() {
        let missing = PathBuf::from("definitely-not-a-real-recovery-file.json");

        assert_eq!(load_recovery_from_disk(&missing), RecoveryState::default());
    }

    #[test]
    fn an_unset_or_empty_compiled_url_falls_back_instead_of_yielding_a_bad_one() {
        assert_eq!(
            compiled_url(None, "http://localhost:3977"),
            "http://localhost:3977"
        );
        assert_eq!(
            compiled_url(Some(""), "http://localhost:3977"),
            "http://localhost:3977"
        );
        assert_eq!(
            compiled_url(Some("   "), "http://localhost:3977"),
            "http://localhost:3977"
        );
        assert_eq!(
            compiled_url(
                Some(" https://api.siqshift.example "),
                "http://localhost:3977"
            ),
            "https://api.siqshift.example"
        );
    }

    #[test]
    fn a_hidden_second_launch_stays_in_the_tray() {
        assert!(!second_launch_surfaces_window(&["--hidden".to_string()]));
        assert!(!second_launch_surfaces_window(&[
            "siqshift-desktop.exe".to_string(),
            "--hidden".to_string(),
        ]));
    }

    #[test]
    fn a_hand_second_launch_surfaces_the_window() {
        assert!(second_launch_surfaces_window(&[]));
        assert!(second_launch_surfaces_window(&[
            "--some-other-flag".to_string()
        ]));
    }

    #[test]
    fn an_update_wait_ends_on_the_wall_clock_even_while_the_process_slept() {
        let started_at = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let hour = Duration::from_secs(3_600);
        let cases = [
            (
                "awake and on the wall clock short of it",
                started_at + hour,
                hour,
                false,
            ),
            (
                "a Mac asleep for most of the wait",
                started_at + 7 * hour,
                hour,
                true,
            ),
            (
                "awake the whole interval",
                started_at + 6 * hour,
                6 * hour,
                true,
            ),
            ("a wall clock set back", started_at - hour, 6 * hour, true),
            (
                "a wall clock set back and awake briefly",
                started_at - hour,
                hour,
                false,
            ),
        ];
        for (case, now, awake, expected) in cases {
            let is_over = update_wait_is_over(started_at, now, awake, UPDATE_CHECK_INTERVAL);

            assert_eq!(is_over, expected, "{case}");
        }
    }

    #[test]
    fn only_an_app_translocation_copy_reads_as_translocated() {
        for (executable, expected) in [
            (
                "/private/var/folders/q2/xyz/T/AppTranslocation/9A5DC32F-8E96-4510-8472-7933D7F6B184/d/SIQshift.app/Contents/MacOS/siqshift-desktop",
                true,
            ),
            ("/Applications/SIQshift.app/Contents/MacOS/siqshift-desktop", false),
            // Opened in place from the mounted disk image without quarantine.
            ("/Volumes/SIQshift/SIQshift.app/Contents/MacOS/siqshift-desktop", false),
            // A folder whose name only contains the word is not the mount.
            ("/Users/riley/AppTranslocationNotes/SIQshift.app/Contents/MacOS/siqshift-desktop", false),
            (r"C:\Program Files\SIQshift\siqshift-desktop.exe", false),
        ] {
            assert_eq!(is_translocated(Path::new(executable)), expected, "{executable}");
        }
    }

    #[test]
    fn the_app_bundle_is_found_only_around_a_bundled_executable() {
        for (executable, expected_bundle) in [
            (
                "/Applications/SIQshift.app/Contents/MacOS/siqshift-desktop",
                Some("/Applications/SIQshift.app"),
            ),
            // `cargo run` and `tauri dev` launch the bare binary.
            ("/Users/riley/siqshift/target/debug/siqshift-desktop", None),
            // `open` would show a plain folder in Finder, not launch it.
            ("/Users/riley/Contents/MacOS/siqshift-desktop", None),
            ("siqshift-desktop", None),
        ] {
            assert_eq!(
                enclosing_app_bundle(Path::new(executable)),
                expected_bundle.map(Path::new),
                "{executable}"
            );
        }
    }

    #[test]
    fn a_relaunch_opens_a_new_instance_that_keeps_this_launchs_arguments() {
        // Arrange
        let bundle = Path::new("/Applications/SIQshift.app");
        let login_launch_arguments = [OsString::from("--hidden")];

        // Act
        let arguments = launch_services_relaunch_arguments(bundle, login_launch_arguments);

        // Assert
        assert_eq!(
            arguments,
            ["-n", "/Applications/SIQshift.app", "--args", "--hidden"].map(OsString::from),
            "open(1): -n opens a new instance though one is running, and everything \
             after --args reaches the app, so a login launch stays hidden"
        );
    }

    // --- Upgrading from Clock-In ------------------------------------------
    //
    // Tauri keys the app data directory off the bundle identifier, so the
    // rename moved settings.json, recovery.json AND the segments/sessions
    // spools. The spools are activity recorded and not yet uploaded.

    #[test]
    fn a_fresh_install_uses_the_current_identifier() {
        let current = PathBuf::from("/roaming/com.siqshift.desktop");
        assert_eq!(
            resolve_app_data_dir_with(current.clone(), |_| false),
            current
        );
    }

    #[test]
    fn an_upgraded_install_adopts_the_pre_rename_identifier() {
        let current = PathBuf::from("/roaming/com.siqshift.desktop");
        let legacy = PathBuf::from("/roaming/com.clock-in.desktop");
        let adopted = resolve_app_data_dir_with(current, |path| path == legacy);
        assert_eq!(
            adopted, legacy,
            "an upgrade keeps its settings and its unuploaded spools"
        );
    }

    #[test]
    fn the_current_identifier_wins_when_both_exist() {
        let current = PathBuf::from("/roaming/com.siqshift.desktop");
        assert_eq!(
            resolve_app_data_dir_with(current.clone(), |_| true),
            current,
            "a machine that already ran a renamed build keeps using it"
        );
    }

    #[test]
    fn every_file_in_the_directory_follows_the_adopted_one() {
        // recovery.json is resolved first and the rest derive from its parent,
        // so settings and both spools cannot end up split across directories.
        let current = PathBuf::from("/roaming/com.siqshift.desktop");
        let legacy = PathBuf::from("/roaming/com.clock-in.desktop");
        let adopted = resolve_app_data_dir_with(current, |path| path == legacy);
        for name in [
            "recovery.json",
            "settings.json",
            "segments-spool.jsonl",
            "sessions-spool.jsonl",
        ] {
            assert_eq!(adopted.join(name).parent(), Some(&*adopted));
        }
    }
}
