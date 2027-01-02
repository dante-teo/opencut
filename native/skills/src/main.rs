#[path = "../../application_version.rs"]
mod release;

use rustix::fs::{CWD, RenameFlags, renameat_with};
use rustix::io::Errno;
use serde_json::json;
use std::{
    collections::BTreeMap,
    env,
    error::Error,
    ffi::OsStr,
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process,
};

const SKILL: &str = "video-editor";
const ENTRY_POINT: &str = "SKILL.md";
const SKILL_CONTENT: &str = include_str!("../../../skills/video-editor/SKILL.md");

fn guide_section(document: &str, title: &str) -> io::Result<String> {
    let heading = format!("\n## {title}\n");
    let (_, body) = document.split_once(&heading).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("Missing guide: {title}"),
        )
    })?;
    let section = body.split("\n## ").next().unwrap_or_default();
    Ok(format!("# {title}\n\n{}\n", section.trim()))
}

fn read_reference(reference: &OsStr) -> io::Result<(PathBuf, String)> {
    let guides: BTreeMap<&str, (&str, &str)> =
        serde_json::from_str(include_str!("../../../apps/cli/src/skill-references.json"))?;
    let &(filename, title) = reference
        .to_str()
        .and_then(|path| path.strip_prefix("references/"))
        .and_then(|name| guides.get(name))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "'{}' is not a bundled skill reference. Run opencut skills show --help.",
                    reference.to_string_lossy()
                ),
            )
        })?;
    let exe = env::current_exe()?;
    for directory in ["../docs", "../../../docs"] {
        let path = exe.with_file_name(directory).join(filename);
        if path.is_file() {
            let path = path.canonicalize()?;
            let content = fs::read_to_string(&path)?;
            return Ok((path, guide_section(&content, title)?));
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!("OpenCut's bundled {filename} is missing. Reinstall or rebuild OpenCut."),
    ))
}

fn show_skill(reference: Option<&OsStr>, json_output: bool) -> io::Result<()> {
    let (path, content) = match reference {
        Some(reference) => read_reference(reference)?,
        None => (PathBuf::from(ENTRY_POINT), SKILL_CONTENT.to_owned()),
    };
    let mut output = io::stdout().lock();
    if json_output {
        writeln!(
            output,
            "{}",
            json!({"ok": true, "name": SKILL, "path": path.display().to_string(), "content": content})
        )
    } else {
        output.write_all(content.as_bytes())
    }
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
        println!("{}", release::version()?);
        return Ok(());
    }
    let (json_output, args) = match args.split_last() {
        Some((flag, args)) if flag == "--json" => (true, args),
        _ => (false, args.as_slice()),
    };
    match args {
        [] => {}
        [command] if command == "show" => return show_skill(None, json_output).map_err(Into::into),
        [command, option, reference] if command == "show" && option == "--reference" => {
            return show_skill(Some(reference), json_output).map_err(Into::into);
        }
        _ => return Err("Run opencut skills --help for usage.".into()),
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
