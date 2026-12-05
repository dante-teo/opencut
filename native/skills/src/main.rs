use rustix::fs::{CWD, RenameFlags, renameat_with};
use rustix::io::Errno;
use serde_json::json;
use std::{env, error::Error, fs, io, path::Path, path::PathBuf, process};

const SKILL: &str = "video-editor";
const ENTRY_POINT: &str = "SKILL.md";
const SKILL_CONTENT: &str = r#"---
name: video-editor
description: Edit, preview, and render OpenCut .video.ts projects.
---

Run `opencut --help` for available commands. See the [definition reference](https://github.com/dante-teo/opencut/blob/main/docs/VIDEO_DEFINITIONS.md) and [opening-card example](https://github.com/dante-teo/opencut/blob/main/examples/video/opening-card.video.ts).

Use `opencut render plan --json` for picture-clock trim evidence and `opencut verify export --json` for frame, audio, and visual checks. Read `status` when verification exits 1 and open the paired images for `review-required`. See the [CLI verification reference](https://github.com/dante-teo/opencut/blob/main/docs/CLI.md#post-export-verification).
"#;

fn ensure_directory(path: &Path) -> io::Result<()> {
    match fs::create_dir(path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            if fs::symlink_metadata(path)?.is_dir() {
                return Ok(());
            }
            Err(io::Error::other(format!(
                "'{}' must be a directory inside the project.",
                path.display()
            )))
        }
        result => result,
    }
}

fn matches_installation(target: &Path) -> io::Result<bool> {
    if !fs::symlink_metadata(target)?.is_dir() {
        return Ok(false);
    }
    let entry = target.join(ENTRY_POINT);
    let metadata = match fs::symlink_metadata(&entry) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    Ok(metadata.is_file() && fs::read(entry)? == SKILL_CONTENT.as_bytes())
}

fn install(project: &Path) -> io::Result<(&'static str, PathBuf)> {
    let agents = project.join(".agents");
    let skills = agents.join("skills");
    ensure_directory(&agents)?;
    ensure_directory(&skills)?;
    let target = skills.join(SKILL);

    let staging = tempfile::Builder::new()
        .prefix(".opencut-skill-")
        .tempdir_in(&skills)?;
    let bundle = staging.path().join(SKILL);
    fs::create_dir(&bundle)?;
    fs::write(bundle.join(ENTRY_POINT), SKILL_CONTENT)?;
    match renameat_with(CWD, &bundle, CWD, &target, RenameFlags::NOREPLACE) {
        Ok(()) => Ok(("installed", target)),
        Err(Errno::EXIST | Errno::NOTEMPTY) if matches_installation(&target)? => {
            Ok(("already-installed", target))
        }
        Err(Errno::EXIST | Errno::NOTEMPTY) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "A different skill already exists at '{}'. Move it aside before installing the bundled version.",
                target.display()
            ),
        )),
        Err(error) => Err(error.into()),
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    if args == ["--version"] {
        let manifest: serde_json::Value =
            serde_json::from_str(include_str!("../../../package.json"))?;
        println!(
            "{}",
            manifest["version"].as_str().ok_or("Missing version.")?
        );
        return Ok(());
    }
    let json_output = args == ["--json"];
    if !args.is_empty() && !json_output {
        return Err("Run opencut skills install to install the bundled skill.".into());
    }
    let (status, path) = install(&env::current_dir()?)?;
    if json_output {
        println!(
            "{}",
            json!({"ok": true, "status": status, "path": path.display().to_string()})
        );
    } else if status == "installed" {
        println!("Installed the OpenCut agent skill at {}.", path.display());
    } else {
        println!(
            "The OpenCut agent skill is already installed at {}.",
            path.display()
        );
    }
    Ok(())
}

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        process::exit(1);
    }
}
