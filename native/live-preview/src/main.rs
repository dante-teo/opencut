mod adapter;
mod clip_decode;
mod clip_preview_cache;
mod http;
mod model;
mod revision_diff;
mod session;
mod thumbnail;
mod waveform;

use adapter::Launch;
use serde::Deserialize;
use session::{Service, Session, opaque_id};
use std::{
    collections::HashMap,
    env,
    error::Error,
    fs,
    io::{self, Read},
    net::Ipv4Addr,
    path::PathBuf,
    sync::Arc,
};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
    sync::{Semaphore, oneshot},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    file: PathBuf,
    watch_files: Vec<PathBuf>,
    values: Flags,
}

#[derive(Deserialize)]
struct Flags {
    #[serde(rename = "no-open", default)]
    no_open: bool,
    #[serde(default)]
    json: bool,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args.as_slice() == ["--version"] {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../../package.json"))?;
        println!(
            "{}",
            manifest["version"].as_str().ok_or("Missing version.")?
        );
        return Ok(());
    }
    let [node, script, settings] = args.as_slice() else {
        return Err(
            "Start the service with opencut preview <definition.video.ts> --watch --ui.".into(),
        );
    };
    let settings = settings
        .to_str()
        .ok_or("Invalid Live Preview settings.")?
        .to_string();
    let config: Config = serde_json::from_str(&settings)?;
    let web_directory = env::current_exe()?.with_file_name("live-web");
    let files = [
        ("index.html", "text/html; charset=utf-8"),
        ("style.css", "text/css; charset=utf-8"),
        ("opencut-icon.png", "image/png"),
        ("app.js", "text/javascript; charset=utf-8"),
        ("protocol.js", "text/javascript; charset=utf-8"),
        ("timeline.js", "text/javascript; charset=utf-8"),
        ("timeline-layout.js", "text/javascript; charset=utf-8"),
        ("timeline-media.js", "text/javascript; charset=utf-8"),
        ("timeline-motion.js", "text/javascript; charset=utf-8"),
        ("timeline-effects.js", "text/javascript; charset=utf-8"),
    ]
    .into_iter()
    .map(|(name, mime)| {
        let path = web_directory.join(name);
        fs::read(&path)
            .map(|body| (name, (mime, body)))
            .map_err(|error| {
                io::Error::new(
                    error.kind(),
                    format!("Cannot read {}: {error}", path.display()),
                )
            })
    })
    .collect::<io::Result<HashMap<_, _>>>()?;

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
    let host = listener.local_addr()?.to_string();
    let origin = format!("http://{host}");
    let token = opaque_id()?;
    let url = format!("{origin}/{token}/");
    let directory = tempfile::Builder::new().prefix("opencut-live-").tempdir()?;
    let launch = Launch {
        node: node.into(),
        script: script.into(),
        settings,
        directory: directory.path().into(),
    };
    let Service {
        updates,
        resources,
        admission,
        controls,
        shutdown,
        mut task,
    } = Session::start(
        launch,
        [vec![config.file], config.watch_files].concat(),
        opaque_id()?,
    )?;
    let clip_decodes = clip_decode::ClipDecodes::new(admission);
    let web = http::Web {
        host,
        origin,
        files: Arc::new(files),
        updates,
        controls,
        resources,
        streams: Arc::new(Semaphore::new(32)),
        clip_previews: Default::default(),
        clip_decodes: clip_decodes.clone(),
    };
    let service = http::router(web, &token);
    let mut on_term = signal(SignalKind::terminate())?;
    let mut on_int = signal(SignalKind::interrupt())?;
    let (owner_closed, owner) = oneshot::channel();
    // A separate thread avoids blocking Tokio shutdown if SIGTERM arrives while
    // the Node owner still holds its end of the pipe open.
    std::thread::Builder::new()
        .name("opencut-preview-owner".into())
        .spawn(move || {
            let _ = io::stdin().read(&mut [0]);
            let _ = owner_closed.send(());
        })?;

    if config.values.json {
        println!(
            "{}",
            serde_json::json!({
                "event": "live-preview-started",
                "url": url,
                "statusUrl": format!("{url}status"),
            })
        );
    } else {
        println!("OpenCut Live Preview: {url}");
    }
    if !config.values.no_open {
        #[cfg(target_os = "macos")]
        let opener = "/usr/bin/open";
        #[cfg(not(target_os = "macos"))]
        let opener = "xdg-open";
        match tokio::process::Command::new(opener).arg(&url).spawn() {
            Ok(mut child) => {
                tokio::spawn(async move {
                    let _ = child.wait().await;
                });
            }
            Err(error) => eprintln!("Open the printed URL in a browser ({error})."),
        }
    }
    let server = axum::serve(listener, service);
    let (actor_result, web_result) = tokio::select! {
        _ = owner => (None, Ok(())),
        _ = on_term.recv() => (None, Ok(())),
        _ = on_int.recv() => (None, Ok(())),
        result = &mut task => (Some(result), Ok(())),
        result = server => (None, result),
    };
    clip_decodes.stop().await;
    let _ = shutdown.send(());
    match actor_result {
        Some(result) => result?,
        None => task.await?,
    }
    directory.close()?;
    web_result?;
    Ok(())
}
