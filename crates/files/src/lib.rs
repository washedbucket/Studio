//! Cascade Studio's file chooser, its Rust side: places, folder listings, and reads and writes of the files the
//! person picks. Every app opens and saves through it.

use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
#[cfg(windows)]
use std::path::Path;
use std::path::PathBuf;
use std::time::UNIX_EPOCH;

/// The folder Cascade Studio keeps projects, notes and models in: `CASCADE_WORKSPACE`, else Cascade's data folder.
pub fn workspace() -> Result<PathBuf, String> {
    let path = std::env::var_os("CASCADE_WORKSPACE").map(PathBuf::from).unwrap_or_else(extras::fs::root);
    extras::fs::canonical_workspace(&path).map_err(|e| format!("{e:#}"))
}

/// Largest file the editors load into memory in one read.
const MAX_READ: u64 = 2 << 30;

#[derive(Serialize)]
pub struct Place {
    pub name: String,
    pub path: String,
    pub icon: &'static str,
}

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub size: u64,
    /// Seconds since the Unix epoch.
    pub modified: u64,
    pub hidden: bool,
}

#[derive(Serialize)]
pub struct Listing {
    pub path: String,
    pub parent: Option<String>,
    pub entries: Vec<Entry>,
}

pub fn checked(path: &str) -> Result<PathBuf> {
    ensure!(!path.trim().is_empty() && path.len() < 4096 && !path.contains('\0'), "the path is not valid");
    Ok(PathBuf::from(path))
}

fn home() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

pub fn home_dir() -> String {
    home().display().to_string()
}

/// Cascade's own project folder: everything saved in it is encrypted at rest.
pub fn projects() -> Option<PathBuf> {
    let dir = workspace().ok()?.join("projects");
    std::fs::create_dir_all(&dir).ok()?;
    extras::vault::at_rest::protect(&dir);
    Some(dir)
}

pub fn places() -> Vec<Place> {
    let home = home();
    let mut out = vec![Place { name: "Home".into(), path: home.display().to_string(), icon: "home" }];
    if let Some(dir) = projects() {
        out.push(Place { name: "Cascade Projects".into(), path: dir.display().to_string(), icon: "lock" });
    }
    for (name, icon) in [
        ("Desktop", "desktop"),
        ("Documents", "doc"),
        ("Downloads", "download"),
        ("Pictures", "image"),
        ("Movies", "film"),
        ("Videos", "film"),
        ("Music", "music"),
    ] {
        let p = home.join(name);
        if p.is_dir() {
            out.push(Place { name: name.into(), path: p.display().to_string(), icon });
        }
    }
    #[cfg(windows)]
    for letter in b'C'..=b'Z' {
        let root = format!("{}:\\", letter as char);
        if Path::new(&root).is_dir() {
            out.push(Place { name: format!("{}:", letter as char), path: root, icon: "drive" });
        }
    }
    #[cfg(not(windows))]
    {
        out.push(Place { name: "Computer".into(), path: "/".into(), icon: "drive" });
        for base in ["/Volumes", "/media", "/run/media"] {
            if let Ok(dir) = std::fs::read_dir(base) {
                for e in dir.flatten() {
                    if e.path().is_dir() {
                        out.push(Place {
                            name: e.file_name().to_string_lossy().into(),
                            path: e.path().display().to_string(),
                            icon: "drive",
                        });
                    }
                }
            }
        }
    }
    out
}

pub fn list(path: &str) -> Result<Listing> {
    let dir = checked(path)?;
    let read = std::fs::read_dir(&dir).with_context(|| format!("cannot open {}", dir.display()))?;
    let mut entries = Vec::new();
    for e in read.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        let Ok(meta) = std::fs::metadata(e.path()) else { continue };
        let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_secs());
        entries.push(Entry {
            hidden: name.starts_with('.'),
            path: e.path().display().to_string(),
            dir: meta.is_dir(),
            size: meta.len(),
            modified,
            name,
        });
        if entries.len() >= 20_000 {
            break;
        }
    }
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(Listing { path: dir.display().to_string(), parent: dir.parent().map(|p| p.display().to_string()), entries })
}

pub fn read(path: &str) -> Result<Vec<u8>> {
    let p = checked(path)?;
    let meta = std::fs::metadata(&p).with_context(|| format!("cannot read {}", p.display()))?;
    ensure!(meta.is_file(), "{} is not a file", p.display());
    ensure!(meta.len() <= MAX_READ, "{} is larger than 2 GB", p.display());
    let bytes = std::fs::read(&p).with_context(|| format!("cannot read {}", p.display()))?;
    extras::vault::at_rest::decrypt(bytes).with_context(|| format!("cannot open {}", p.display()))
}

/// Write through a temporary sibling so a crash never leaves half a file.
pub fn write(path: &str, data: &[u8]) -> Result<()> {
    let p = checked(path)?;
    let parent = p.parent().context("the file needs a folder")?;
    ensure!(parent.is_dir(), "the folder {} does not exist", parent.display());
    if extras::vault::at_rest::is_protected(&p) {
        return extras::vault::at_rest::write(&p, data);
    }
    let tmp = p.with_extension(format!("{}.part", p.extension().and_then(|e| e.to_str()).unwrap_or("tmp")));
    std::fs::write(&tmp, data).with_context(|| format!("cannot write {}", p.display()))?;
    std::fs::rename(&tmp, &p).with_context(|| format!("cannot write {}", p.display()))
}

pub fn mkdir(path: &str) -> Result<()> {
    let p = checked(path)?;
    if p.exists() {
        bail!("{} already exists", p.display());
    }
    std::fs::create_dir(&p).with_context(|| format!("cannot create {}", p.display()))
}

pub fn rename(from: &str, to: &str) -> Result<()> {
    let (a, b) = (checked(from)?, checked(to)?);
    ensure!(!b.exists(), "{} already exists", b.display());
    std::fs::rename(&a, &b).with_context(|| format!("cannot rename {}", a.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_list_read_roundtrip() {
        let dir = std::env::temp_dir().join(format!("cascade-studio-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let d = dir.display().to_string();
        mkdir(&format!("{d}/Sub")).unwrap();
        write(&format!("{d}/b.txt"), b"hello").unwrap();
        let l = list(&d).unwrap();
        assert_eq!(l.entries[0].name, "Sub");
        assert!(l.entries[0].dir);
        assert_eq!(l.entries[1].size, 5);
        assert_eq!(read(&format!("{d}/b.txt")).unwrap(), b"hello");
        rename(&format!("{d}/b.txt"), &format!("{d}/c.txt")).unwrap();
        assert!(read(&format!("{d}/b.txt")).is_err());
        assert!(mkdir(&format!("{d}/Sub")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
