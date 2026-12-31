//! XDG GlobalShortcuts portal backend (Linux/Wayland).
//!
//! The portal allows one BindShortcuts call per session and has no unbind
//! operation. This actor therefore keeps the app's desired shortcut set and,
//! whenever that set changes, closes the prior session and binds the complete
//! replacement set in a fresh session. Registrations are batched briefly so a
//! startup sequence produces one permission/configuration interaction rather
//! than one interaction per accelerator.

use super::events::{push, Ev};
use ashpd::desktop::global_shortcuts::{BindShortcutsOptions, GlobalShortcuts, NewShortcut};
use ashpd::desktop::{CreateSessionOptions, Session};
use futures_util::StreamExt;
use std::collections::HashMap;
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::Duration;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

const REBIND_BATCH_DELAY: Duration = Duration::from_millis(100);
const PORTAL_INIT_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug)]
enum PortalCmd {
    Register {
        id: i32,
        trigger: String,
        description: String,
    },
    Unregister {
        id: i32,
    },
}

#[derive(Clone, Debug)]
struct DesiredShortcut {
    trigger: String,
    description: String,
}

fn portal_shortcut_id(id: i32) -> String {
    // Portal activation signals are emitted on the shared portal object path.
    // A process-unique id namespace prevents another client's numerically
    // identical shortcut id from being mistaken for this process's binding.
    format!("dd-{}-{id}", std::process::id())
}

fn parse_portal_shortcut_id(value: &str) -> Option<i32> {
    value
        .strip_prefix(&format!("dd-{}-", std::process::id()))?
        .parse::<i32>()
        .ok()
}

pub struct PortalManager {
    tx: UnboundedSender<PortalCmd>,
}

impl PortalManager {
    pub fn register(&self, id: i32, trigger: String, description: String) -> bool {
        self.tx
            .send(PortalCmd::Register {
                id,
                trigger,
                description,
            })
            .is_ok()
    }

    pub fn unregister(&self, id: i32) -> bool {
        self.tx.send(PortalCmd::Unregister { id }).is_ok()
    }
}

type PortalSession = Session<GlobalShortcuts>;

async fn close_session(session: Option<PortalSession>) {
    if let Some(session) = session {
        let _ = session.close().await;
    }
}

async fn rebind(
    portal: &GlobalShortcuts,
    session: &mut Option<PortalSession>,
    shortcuts: &HashMap<i32, DesiredShortcut>,
) {
    close_session(session.take()).await;
    if shortcuts.is_empty() {
        return;
    }

    let new_session = match portal.create_session(CreateSessionOptions::default()).await {
        Ok(session) => session,
        Err(err) => {
            downdraft_native_log::dd_log!(
                warn,
                "hotkey",
                "GlobalShortcuts CreateSession failed: {err}"
            );
            return;
        }
    };

    let mut ordered: Vec<(i32, DesiredShortcut)> = shortcuts
        .iter()
        .map(|(id, shortcut)| (*id, shortcut.clone()))
        .collect();
    ordered.sort_by_key(|(id, _)| *id);
    let desired: Vec<NewShortcut> = ordered
        .iter()
        .map(|(id, shortcut)| {
            NewShortcut::new(portal_shortcut_id(*id), shortcut.description.clone())
                .preferred_trigger(Some(shortcut.trigger.as_str()))
        })
        .collect();

    match portal
        .bind_shortcuts(
            &new_session,
            &desired,
            None,
            BindShortcutsOptions::default(),
        )
        .await
    {
        Ok(request) => match request.response() {
            Ok(bound) => {
                let bound_count = bound.shortcuts().len();
                if bound_count == desired.len() {
                    downdraft_native_log::dd_log!(
                        info,
                        "hotkey",
                        "GlobalShortcuts bound {bound_count} shortcut(s)"
                    );
                } else {
                    downdraft_native_log::dd_log!(
                        warn,
                        "hotkey",
                        "GlobalShortcuts bound {bound_count}/{} shortcut(s)",
                        desired.len()
                    );
                }
                *session = Some(new_session);
            }
            Err(err) => {
                downdraft_native_log::dd_log!(
                    warn,
                    "hotkey",
                    "GlobalShortcuts binding was not granted: {err}"
                );
                let _ = new_session.close().await;
            }
        },
        Err(err) => {
            downdraft_native_log::dd_log!(
                warn,
                "hotkey",
                "GlobalShortcuts BindShortcuts failed: {err}"
            );
            let _ = new_session.close().await;
        }
    }
}

async fn actor_loop(portal: GlobalShortcuts, mut rx: UnboundedReceiver<PortalCmd>) {
    let mut shortcuts: HashMap<i32, DesiredShortcut> = HashMap::new();
    let mut session: Option<PortalSession> = None;
    let mut rebind_at: Option<std::pin::Pin<Box<tokio::time::Sleep>>> = None;

    let mut activated = portal.receive_activated().await.ok();
    let mut shortcuts_changed = portal.receive_shortcuts_changed().await.ok();

    loop {
        tokio::select! {
            cmd = rx.recv() => {
                let Some(cmd) = cmd else { break };
                match cmd {
                    PortalCmd::Register { id, trigger, description } => {
                        shortcuts.insert(id, DesiredShortcut { trigger, description });
                    }
                    PortalCmd::Unregister { id } => {
                        shortcuts.remove(&id);
                    }
                }
                rebind_at = Some(Box::pin(tokio::time::sleep(REBIND_BATCH_DELAY)));
            }
            event = async {
                match activated.as_mut() {
                    Some(stream) => stream.next().await,
                    None => None,
                }
            }, if activated.is_some() => {
                match event {
                    Some(event) => {
                        if let Some(id) = parse_portal_shortcut_id(event.shortcut_id()) {
                            push(0, Ev::Hotkey { id });
                        }
                    }
                    None => activated = None,
                }
            }
            changed = async {
                match shortcuts_changed.as_mut() {
                    Some(stream) => stream.next().await,
                    None => None,
                }
            }, if shortcuts_changed.is_some() => {
                match changed {
                    Some(changed) => {
                        downdraft_native_log::dd_log!(
                            info,
                            "hotkey",
                            "GlobalShortcuts bindings changed by the desktop ({} shortcut(s))",
                            changed.shortcuts().len()
                        );
                    }
                    None => shortcuts_changed = None,
                }
            }
            _ = async {
                match rebind_at.as_mut() {
                    Some(timer) => timer.await,
                    None => std::future::pending().await,
                }
            }, if rebind_at.is_some() => {
                rebind_at = None;
                rebind(&portal, &mut session, &shortcuts).await;
            }
        }
    }
}

fn spawn_portal() -> Option<PortalManager> {
    let (tx, rx) = unbounded_channel();
    let (init_tx, init_rx) = channel::<bool>();
    let spawned = thread::Builder::new()
        .name("hotkey-portal".into())
        .spawn(move || {
            let runtime = match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(err) => {
                    downdraft_native_log::dd_log!(
                        warn,
                        "hotkey",
                        "tokio runtime for GlobalShortcuts failed: {err}"
                    );
                    let _ = init_tx.send(false);
                    return;
                }
            };
            runtime.block_on(async move {
                match GlobalShortcuts::new().await {
                    Ok(portal) => {
                        if init_tx.send(true).is_err() {
                            return;
                        }
                        actor_loop(portal, rx).await;
                    }
                    Err(err) => {
                        downdraft_native_log::dd_log!(
                            info,
                            "hotkey",
                            "GlobalShortcuts portal unavailable: {err}"
                        );
                        let _ = init_tx.send(false);
                    }
                }
            });
        })
        .is_ok();
    if !spawned {
        return None;
    }
    match init_rx.recv_timeout(PORTAL_INIT_TIMEOUT) {
        Ok(true) => Some(PortalManager { tx }),
        Ok(false) | Err(RecvTimeoutError::Timeout) | Err(RecvTimeoutError::Disconnected) => None,
    }
}

static PORTAL: OnceLock<Option<PortalManager>> = OnceLock::new();
/// Registration ids accepted by the portal actor. The actor owns the detailed
/// trigger/description state; this set exists only so unregister can avoid
/// reporting failure after the actor thread has gone away.
static PORTAL_LIVE: Mutex<Vec<i32>> = Mutex::new(Vec::new());

fn manager() -> Option<&'static PortalManager> {
    PORTAL.get_or_init(spawn_portal).as_ref()
}

/// Queue a portal shortcut registration. Returns false when the portal is
/// unavailable or the actor cannot accept commands. Granting/binding is
/// inherently asynchronous because the compositor may ask the user.
pub fn register(id: i32, trigger: &str, description: &str) -> bool {
    if trigger.trim().is_empty() {
        return false;
    }
    let Some(manager) = manager() else {
        return false;
    };
    if !manager.register(id, trigger.to_owned(), description.to_owned()) {
        return false;
    }
    let mut live = PORTAL_LIVE.lock().unwrap();
    if !live.contains(&id) {
        live.push(id);
    }
    true
}

pub fn is_live(id: i32) -> bool {
    PORTAL_LIVE.lock().unwrap().contains(&id)
}

pub fn unregister(id: i32) -> bool {
    let mut live = PORTAL_LIVE.lock().unwrap();
    let Some(pos) = live.iter().position(|value| *value == id) else {
        return true;
    };
    live.remove(pos);
    drop(live);
    manager().is_some_and(|manager| manager.unregister(id))
}
