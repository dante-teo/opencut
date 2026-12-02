use rustix::fs::{CWD, RenameFlags, renameat_with};
use rustix::io::Errno;
use serde_json::json;
use std::{env, error::Error, fs, io, path::Path, path::PathBuf, process};

const SKILL: &str = "video-editor";
const REPOSITORY: &str = "https://github.com/dante-teo/opencut/blob/main/";

fn bundled_skill() -> io::Result<PathBuf> {
    let exe = env::current_exe()?;
    for directory in ["../skills/video-editor", "../../../skills/video-editor"] {
        let path = exe.with_file_name(directory);
        if path.join("SKILL.md").is_file() {
            return Ok(path);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "OpenCut's bundled video-editor skill is missing. Reinstall or rebuild OpenCut.",
    ))
}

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

fn copy_skill(source: &Path, target: &Path, depth: usize) -> io::Result<()> {
    fs::create_dir(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let source = entry.path();
        let target = target.join(entry.file_name());
        if kind.is_dir() {
            copy_skill(&source, &target, depth + 1)?;
        } else if kind.is_file() {
            if source
                .extension()
                .is_some_and(|extension| extension == "md")
            {
                // Keep internal references relative and point links that leave the skill at OpenCut.
                let prefix = "../".repeat(depth + 2);
                let mut markdown = fs::read_to_string(&source)?;
                for folder in ["docs", "examples"] {
                    markdown = markdown.replace(
                        &format!("]({prefix}{folder}/"),
                        &format!("]({REPOSITORY}{folder}/"),
                    );
                }
                fs::write(target, markdown)?;
            } else {
                fs::copy(source, target)?;
            }
        } else {
            return Err(io::Error::other(format!(
                "Unexpected entry in the bundled skill at '{}'.",
                source.display()
            )));
        }
    }
    Ok(())
}

fn matches_bundle(bundle: &Path, installed: &Path) -> io::Result<bool> {
    let installed_kind = match fs::symlink_metadata(installed) {
        Ok(metadata) => metadata.file_type(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    if bundle.is_file() {
        return Ok(installed_kind.is_file() && fs::read(installed)? == fs::read(bundle)?);
    }
    if !installed_kind.is_dir() {
        return Ok(false);
    }
    for entry in fs::read_dir(bundle)? {
        let entry = entry?;
        if !matches_bundle(&entry.path(), &installed.join(entry.file_name()))? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn install(source: &Path, project: &Path) -> io::Result<(&'static str, PathBuf)> {
    let agents = project.join(".agents");
    let skills = agents.join("skills");
    ensure_directory(&agents)?;
    ensure_directory(&skills)?;
    let target = skills.join(SKILL);

    let staging = tempfile::Builder::new()
        .prefix(".opencut-skill-")
        .tempdir_in(&skills)?;
    let bundle = staging.path().join(SKILL);
    copy_skill(source, &bundle, 0)?;
    match renameat_with(CWD, &bundle, CWD, &target, RenameFlags::NOREPLACE) {
        Ok(()) => Ok(("installed", target)),
        Err(Errno::EXIST | Errno::NOTEMPTY) if matches_bundle(&bundle, &target)? => {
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
    let (status, path) = install(&bundled_skill()?, &env::current_dir()?)?;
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
