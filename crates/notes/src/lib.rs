//! Notes vaults as plain files: a folder of Markdown files linked with `[[wikilinks]]`, with
//! `#tags`, backlinks (linked and unlinked mentions), a link graph, full-text search, daily notes and
//! renames that rewrite every link to the renamed note. The files stay plain Markdown, so a vault opens
//! in other editors as it is.
//!
//! Paths given to a vault are relative to its root and may not leave it.

use anyhow::{Context, Result, bail, ensure};
use chrono::{DateTime, NaiveDate, Utc};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};

const MAX_NOTE_BYTES: u64 = 16 << 20;
const TRASH: &str = ".trash";

pub struct Vault {
    root: PathBuf,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct NoteMeta {
    pub path: String,
    pub title: String,
    pub modified: Option<DateTime<Utc>>,
    pub bytes: u64,
    pub tags: Vec<String>,
    pub links: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct Parsed {
    pub title: Option<String>,
    pub links: Vec<String>,
    pub tags: Vec<String>,
    pub headings: Vec<(u8, String)>,
    pub tasks_open: usize,
    pub tasks_done: usize,
    pub words: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Mention {
    pub path: String,
    pub title: String,
    pub line: usize,
    pub context: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Backlinks {
    pub linked: Vec<Mention>,
    pub unlinked: Vec<Mention>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GraphNode {
    pub id: String,
    pub title: String,
    pub tags: Vec<String>,
    pub degree: usize,
    /// A link target with no note yet (drawn greyed out).
    pub missing: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Graph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Hit {
    pub path: String,
    pub title: String,
    pub score: f32,
    pub snippet: String,
}

/// Parses wikilinks, tags (inline and front matter), headings and task boxes, skipping code.
pub fn parse(text: &str) -> Parsed {
    let mut out = Parsed::default();
    let mut links = BTreeSet::new();
    let mut tags = BTreeSet::new();
    let mut in_code = false;
    let mut lines = text.lines().peekable();
    // YAML front matter: `tags: [a, b]`, `tags: a b` or a `- a` list.
    if text.starts_with("---") {
        lines.next();
        let mut in_tags = false;
        for line in lines.by_ref() {
            if line.trim() == "---" {
                break;
            }
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("tags:").or_else(|| trimmed.strip_prefix("tag:")) {
                in_tags = rest.trim().is_empty();
                for tag in rest.trim().trim_matches(|c| c == '[' || c == ']').split([',', ' ']) {
                    let tag = tag.trim().trim_matches(|c| c == '"' || c == '\'' || c == '#');
                    if !tag.is_empty() {
                        tags.insert(tag.to_string());
                    }
                }
            } else if in_tags && trimmed.starts_with("- ") {
                let tag = trimmed[2..].trim().trim_matches(|c| c == '"' || c == '\'' || c == '#');
                if !tag.is_empty() {
                    tags.insert(tag.to_string());
                }
            } else if let Some(title) = trimmed.strip_prefix("title:") {
                in_tags = false;
                let title = title.trim().trim_matches(|c| c == '"' || c == '\'');
                if !title.is_empty() {
                    out.title = Some(title.to_string());
                }
            } else {
                in_tags = false;
            }
        }
    }
    for line in lines {
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        out.words += line.split_whitespace().count();
        if let Some(rest) = trimmed.strip_prefix('#') {
            let level = 1 + rest.chars().take_while(|c| *c == '#').count();
            let body = rest.trim_start_matches('#');
            if level <= 6 && body.starts_with(' ') {
                let heading = body.trim().to_string();
                if level == 1 && out.title.is_none() {
                    out.title = Some(heading.clone());
                }
                out.headings.push((level as u8, heading));
                continue;
            }
        }
        let task = trimmed.trim_start_matches(['-', '*', '+']).trim_start();
        if trimmed.len() > task.len() || trimmed.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            if task.starts_with("[ ]") {
                out.tasks_open += 1;
            } else if task.starts_with("[x]") || task.starts_with("[X]") {
                out.tasks_done += 1;
            }
        }
        let clean = strip_inline_code(line);
        let mut rest = clean.as_str();
        while let Some(start) = rest.find("[[") {
            let after = &rest[start + 2..];
            let Some(end) = after.find("]]") else { break };
            let target = link_target(&after[..end]);
            if !target.is_empty() {
                links.insert(target);
            }
            rest = &after[end + 2..];
        }
        for tag in inline_tags(&clean) {
            tags.insert(tag);
        }
    }
    out.links = links.into_iter().collect();
    out.tags = tags.into_iter().collect();
    out
}

fn strip_inline_code(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut code = false;
    for c in line.chars() {
        if c == '`' {
            code = !code;
            continue;
        }
        if !code {
            out.push(c);
        }
    }
    out
}

/// `Note#Heading|alias` and `Folder/Note.md` both link to the note named `Note`.
fn link_target(inner: &str) -> String {
    let inner = inner.split('|').next().unwrap_or("");
    let inner = inner.split('#').next().unwrap_or("");
    let inner = inner.split('^').next().unwrap_or("");
    inner.trim().trim_end_matches(".md").to_string()
}

fn inline_tags(line: &str) -> Vec<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut out = Vec::new();
    for (i, c) in chars.iter().enumerate() {
        if *c != '#' || (i > 0 && !chars[i - 1].is_whitespace() && chars[i - 1] != '(') {
            continue;
        }
        let tag: String =
            chars[i + 1..].iter().take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '/')).collect();
        // A heading marker or a number like #1 is not a tag.
        if !tag.is_empty() && !tag.chars().all(|c| c.is_ascii_digit()) {
            out.push(tag);
        }
    }
    out
}

fn stem(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.strip_suffix(".md").unwrap_or(name).to_string()
}

fn snippet(text: &str, at: usize, width: usize) -> String {
    let start = text[..at].char_indices().rev().nth(width / 2).map_or(0, |(i, _)| i);
    let end = text[at..].char_indices().nth(width).map_or(text.len(), |(i, _)| at + i);
    let mut out = text[start..end].replace('\n', " ");
    if start > 0 {
        out.insert(0, '…');
    }
    if end < text.len() {
        out.push('…');
    }
    out
}

fn words(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric()).filter(|w| w.chars().count() > 1).map(|w| w.to_lowercase()).collect()
}

impl Vault {
    pub fn open(root: &Path) -> Result<Self> {
        std::fs::create_dir_all(root).with_context(|| format!("cannot create the vault folder {}", root.display()))?;
        Ok(Self { root: root.canonicalize()? })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Resolves a vault-relative path; `..`, absolute paths and the trash are refused.
    fn resolve(&self, rel: &str) -> Result<PathBuf> {
        let rel = rel.replace('\\', "/");
        let path = Path::new(rel.trim_start_matches('/'));
        ensure!(!rel.trim().is_empty(), "a note needs a name");
        for part in path.components() {
            match part {
                Component::Normal(name) => ensure!(name != TRASH, "the trash is not a note folder"),
                _ => bail!("{rel} is outside the vault"),
            }
        }
        Ok(self.root.join(path))
    }

    fn relative(&self, path: &Path) -> String {
        path.strip_prefix(&self.root).unwrap_or(path).to_string_lossy().replace('\\', "/")
    }

    fn files(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut stack = vec![self.root.clone()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else { continue };
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with('.') {
                    continue;
                }
                match entry.file_type() {
                    Ok(t) if t.is_dir() => stack.push(path),
                    Ok(t) if t.is_file() && name.to_ascii_lowercase().ends_with(".md") => out.push(path),
                    _ => {}
                }
            }
        }
        out.sort();
        out
    }

    pub fn read(&self, rel: &str) -> Result<String> {
        let path = self.resolve(rel)?;
        let size = std::fs::metadata(&path).with_context(|| format!("{rel} does not exist"))?.len();
        ensure!(size <= MAX_NOTE_BYTES, "{rel} is larger than {} MB", MAX_NOTE_BYTES >> 20);
        Ok(String::from_utf8_lossy(&extras::vault::at_rest::read(&path)?).into_owned())
    }

    pub fn write(&self, rel: &str, text: &str) -> Result<()> {
        let path = self.resolve(rel)?;
        ensure!(path.extension().is_some_and(|e| e.eq_ignore_ascii_case("md")), "notes are .md files");
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        extras::vault::at_rest::write(&path, text.as_bytes())
    }

    /// Creates a note (with a numbered name when one exists) and returns its path.
    pub fn create(&self, folder: &str, name: &str, text: &str) -> Result<String> {
        let base = name.trim().trim_end_matches(".md");
        let base = if base.is_empty() { "Untitled" } else { base };
        let folder = folder.trim_matches('/');
        for n in 0..1000 {
            let file = if n == 0 { format!("{base}.md") } else { format!("{base} {n}.md") };
            let rel = if folder.is_empty() { file } else { format!("{folder}/{file}") };
            if !self.resolve(&rel)?.exists() {
                self.write(&rel, text)?;
                return Ok(rel);
            }
        }
        bail!("too many notes named {base}")
    }

    pub fn mkdir(&self, rel: &str) -> Result<()> {
        Ok(std::fs::create_dir_all(self.resolve(rel)?)?)
    }

    /// Moves a note to the vault's `.trash` folder.
    pub fn delete(&self, rel: &str) -> Result<()> {
        let path = self.resolve(rel)?;
        let trash = self.root.join(TRASH);
        std::fs::create_dir_all(&trash)?;
        let name = format!(
            "{}-{}",
            Utc::now().format("%Y%m%d%H%M%S"),
            path.file_name().and_then(|n| n.to_str()).unwrap_or("note.md")
        );
        std::fs::rename(&path, trash.join(name))?;
        Ok(())
    }

    /// Renames or moves a note and rewrites `[[Old]]`, `[[Old|alias]]` and `[[Old#heading]]` in every
    /// note to the new name. Returns how many notes were rewritten.
    pub fn rename(&self, from: &str, to: &str) -> Result<usize> {
        let source = self.resolve(from)?;
        let target = self.resolve(to)?;
        ensure!(source.exists(), "{from} does not exist");
        ensure!(!target.exists(), "{to} already exists");
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::rename(&source, &target)?;
        let old = stem(from);
        let new = stem(to);
        if old == new {
            return Ok(0);
        }
        let mut changed = 0;
        for file in self.files() {
            let rel = self.relative(&file);
            let text = self.read(&rel)?;
            let updated = replace_links(&text, &old, &new);
            if updated != text {
                self.write(&rel, &updated)?;
                changed += 1;
            }
        }
        Ok(changed)
    }

    pub fn list(&self) -> Result<Vec<NoteMeta>> {
        let mut out = Vec::new();
        for file in self.files() {
            let rel = self.relative(&file);
            let meta = std::fs::metadata(&file)?;
            let text = self.read(&rel).unwrap_or_default();
            let parsed = parse(&text);
            out.push(NoteMeta {
                title: parsed.title.unwrap_or_else(|| stem(&rel)),
                modified: meta.modified().ok().map(DateTime::<Utc>::from),
                bytes: meta.len(),
                tags: parsed.tags,
                links: parsed.links,
                path: rel,
            });
        }
        Ok(out)
    }

    /// Maps link names (file stems, case-insensitive) to note paths; the shortest path wins a tie, the
    /// way Obsidian resolves a bare name.
    fn resolver(notes: &[NoteMeta]) -> HashMap<String, String> {
        let mut map: HashMap<String, String> = HashMap::new();
        for note in notes {
            let key = stem(&note.path).to_lowercase();
            match map.get(&key) {
                Some(existing) if existing.len() <= note.path.len() => {}
                _ => {
                    map.insert(key, note.path.clone());
                }
            }
            map.insert(note.path.trim_end_matches(".md").to_lowercase(), note.path.clone());
        }
        map
    }

    pub fn resolve_link(&self, target: &str) -> Result<Option<String>> {
        let notes = self.list()?;
        Ok(Self::resolver(&notes).get(&link_target(target).to_lowercase()).cloned())
    }

    pub fn backlinks(&self, rel: &str) -> Result<Backlinks> {
        let notes = self.list()?;
        let resolver = Self::resolver(&notes);
        let name = stem(rel);
        let lower = name.to_lowercase();
        let mut linked = Vec::new();
        let mut unlinked = Vec::new();
        for note in &notes {
            if note.path == rel {
                continue;
            }
            let links_here = note.links.iter().any(|l| resolver.get(&l.to_lowercase()).is_some_and(|p| p == rel));
            let text = self.read(&note.path)?;
            for (index, line) in text.lines().enumerate() {
                let line_lower = line.to_lowercase();
                let has_link = line.contains("[[") && {
                    let parsed = parse(line);
                    parsed.links.iter().any(|l| resolver.get(&l.to_lowercase()).is_some_and(|p| p == rel))
                };
                let mention = Mention {
                    path: note.path.clone(),
                    title: note.title.clone(),
                    line: index + 1,
                    context: line.trim().chars().take(240).collect(),
                };
                if links_here && has_link {
                    linked.push(mention);
                } else if !has_link && lower.chars().count() > 2 && contains_word(&line_lower, &lower) {
                    unlinked.push(mention);
                }
            }
        }
        Ok(Backlinks { linked, unlinked })
    }

    pub fn graph(&self) -> Result<Graph> {
        let notes = self.list()?;
        let resolver = Self::resolver(&notes);
        let mut nodes: BTreeMap<String, GraphNode> = notes
            .iter()
            .map(|n| {
                (
                    n.path.clone(),
                    GraphNode {
                        id: n.path.clone(),
                        title: n.title.clone(),
                        tags: n.tags.clone(),
                        degree: 0,
                        missing: false,
                    },
                )
            })
            .collect();
        let mut edges = BTreeSet::new();
        for note in &notes {
            for link in &note.links {
                let to = match resolver.get(&link.to_lowercase()) {
                    Some(path) => path.clone(),
                    None => {
                        let id = format!("{link}.md");
                        nodes.entry(id.clone()).or_insert(GraphNode {
                            id: id.clone(),
                            title: link.clone(),
                            tags: vec![],
                            degree: 0,
                            missing: true,
                        });
                        id
                    }
                };
                if to != note.path {
                    edges.insert((note.path.clone(), to));
                }
            }
        }
        for (a, b) in &edges {
            if let Some(n) = nodes.get_mut(a) {
                n.degree += 1;
            }
            if let Some(n) = nodes.get_mut(b) {
                n.degree += 1;
            }
        }
        Ok(Graph { nodes: nodes.into_values().collect(), edges: edges.into_iter().collect() })
    }

    /// Ranked full-text search (BM25 over titles and bodies, titles weighted up). `tag:x` and `path:x`
    /// terms filter; quoted phrases must appear as written.
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<Hit>> {
        let mut tags = Vec::new();
        let mut paths = Vec::new();
        let mut phrases = Vec::new();
        let mut free = String::new();
        let mut rest = query.trim();
        while !rest.is_empty() {
            if let Some(after) = rest.strip_prefix('"') {
                let end = after.find('"').unwrap_or(after.len());
                phrases.push(after[..end].to_lowercase());
                rest = after.get(end + 1..).unwrap_or("").trim_start();
                continue;
            }
            let (term, tail) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
            if let Some(tag) = term.strip_prefix("tag:") {
                tags.push(tag.trim_start_matches('#').to_lowercase());
            } else if let Some(path) = term.strip_prefix("path:") {
                paths.push(path.to_lowercase());
            } else {
                free.push_str(term);
                free.push(' ');
            }
            rest = tail.trim_start();
        }
        let terms = words(&free);
        let mut docs = Vec::new();
        for note in self.list()? {
            if !tags.iter().all(|t| {
                note.tags.iter().any(|x| x.to_lowercase() == *t || x.to_lowercase().starts_with(&format!("{t}/")))
            }) {
                continue;
            }
            if !paths.iter().all(|p| note.path.to_lowercase().contains(p)) {
                continue;
            }
            let text = self.read(&note.path)?;
            let lower = text.to_lowercase();
            if !phrases.iter().all(|p| lower.contains(p)) {
                continue;
            }
            docs.push((note, text, lower));
        }
        let n = docs.len().max(1) as f32;
        let average = docs.iter().map(|d| d.2.len()).sum::<usize>() as f32 / n;
        let mut hits = Vec::new();
        for (note, text, lower) in &docs {
            let body = words(lower);
            let title = words(&note.title);
            let mut score = 0.0f32;
            for term in &terms {
                let df = docs.iter().filter(|d| d.2.contains(term.as_str())).count() as f32;
                let idf = ((n - df + 0.5) / (df + 0.5) + 1.0).ln();
                let tf = body.iter().filter(|w| w.starts_with(term.as_str())).count() as f32;
                let length = lower.len() as f32 / average.max(1.0);
                score += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * length));
                if title.iter().any(|w| w.starts_with(term.as_str())) {
                    score += 2.0 * idf;
                }
            }
            if terms.is_empty() || score > 0.0 {
                let at = terms.iter().chain(phrases.iter()).filter_map(|t| lower.find(t.as_str())).min().unwrap_or(0);
                hits.push(Hit {
                    path: note.path.clone(),
                    title: note.title.clone(),
                    score,
                    snippet: snippet(text, floor_char(text, at), 160),
                });
            }
        }
        hits.sort_by(|a, b| b.score.total_cmp(&a.score).then(a.path.cmp(&b.path)));
        hits.truncate(limit.max(1));
        Ok(hits)
    }

    /// Notes most relevant to a question, as text an assistant can read, within a character budget.
    pub fn context_for(&self, question: &str, budget: usize) -> Result<String> {
        let mut out = String::new();
        for hit in self.search(question, 8)? {
            let text = self.read(&hit.path)?;
            let room = budget.saturating_sub(out.len());
            if room < 200 {
                break;
            }
            let take: String = text.chars().take(room.saturating_sub(80)).collect();
            out.push_str(&format!("### {} ({})\n{}\n\n", hit.title, hit.path, take));
        }
        Ok(out)
    }

    /// The daily note for a date (`Daily/2026-10-09.md`), created with a heading when missing.
    pub fn daily(&self, date: NaiveDate) -> Result<String> {
        let rel = format!("Daily/{}.md", date.format("%Y-%m-%d"));
        if !self.resolve(&rel)?.exists() {
            self.write(&rel, &format!("# {}\n\n## Tasks\n- [ ] \n\n## Notes\n", date.format("%A, %d %B %Y")))?;
        }
        Ok(rel)
    }

    pub fn tags(&self) -> Result<Vec<(String, usize)>> {
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        for note in self.list()? {
            for tag in note.tags {
                *counts.entry(tag).or_default() += 1;
            }
        }
        let mut out: Vec<_> = counts.into_iter().collect();
        out.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        Ok(out)
    }
}

fn floor_char(text: &str, at: usize) -> usize {
    let mut at = at.min(text.len());
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

fn contains_word(haystack: &str, word: &str) -> bool {
    let mut from = 0;
    while let Some(i) = haystack[from..].find(word) {
        let start = from + i;
        let end = start + word.len();
        let before = haystack[..start].chars().last().is_none_or(|c| !c.is_alphanumeric());
        let after = haystack[end..].chars().next().is_none_or(|c| !c.is_alphanumeric());
        if before && after {
            return true;
        }
        from = end;
    }
    false
}

/// Rewrites links to `old` (by name, case-insensitive) to `new`, keeping headings, block ids and aliases.
pub fn replace_links(text: &str, old: &str, new: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("[[") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("]]") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let inner = &after[..end];
        let name_end = inner.find(['|', '#', '^']).unwrap_or(inner.len());
        let name = inner[..name_end].trim();
        let bare = name.trim_end_matches(".md");
        let matches = stem(bare).eq_ignore_ascii_case(old)
            && (!bare.contains('/')
                || bare.eq_ignore_ascii_case(old)
                || bare.to_lowercase().ends_with(&format!("/{}", old.to_lowercase())));
        if matches {
            out.push_str("[[");
            out.push_str(new);
            out.push_str(&inner[name_end..]);
            out.push_str("]]");
        } else {
            out.push_str("[[");
            out.push_str(inner);
            out.push_str("]]");
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_links_tags_and_tasks() {
        let text = "---\ntags: [project, idea]\n---\n# Plan\nSee [[Roadmap#Q4|the roadmap]] and [[People/Ada]].\n`[[not a link]]` #draft #1\n```\n[[code]] #code\n```\n- [ ] write\n- [x] read\n";
        let p = parse(text);
        assert_eq!(p.title.as_deref(), Some("Plan"));
        assert_eq!(p.links, vec!["People/Ada".to_string(), "Roadmap".to_string()]);
        assert_eq!(p.tags, vec!["draft".to_string(), "idea".to_string(), "project".to_string()]);
        assert_eq!((p.tasks_open, p.tasks_done), (1, 1));
    }

    #[test]
    fn vault_links_backlinks_rename_search() {
        let dir = extras::tmp::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        vault.write("Roadmap.md", "# Roadmap\nShip the notes workspace. #work\n").unwrap();
        vault
            .write("Ideas/Notes app.md", "Graph view for the [[Roadmap]], see [[Missing]].\nThe roadmap needs dates.\n")
            .unwrap();
        vault.write("Daily.md", "Talked about [[roadmap#Q4|plans]] today.\n").unwrap();
        assert!(vault.resolve("../x.md").is_err());
        let back = vault.backlinks("Roadmap.md").unwrap();
        assert_eq!(back.linked.len(), 2);
        assert_eq!(back.unlinked.len(), 1);
        assert_eq!(back.unlinked[0].line, 2);
        let graph = vault.graph().unwrap();
        assert!(graph.nodes.iter().any(|n| n.missing && n.title == "Missing"));
        assert_eq!(graph.edges.len(), 3);
        let hits = vault.search("roadmap dates", 5).unwrap();
        assert_eq!(hits[0].path, "Ideas/Notes app.md");
        assert_eq!(vault.search("tag:work", 5).unwrap()[0].path, "Roadmap.md");
        let changed = vault.rename("Roadmap.md", "Plans/Plan 2027.md").unwrap();
        assert_eq!(changed, 2);
        assert!(vault.read("Daily.md").unwrap().contains("[[Plan 2027#Q4|plans]]"));
        assert!(vault.read("Ideas/Notes app.md").unwrap().contains("[[Plan 2027]]"));
        let daily = vault.daily(NaiveDate::from_ymd_opt(2026, 10, 9).unwrap()).unwrap();
        assert_eq!(daily, "Daily/2026-10-09.md");
        vault.delete("Daily.md").unwrap();
        assert!(vault.list().unwrap().iter().all(|n| n.path != "Daily.md"));
        assert!(vault.context_for("ship notes", 4000).unwrap().contains("Plans/Plan 2027.md"));
    }
}
