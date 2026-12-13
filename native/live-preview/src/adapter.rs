use crate::model::{PROTOCOL, Settings, Timeline};
use serde::{Deserialize, Serialize};
use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::{Duration, timeout},
};

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Op {
    Evaluate,
    Resolve,
    Frame,
    Window,
    Full,
    Cancel,
    Release,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub protocol: u8,
    pub request_id: u64,
    pub generation: u64,
    pub op: Op,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub pictures: Vec<Picture>,
    pub start: u64,
    pub end: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub protocol: u8,
    pub request_id: u64,
    pub generation: u64,
    #[serde(flatten)]
    pub event: Event,
}

#[derive(Deserialize)]
#[serde(tag = "event", rename_all = "lowercase")]
pub enum Event {
    Input {
        path: PathBuf,
        identity: Option<String>,
    },
    Done {
        result: Option<Output>,
    },
    Error {
        cancelled: bool,
        message: String,
    },
}

#[derive(Serialize)]
pub struct Picture {
    pub path: PathBuf,
    pub frames: u64,
}

#[derive(Clone, Deserialize)]
pub struct Section {
    pub start: u64,
    pub end: u64,
    pub picture: String,
    pub key: String,
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Output {
    Resolved {
        timeline: Timeline,
        revision: String,
        #[serde(default)]
        sections: Vec<Section>,
        #[serde(default)]
        parallel: bool,
        #[serde(default, rename = "canJoin")]
        can_join: bool,
    },
    Declared {
        timeline: Timeline,
        empty: bool,
    },
    Media(Settings),
}

#[derive(Clone)]
pub struct Launch {
    pub node: PathBuf,
    pub script: PathBuf,
    pub settings: String,
    pub directory: PathBuf,
}

pub struct Adapter {
    child: Child,
    input: Option<ChildStdin>,
    lines: Lines<BufReader<ChildStdout>>,
    pid: u32,
}

impl Adapter {
    pub fn start(launch: &Launch) -> io::Result<Self> {
        let runtime = launch.directory.join("adapter");
        std::fs::create_dir_all(&runtime)?;
        let mut child = Command::new(&launch.node)
            .arg(&launch.script)
            .arg(&launch.settings)
            .arg(&launch.directory)
            .env("TMPDIR", runtime)
            .env(
                "OPENCUT_LIVE_SOURCE_BYTES",
                (3_u64 * 1024_u64.pow(3)).to_string(),
            )
            .env(
                "OPENCUT_LIVE_RENDER_BYTES",
                (2_u64 * 1024_u64.pow(3)).to_string(),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?;
        let input = child.stdin.take().expect("piped adapter stdin");
        let output = child.stdout.take().expect("piped adapter stdout");
        Ok(Self {
            pid: child.id().expect("started adapter"),
            child,
            input: Some(input),
            lines: BufReader::new(output).lines(),
        })
    }

    pub async fn send(&mut self, request: &Request) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(request).map_err(io::Error::other)?;
        bytes.push(b'\n');
        let stdin = self.input.as_mut().ok_or(io::ErrorKind::BrokenPipe)?;
        stdin.write_all(&bytes).await
    }

    pub async fn receive(&mut self) -> io::Result<Reply> {
        let line = self
            .lines
            .next_line()
            .await?
            .ok_or(io::ErrorKind::UnexpectedEof)?;
        let reply: Reply = serde_json::from_str(&line).map_err(io::Error::other)?;
        if reply.protocol != PROTOCOL {
            return Err(io::Error::other("Unsupported preview adapter protocol."));
        }
        Ok(reply)
    }

    pub async fn stop(mut self) {
        drop(self.input.take());
        if timeout(Duration::from_secs(4), self.child.wait())
            .await
            .is_err()
        {
            // The adapter has its own group. Native jobs also receive owner-pipe EOF.
            unsafe { libc::killpg(self.pid as libc::pid_t, libc::SIGKILL) };
            let _ = self.child.wait().await;
        }
    }
}

pub fn output_path(directory: &Path, request: u64, extension: &str) -> PathBuf {
    directory.join(format!("media-{request}.{extension}"))
}
