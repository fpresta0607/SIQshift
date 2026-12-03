//! Start at login on macOS 13 and later.
//!
//! Those versions list every background item in System Settings, and an item
//! that is only a plist in `~/Library/LaunchAgents` is listed under the name on
//! its code signature, which for SIQshift is the signing developer rather than
//! the app. An agent the app registers through Apple's login item service
//! (`SMAppService`) is listed as SIQshift with its icon. So on those versions
//! the login start is the agent the bundle carries at
//! `Contents/Library/LaunchAgents/<AGENT_PLIST_NAME>`, which launches the app's
//! own executable with `--hidden` exactly as the old plist did, so a login
//! start still stays in the tray. Older macOS and Windows keep the autostart
//! plugin.

// Only a Mac calls this module; elsewhere its tests still prove the rule.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use std::path::{Path, PathBuf};

/// The agent's plist in the bundle, named as `SMAppService` looks it up.
pub const AGENT_PLIST_NAME: &str = "com.siqshift.desktop.login.plist";

/// `SMAppServiceStatus`.
pub const STATUS_NOT_REGISTERED: isize = 0;
pub const STATUS_ENABLED: isize = 1;
pub const STATUS_REQUIRES_APPROVAL: isize = 2;
pub const STATUS_NOT_FOUND: isize = 3;

/// The calls into ServiceManagement, behind a trait so the update rule runs in
/// tests without a Mac.
pub trait LoginItemService {
    /// `statusForLegacyURL`: whether the old plist is switched off in System
    /// Settings (`STATUS_REQUIRES_APPROVAL`).
    fn legacy_status(&self, plist: &Path) -> isize;
    /// The bundled agent's status.
    fn agent_status(&self) -> isize;
    /// Registers the bundled agent, which switches it on.
    fn register_agent(&self) -> Result<(), String>;
}

pub struct LoginItemPaths {
    /// The plist builds before this one wrote to `~/Library/LaunchAgents`.
    pub legacy_plist: PathBuf,
    /// Written when an update found start at login switched off, so it stays
    /// off: macOS has no way to register the new agent switched off.
    pub off_marker: PathBuf,
}

/// Run at every launch outside a translocated copy. An update from a build
/// that wrote the old plist removes it and carries its on or off choice over
/// to the agent. After that, registering an agent that is not registered
/// repairs one a cleanup tool removed, as rewriting the plist did, while a
/// switch set in System Settings stays as the person set it.
///
/// The off choice is written before the plist is removed, so a failure between
/// the two leaves the plist for the next launch rather than losing the choice.
/// Removing the plist does not unload its launchd job: that job may be this
/// very process, and launchd would end it. Without the file it does not start
/// at the next login. Registering loads the agent, whose `RunAtLoad` starts a
/// `--hidden` launch at once; the single-instance plugin hands that to this
/// process, which leaves its window as it is.
pub fn sync(service: &impl LoginItemService, paths: &LoginItemPaths) -> Result<(), String> {
    if paths.legacy_plist.exists() {
        if service.legacy_status(&paths.legacy_plist) == STATUS_REQUIRES_APPROVAL {
            std::fs::write(&paths.off_marker, b"")
                .map_err(|error| format!("could not remember start at login is off: {error}"))?;
        }
        std::fs::remove_file(&paths.legacy_plist)
            .map_err(|error| format!("could not remove the old login plist: {error}"))?;
    }
    if paths.off_marker.exists() {
        return Ok(());
    }
    if matches!(
        service.agent_status(),
        STATUS_NOT_REGISTERED | STATUS_NOT_FOUND
    ) {
        service.register_agent()?;
    }
    Ok(())
}

/// The person asked for start at login from the main screen. An off choice
/// carried over from the old plist left no agent for System Settings to list,
/// so this forgets it and registers the agent; a switch set in System Settings
/// is left for the person to flip there.
pub fn turn_on(service: &impl LoginItemService, paths: &LoginItemPaths) -> Result<(), String> {
    if paths.off_marker.exists() {
        std::fs::remove_file(&paths.off_marker)
            .map_err(|error| format!("could not forget start at login was off: {error}"))?;
    }
    sync(service, paths)
}

/// ServiceManagement itself, present from macOS 13.
#[cfg(target_os = "macos")]
pub struct ServiceManagement(&'static objc2::runtime::AnyClass);

#[cfg(target_os = "macos")]
impl ServiceManagement {
    /// `None` before macOS 13, which has no `SMAppService`.
    pub fn on_this_mac() -> Option<Self> {
        #[link(name = "ServiceManagement", kind = "framework")]
        extern "C" {}

        objc2::runtime::AnyClass::get(c"SMAppService").map(Self)
    }

    /// Commands run on tokio workers, which have no autorelease pool.
    fn with_agent<T>(&self, call: impl FnOnce(&objc2::runtime::AnyObject) -> T) -> Option<T> {
        use objc2::msg_send;
        use objc2::rc::{autoreleasepool, Retained};
        use objc2::runtime::AnyObject;
        use objc2_foundation::NSString;

        autoreleasepool(|_| {
            let name = NSString::from_str(AGENT_PLIST_NAME);
            let agent: Option<Retained<AnyObject>> =
                unsafe { msg_send![self.0, agentServiceWithPlistName: &*name] };
            agent.map(|agent| call(&agent))
        })
    }
}

#[cfg(target_os = "macos")]
impl LoginItemService for ServiceManagement {
    fn legacy_status(&self, plist: &Path) -> isize {
        use objc2::msg_send;
        use objc2::rc::autoreleasepool;
        use objc2_foundation::{NSString, NSURL};

        let Some(path) = plist.to_str() else {
            return STATUS_NOT_FOUND;
        };
        autoreleasepool(|_| {
            let url = NSURL::fileURLWithPath(&NSString::from_str(path));
            unsafe { msg_send![self.0, statusForLegacyURL: &*url] }
        })
    }

    fn agent_status(&self) -> isize {
        use objc2::msg_send;

        self.with_agent(|agent| unsafe { msg_send![agent, status] })
            .unwrap_or(STATUS_NOT_FOUND)
    }

    fn register_agent(&self) -> Result<(), String> {
        use objc2::msg_send;
        use objc2::rc::Retained;
        use objc2::runtime::AnyObject;

        self.with_agent(|agent| {
            let registered: Result<(), Retained<AnyObject>> =
                unsafe { msg_send![agent, registerAndReturnError: _] };
            registered.map_err(|error| {
                let code: isize = unsafe { msg_send![&*error, code] };
                format!("SMAppService did not register the login agent (error {code})")
            })
        })
        .unwrap_or_else(|| Err("SMAppService has no login agent to register".to_string()))
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};

    use super::*;

    struct FakeService {
        legacy_status: isize,
        agent_status: Cell<isize>,
        registered: Cell<u32>,
        legacy_reads: RefCell<Vec<PathBuf>>,
    }

    impl FakeService {
        fn new(legacy_status: isize, agent_status: isize) -> Self {
            Self {
                legacy_status,
                agent_status: Cell::new(agent_status),
                registered: Cell::new(0),
                legacy_reads: RefCell::new(Vec::new()),
            }
        }
    }

    impl LoginItemService for FakeService {
        fn legacy_status(&self, plist: &Path) -> isize {
            self.legacy_reads.borrow_mut().push(plist.to_path_buf());
            self.legacy_status
        }

        fn agent_status(&self) -> isize {
            self.agent_status.get()
        }

        fn register_agent(&self) -> Result<(), String> {
            self.registered.set(self.registered.get() + 1);
            self.agent_status.set(STATUS_ENABLED);
            Ok(())
        }
    }

    fn paths_in(name: &str) -> LoginItemPaths {
        let dir = std::env::temp_dir().join(format!(
            "siqshift-login-item-{name}-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("temp dir");
        LoginItemPaths {
            legacy_plist: dir.join("SIQshift.plist"),
            off_marker: dir.join("login-item-off"),
        }
    }

    #[test]
    fn an_update_moves_start_at_login_to_the_agent_and_keeps_the_choice() {
        // (old plist there, old item switched off, agent registered, off remembered)
        let cases = [
            // Was on: the plist goes and the agent is registered.
            (true, STATUS_ENABLED, 1, false),
            // Before macOS 13 put a switch on it, any other answer is on too.
            (true, STATUS_NOT_FOUND, 1, false),
            // Was off: the plist goes and start at login stays off.
            (true, STATUS_REQUIRES_APPROVAL, 0, true),
            // No old plist: a fresh install, or one already moved.
            (false, STATUS_ENABLED, 1, false),
        ];
        for (has_legacy_plist, legacy_status, expected_registrations, expected_off) in cases {
            // Arrange
            let paths = paths_in("update");
            if has_legacy_plist {
                std::fs::write(&paths.legacy_plist, b"<plist/>").expect("legacy plist");
            }
            let service = FakeService::new(legacy_status, STATUS_NOT_REGISTERED);

            // Act
            sync(&service, &paths).expect("sync");

            // Assert
            let case = format!("{has_legacy_plist} {legacy_status}");
            assert!(!paths.legacy_plist.exists(), "{case}");
            assert_eq!(service.registered.get(), expected_registrations, "{case}");
            assert_eq!(paths.off_marker.exists(), expected_off, "{case}");
        }
    }

    #[test]
    fn an_off_choice_carried_over_stays_off_at_later_launches() {
        // Arrange: the launch after the update that found it off.
        let paths = paths_in("stays-off");
        std::fs::write(&paths.off_marker, b"").expect("marker");
        let service = FakeService::new(STATUS_NOT_FOUND, STATUS_NOT_REGISTERED);

        // Act
        sync(&service, &paths).expect("sync");

        // Assert
        assert_eq!(service.registered.get(), 0);
        assert!(paths.off_marker.exists());
    }

    #[test]
    fn a_launch_registers_the_agent_only_when_it_is_not_registered() {
        let cases = [
            (STATUS_NOT_REGISTERED, 1),
            // An agent macOS lost track of, such as after the bundle moved.
            (STATUS_NOT_FOUND, 1),
            (STATUS_ENABLED, 0),
            // Switched off in System Settings: the person's choice stands.
            (STATUS_REQUIRES_APPROVAL, 0),
        ];
        for (agent_status, expected_registrations) in cases {
            // Arrange
            let paths = paths_in("repair");
            let service = FakeService::new(STATUS_NOT_FOUND, agent_status);

            // Act
            sync(&service, &paths).expect("sync");

            // Assert
            assert_eq!(
                service.registered.get(),
                expected_registrations,
                "{agent_status}"
            );
            assert!(service.legacy_reads.borrow().is_empty(), "{agent_status}");
        }
    }

    #[test]
    fn turning_it_on_by_hand_forgets_a_carried_over_off_choice() {
        // Arrange
        let paths = paths_in("turn-on");
        std::fs::write(&paths.off_marker, b"").expect("marker");
        let service = FakeService::new(STATUS_NOT_FOUND, STATUS_NOT_REGISTERED);

        // Act
        turn_on(&service, &paths).expect("turn on");

        // Assert
        assert!(!paths.off_marker.exists());
        assert_eq!(service.registered.get(), 1);
    }

    #[test]
    fn turning_it_on_by_hand_leaves_a_switch_set_in_system_settings() {
        // Arrange: switched off in System Settings, where it is switched back.
        let paths = paths_in("turn-on-switched-off");
        let service = FakeService::new(STATUS_NOT_FOUND, STATUS_REQUIRES_APPROVAL);

        // Act
        turn_on(&service, &paths).expect("turn on");

        // Assert
        assert_eq!(service.registered.get(), 0);
    }

    fn compact(text: &str) -> String {
        text.lines().map(str::trim).collect()
    }

    fn bundled_agent_plist() -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("macos")
            .join(AGENT_PLIST_NAME);
        std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
    }

    #[test]
    fn the_agent_starts_this_executable_hidden_at_login() {
        // Arrange
        let executable = format!("Contents/MacOS/{}", env!("CARGO_PKG_NAME"));
        let label = AGENT_PLIST_NAME.trim_end_matches(".plist");

        // Act
        let plist = compact(&bundled_agent_plist());

        // Assert
        assert!(plist.contains(&format!("<key>Label</key><string>{label}</string>")));
        assert!(plist.contains(&format!(
            "<key>BundleProgram</key><string>{executable}</string>"
        )));
        assert!(plist.contains(&format!(
            "<key>ProgramArguments</key><array><string>{executable}</string><string>--hidden</string></array>"
        )));
        assert!(plist.contains("<key>RunAtLoad</key><true/>"));
    }

    #[test]
    fn the_bundle_carries_the_agent_where_service_management_looks() {
        // Arrange
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");

        // Act
        let source =
            &config["bundle"]["macOS"]["files"][format!("Library/LaunchAgents/{AGENT_PLIST_NAME}")];

        // Assert
        assert_eq!(source, &format!("./macos/{AGENT_PLIST_NAME}"));
    }
}
