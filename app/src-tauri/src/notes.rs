//! Notes workspace commands over `cascade_notes`: an Markdown vault of Markdown files. The
//! default vault lives in the Cascade workspace and is encrypted at rest; a folder the user picks (an
//! existing Obsidian vault) stays plain Markdown so other editors keep reading it.

use crate::workspace::workspace;
use cascade_notes::{Backlinks, Graph, Hit, NoteMeta, Vault};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static OPEN: Mutex<Option<Vault>> = Mutex::new(None);

fn text(e: anyhow::Error) -> String {
    format!("{e:#}")
}

fn default_root() -> Result<PathBuf, String> {
    Ok(workspace()?.join("notes"))
}

/// Runs `f` on the vault at `root` (the default vault when `None`), opening it when needed.
fn with<T>(root: Option<String>, f: impl FnOnce(&Vault) -> anyhow::Result<T>) -> Result<T, String> {
    let root = match root.filter(|r| !r.trim().is_empty()) {
        Some(r) => PathBuf::from(r),
        None => {
            let root = default_root()?;
            std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
            extras::vault::at_rest::protect(&root);
            root
        }
    };
    let mut guard = OPEN.lock().unwrap_or_else(|e| e.into_inner());
    let same = guard.as_ref().is_some_and(|v| v.root() == root.canonicalize().unwrap_or_else(|_| root.clone()));
    if !same {
        *guard = Some(Vault::open(&root).map_err(text)?);
    }
    f(guard.as_ref().expect("vault was just opened")).map_err(text)
}

#[derive(Serialize)]
pub struct Opened {
    root: String,
    default: bool,
    encrypted: bool,
    notes: Vec<NoteMeta>,
}

pub fn notes_open(vault: Option<String>) -> Result<Opened, String> {
    let default = default_root()?;
    let is_default = vault.as_deref().is_none_or(|v| v.trim().is_empty() || Path::new(v) == default);
    with(vault, |v| {
        Ok(Opened {
            root: v.root().display().to_string(),
            default: is_default,
            encrypted: is_default && extras::vault::at_rest::unlocked(),
            notes: v.list()?,
        })
    })
}

pub fn notes_list(vault: Option<String>) -> Result<Vec<NoteMeta>, String> {
    with(vault, |v| v.list())
}

pub fn notes_read(vault: Option<String>, path: String) -> Result<String, String> {
    with(vault, |v| v.read(&path))
}

pub fn notes_write(vault: Option<String>, path: String, text: String) -> Result<(), String> {
    with(vault, |v| v.write(&path, &text))
}

pub fn notes_create(
    vault: Option<String>,
    folder: String,
    name: String,
    text: Option<String>,
) -> Result<String, String> {
    with(vault, |v| v.create(&folder, &name, text.as_deref().unwrap_or("")))
}

pub fn notes_rename(vault: Option<String>, from: String, to: String) -> Result<usize, String> {
    with(vault, |v| v.rename(&from, &to))
}

pub fn notes_delete(vault: Option<String>, path: String) -> Result<(), String> {
    with(vault, |v| v.delete(&path))
}

pub fn notes_mkdir(vault: Option<String>, path: String) -> Result<(), String> {
    with(vault, |v| v.mkdir(&path))
}

pub fn notes_backlinks(vault: Option<String>, path: String) -> Result<Backlinks, String> {
    with(vault, |v| v.backlinks(&path))
}

pub fn notes_graph(vault: Option<String>) -> Result<Graph, String> {
    with(vault, |v| v.graph())
}

pub fn notes_search(vault: Option<String>, query: String, limit: Option<usize>) -> Result<Vec<Hit>, String> {
    with(vault, |v| v.search(&query, limit.unwrap_or(50)))
}

pub fn notes_tags(vault: Option<String>) -> Result<Vec<(String, usize)>, String> {
    with(vault, |v| v.tags())
}

pub fn notes_resolve(vault: Option<String>, target: String) -> Result<Option<String>, String> {
    with(vault, |v| v.resolve_link(&target))
}

pub fn notes_daily(vault: Option<String>, date: Option<String>) -> Result<String, String> {
    let day = match date {
        Some(d) => chrono::NaiveDate::parse_from_str(&d, "%Y-%m-%d").map_err(|e| e.to_string())?,
        None => chrono::Local::now().date_naive(),
    };
    with(vault, |v| v.daily(day))
}

/// The notes most relevant to a question, for the assistant's prompt.
pub fn notes_context(vault: Option<String>, question: String, budget: Option<usize>) -> Result<String, String> {
    with(vault, |v| v.context_for(&question, budget.unwrap_or(12_000)))
}

/// This module's commands, by the names the frontend calls.
pub(crate) fn lwlaf_commands(builder: lwlaf::Builder) -> lwlaf::Builder {
    use lwlaf::host;
    let builder = builder
        .command("notes_open", |args, _app| host::reply(notes_open(host::arg::<Option<String>>(&args, "vault")?)));
    let builder = builder
        .command("notes_list", |args, _app| host::reply(notes_list(host::arg::<Option<String>>(&args, "vault")?)));
    let builder = builder.command("notes_read", |args, _app| {
        host::reply(notes_read(host::arg::<Option<String>>(&args, "vault")?, host::arg::<String>(&args, "path")?))
    });
    let builder = builder.command("notes_write", |args, _app| {
        host::reply(notes_write(
            host::arg::<Option<String>>(&args, "vault")?,
            host::arg::<String>(&args, "path")?,
            host::arg::<String>(&args, "text")?,
        ))
    });
    let builder = builder.command("notes_create", |args, _app| {
        host::reply(notes_create(
            host::arg::<Option<String>>(&args, "vault")?,
            host::arg::<String>(&args, "folder")?,
            host::arg::<String>(&args, "name")?,
            host::arg::<Option<String>>(&args, "text")?,
        ))
    });
    let builder = builder.command("notes_rename", |args, _app| {
        host::reply(notes_rename(
            host::arg::<Option<String>>(&args, "vault")?,
            host::arg::<String>(&args, "from")?,
            host::arg::<String>(&args, "to")?,
        ))
    });
    let builder = builder.command("notes_delete", |args, _app| {
        host::reply(notes_delete(host::arg::<Option<String>>(&args, "vault")?, host::arg::<String>(&args, "path")?))
    });
    let builder = builder.command("notes_mkdir", |args, _app| {
        host::reply(notes_mkdir(host::arg::<Option<String>>(&args, "vault")?, host::arg::<String>(&args, "path")?))
    });
    let builder = builder.command("notes_backlinks", |args, _app| {
        host::reply(notes_backlinks(host::arg::<Option<String>>(&args, "vault")?, host::arg::<String>(&args, "path")?))
    });
    let builder = builder
        .command("notes_graph", |args, _app| host::reply(notes_graph(host::arg::<Option<String>>(&args, "vault")?)));
    let builder = builder.command("notes_search", |args, _app| {
        host::reply(notes_search(
            host::arg::<Option<String>>(&args, "vault")?,
            host::arg::<String>(&args, "query")?,
            host::arg::<Option<usize>>(&args, "limit")?,
        ))
    });
    let builder = builder
        .command("notes_tags", |args, _app| host::reply(notes_tags(host::arg::<Option<String>>(&args, "vault")?)));
    let builder = builder.command("notes_resolve", |args, _app| {
        host::reply(notes_resolve(host::arg::<Option<String>>(&args, "vault")?, host::arg::<String>(&args, "target")?))
    });
    let builder = builder.command("notes_daily", |args, _app| {
        host::reply(notes_daily(
            host::arg::<Option<String>>(&args, "vault")?,
            host::arg::<Option<String>>(&args, "date")?,
        ))
    });

    builder.command("notes_context", |args, _app| {
        host::reply(notes_context(
            host::arg::<Option<String>>(&args, "vault")?,
            host::arg::<String>(&args, "question")?,
            host::arg::<Option<usize>>(&args, "budget")?,
        ))
    })
}
