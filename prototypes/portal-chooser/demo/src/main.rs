//! Asks the file chooser portal the way the programs do, and prints what came back and how long it took.
//!
//!   portal-demo open | open-many | folder | save          rfd 0.17.2 (libdbus), blocking dialogs
//!   portal-demo probe                                     WordCraft's probe: Introspect the portal, 5 s timeout
//!   portal-demo craft-save [--close-after MS]             WordCraft's Save over zbus: Response, the portal
//!                                                         leaving the bus, or Request.Close after MS
//!
//! The craft-* commands follow craft-dialogs' calls (probe.rs, portal.rs) in our own code, not a copy of it.

use std::time::{Duration, Instant};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("");
    let start = Instant::now();
    let shown = match cmd {
        "open" => format!("{:?}", text_dialog().pick_file()),
        "open-many" => format!("{:?}", text_dialog().pick_files()),
        "folder" => format!("{:?}", rfd::FileDialog::new().set_title("Pick a folder").set_directory("/tmp").pick_folder()),
        "save" => format!("{:?}", text_dialog().set_title("Save as").set_file_name("untitled.txt").save_file()),
        #[cfg(feature = "craft")]
        "probe" => format!("{:?}", craft::probe()),
        #[cfg(feature = "craft")]
        "craft-save" => {
            let close = args.iter().position(|a| a == "--close-after").and_then(|i| args.get(i + 1)).and_then(|ms| ms.parse().ok()).map(Duration::from_millis);
            craft::save(close)
        }
        _ => {
            eprintln!("usage: portal-demo open | open-many | folder | save | probe | craft-save [--close-after MS]");
            std::process::exit(2);
        }
    };
    println!("{cmd}: {shown} in {} ms", start.elapsed().as_millis());
}

fn text_dialog() -> rfd::FileDialog {
    rfd::FileDialog::new().set_title("Open a text").add_filter("Text", &["txt", "md"]).add_filter("All", &["*"]).set_directory("/tmp")
}

#[cfg(feature = "craft")]
mod craft {
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    use futures_lite::StreamExt;
    use futures_lite::future::{block_on, or};
    use zbus::blocking::{Connection, Proxy, connection::Builder};
    use zbus::zvariant::{OwnedObjectPath, OwnedValue, Value};

    const PORTAL: &str = "org.freedesktop.portal.Desktop";
    const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";

    /// Whether the session bus has the FileChooser interface: Some(false) when the bus, the name or the interface is
    /// missing, None when the answer says nothing (a timeout), as WordCraft's probe decides.
    pub fn probe() -> Option<bool> {
        let Ok(conn) = Builder::session().and_then(|b| b.method_timeout(Duration::from_secs(5)).build()) else {
            return Some(false);
        };
        match conn.call_method(Some(PORTAL), PORTAL_PATH, Some("org.freedesktop.DBus.Introspectable"), "Introspect", &()) {
            Ok(reply) => reply.body().deserialize::<String>().ok().map(|xml| xml.contains("<interface name=\"org.freedesktop.portal.FileChooser\"")),
            Err(zbus::Error::MethodError(name, _, _)) => {
                ["ServiceUnknown", "NameHasNoOwner", "UnknownObject", "UnknownInterface", "UnknownMethod"].iter().any(|n| name.as_str().ends_with(n)).then_some(false)
            }
            Err(zbus::Error::FDO(_)) => Some(false),
            Err(e) => {
                eprintln!("probe: {e}");
                None
            }
        }
    }

    enum Event {
        Reply(Option<zbus::message::Message>),
        Gone,
        Closed,
    }

    pub fn save(close_after: Option<Duration>) -> String {
        let conn = match Builder::session().and_then(|b| b.build()) {
            Ok(conn) => conn,
            Err(e) => return format!("no bus: {e}"),
        };
        match save_on(&conn, close_after) {
            Ok(text) => text,
            Err(e) => format!("error: {e}"),
        }
    }

    fn save_on(conn: &Connection, close_after: Option<Duration>) -> zbus::Result<String> {
        let unique = conn.unique_name().expect("a bus connection has a name").as_str().trim_start_matches(':').replace('.', "_");
        let token = format!("demo_save_{}", std::process::id());
        let path = format!("{PORTAL_PATH}/request/{unique}/{token}");
        // The Response match first, then the owner watch, then the call: the order WordCraft uses.
        let request = Proxy::new(conn, PORTAL, path.as_str(), "org.freedesktop.portal.Request")?;
        let mut replies = block_on(request.inner().receive_signal("Response"))?;
        let bus = Proxy::new(conn, "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus")?;
        let mut owners = block_on(bus.inner().receive_signal_with_args("NameOwnerChanged", &[(0, PORTAL)]))?;
        let chooser = Proxy::new(conn, PORTAL, PORTAL_PATH, "org.freedesktop.portal.FileChooser")?;
        let filters = vec![("Text".to_string(), vec![(0u32, "*.txt".to_string())])];
        let mut folder = b"/tmp".to_vec();
        folder.push(0);
        let options: HashMap<&str, Value> = HashMap::from([
            ("handle_token", Value::from(token.as_str())),
            ("modal", Value::from(true)),
            ("current_name", Value::from("untitled.txt")),
            ("current_folder", Value::from(folder)),
            ("filters", Value::from(filters.clone())),
            ("current_filter", Value::from(filters[0].clone())),
        ]);
        let started = Instant::now();
        let handle: OwnedObjectPath = chooser.call("SaveFile", &("", "Save As", options))?;
        if handle.as_str() != path {
            return Ok(format!("the portal answered another handle {handle}: an old portal"));
        }
        let event = block_on(or(
            async { Event::Reply(replies.next().await) },
            or(
                async {
                    match close_after {
                        Some(after) => {
                            async_io::Timer::after(after).await;
                            Event::Closed
                        }
                        None => std::future::pending().await,
                    }
                },
                async {
                    while let Some(change) = owners.next().await {
                        if change.body().deserialize::<(String, String, String)>().is_ok_and(|(_, _, new)| new.is_empty()) {
                            return Event::Gone;
                        }
                    }
                    Event::Gone
                },
            ),
        ));
        let took = started.elapsed().as_millis();
        Ok(match event {
            Event::Reply(Some(reply)) => {
                let (code, results): (u32, HashMap<String, OwnedValue>) = reply.body().deserialize()?;
                let uris: Option<Vec<String>> = results.get("uris").and_then(|v| v.try_clone().ok()).and_then(|v| v.try_into().ok());
                let filter: Option<(String, Vec<(u32, String)>)> = results.get("current_filter").and_then(|v| v.try_clone().ok()).and_then(|v| v.try_into().ok());
                format!("response {code} uris={uris:?} filter={filter:?} after {took} ms")
            }
            Event::Reply(None) | Event::Gone => format!("the portal left the bus after {took} ms"),
            Event::Closed => {
                request.call_method("Close", &())?;
                format!("closed after {took} ms")
            }
        })
    }
}
