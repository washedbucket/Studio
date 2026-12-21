//! Cascade Studio's office apps, their Rust side. The PDF app (after Acrobat): page lists with their text, and new PDFs assembled from pages of others, which
//! covers merging, extracting, deleting, reordering and rotating pages, plus PDFs made from pictures.

use anyhow::{Context, Result, anyhow, bail, ensure};
use lopdf::{Document, Object, ObjectId, Stream, dictionary};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

const MAX_PAGES: usize = 5000;
const SNIPPET: usize = 400;

#[derive(Serialize)]
pub struct PageInfo {
    number: u32,
    width: f32,
    height: f32,
    rotate: i64,
    text: String,
}

#[derive(Serialize)]
pub struct PdfInfo {
    pages: Vec<PageInfo>,
    title: Option<String>,
    encrypted: bool,
}

#[derive(Deserialize)]
pub struct PageRef {
    path: String,
    page: u32,
    #[serde(default)]
    rotate: i64,
}

fn load(path: &str) -> Result<Document> {
    let doc = Document::load(path).map_err(|e| anyhow!("{path} is not a readable PDF: {e}"))?;
    ensure!(!doc.is_encrypted() || doc.encryption_state.is_some(), "{path} is password protected");
    Ok(doc)
}

/// A page attribute, looked up through the page tree like a PDF reader does.
fn inherited(doc: &Document, page: ObjectId, key: &[u8]) -> Option<Object> {
    let mut id = page;
    for _ in 0..32 {
        let dict = doc.get_dictionary(id).ok()?;
        if let Ok(value) = dict.get(key) {
            return Some(value.clone());
        }
        id = dict.get(b"Parent").ok()?.as_reference().ok()?;
    }
    None
}

fn number(o: &Object) -> f32 {
    match o {
        Object::Integer(i) => *i as f32,
        Object::Real(r) => *r,
        _ => 0.0,
    }
}

fn info_of(doc: &Document) -> PdfInfo {
    let pages = doc.get_pages();
    let list = pages
        .iter()
        .take(MAX_PAGES)
        .map(|(n, id)| {
            let media = inherited(doc, *id, b"MediaBox").and_then(|b| b.as_array().ok().cloned()).unwrap_or_default();
            let (width, height) = if media.len() == 4 {
                (number(&media[2]) - number(&media[0]), number(&media[3]) - number(&media[1]))
            } else {
                (612.0, 792.0)
            };
            let rotate = inherited(doc, *id, b"Rotate").and_then(|r| r.as_i64().ok()).unwrap_or(0);
            let mut text = doc.extract_text(&[*n]).unwrap_or_default().split_whitespace().collect::<Vec<_>>().join(" ");
            if text.len() > SNIPPET {
                let mut cut = SNIPPET;
                while !text.is_char_boundary(cut) {
                    cut -= 1;
                }
                text.truncate(cut);
                text.push('…');
            }
            PageInfo { number: *n, width, height, rotate, text }
        })
        .collect();
    let title = doc
        .trailer
        .get(b"Info")
        .ok()
        .and_then(|i| i.as_reference().ok())
        .and_then(|id| doc.get_dictionary(id).ok())
        .and_then(|d| d.get(b"Title").ok())
        .and_then(|t| t.as_str().ok())
        .map(|b| String::from_utf8_lossy(b).to_string());
    PdfInfo { pages: list, title, encrypted: doc.is_encrypted() }
}

pub fn pdf_info(path: String) -> Result<PdfInfo, String> {
    load(&path).map(|d| info_of(&d)).map_err(|e| format!("{e:#}"))
}

pub fn pdf_text(path: String) -> Result<Vec<String>, String> {
    (|| -> Result<Vec<String>> {
        let doc = load(&path)?;
        Ok(doc.get_pages().keys().take(MAX_PAGES).map(|n| doc.extract_text(&[*n]).unwrap_or_default()).collect())
    })()
    .map_err(|e| format!("{e:#}"))
}

/// Writes a new PDF made of the given pages, in order, each turned by its own rotation.
fn assemble(pages: &[PageRef], out: &str) -> Result<usize> {
    ensure!(!pages.is_empty(), "no pages to write");
    ensure!(pages.len() <= MAX_PAGES, "at most {MAX_PAGES} pages");
    let mut sources: HashMap<String, (Document, BTreeMap<u32, ObjectId>)> = HashMap::new();
    let mut next = 1u32;
    for p in pages {
        if sources.contains_key(&p.path) {
            continue;
        }
        let mut doc = load(&p.path)?;
        doc.renumber_objects_with(next);
        next = doc.max_id + 1;
        let list = doc.get_pages();
        sources.insert(p.path.clone(), (doc, list));
    }
    let mut target = Document::with_version("1.7");
    target.max_id = next;
    let tree = target.new_object_id();
    let mut kids = Vec::with_capacity(pages.len());
    let mut used = std::collections::HashSet::new();
    let mut copied = std::collections::HashSet::new();
    for p in pages {
        let (doc, list) = &sources[&p.path];
        let id = *list.get(&p.page).with_context(|| format!("{} has no page {}", p.path, p.page))?;
        if copied.insert(p.path.clone()) {
            for (oid, object) in &doc.objects {
                let kind = object.as_dict().ok().and_then(|d| d.get(b"Type").ok()).and_then(|t| t.as_name().ok());
                if matches!(
                    kind,
                    Some(b"Catalog") | Some(b"Pages") | Some(b"Page") | Some(b"Outlines") | Some(b"Outline")
                ) {
                    continue;
                }
                target.objects.insert(*oid, object.clone());
            }
        }
        let mut page = doc.get_dictionary(id)?.clone();
        for key in [&b"MediaBox"[..], b"CropBox", b"Resources", b"Rotate"] {
            if !page.has(key)
                && let Some(value) = inherited(doc, id, key)
            {
                page.set(key, value);
            }
        }
        let turned = (page.get(b"Rotate").ok().and_then(|r| r.as_i64().ok()).unwrap_or(0) + p.rotate).rem_euclid(360);
        ensure!(turned % 90 == 0, "pages turn in steps of 90 degrees");
        page.set("Rotate", turned);
        page.set("Parent", tree);
        let new_id = if used.insert(id) { id } else { target.new_object_id() };
        target.objects.insert(new_id, Object::Dictionary(page));
        kids.push(Object::Reference(new_id));
    }
    let count = kids.len();
    target
        .objects
        .insert(tree, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count as i64 }));
    let catalog = target.add_object(dictionary! { "Type" => "Catalog", "Pages" => tree });
    target.trailer.set("Root", catalog);
    target.prune_objects();
    target.compress();
    target.save(out).with_context(|| format!("writing {out}"))?;
    Ok(count)
}

pub fn pdf_assemble(pages: Vec<PageRef>, out: String) -> Result<usize, String> {
    assemble(&pages, &out).map_err(|e| format!("{e:#}"))
}

/// A PDF with one picture per page, each page the size of its picture at 72 dpi (at most A3 on the long side).
fn from_images(paths: &[String], out: &str) -> Result<usize> {
    ensure!(!paths.is_empty(), "no pictures");
    let mut doc = Document::with_version("1.7");
    let tree = doc.new_object_id();
    let mut kids = Vec::new();
    for path in paths {
        let picture = image::open(path).with_context(|| format!("{path} is not a picture"))?.to_rgb8();
        let (w, h) = picture.dimensions();
        if w == 0 || h == 0 {
            bail!("{path} is empty");
        }
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 90).encode_image(&picture)?;
        let image_id = doc.add_object(Stream::new(dictionary! { "Type" => "XObject", "Subtype" => "Image", "Width" => w as i64, "Height" => h as i64, "ColorSpace" => "DeviceRGB", "BitsPerComponent" => 8, "Filter" => "DCTDecode" }, jpeg));
        let scale = (1190.0 / w.max(h) as f32).min(1.0);
        let (pw, ph) = (w as f32 * scale, h as f32 * scale);
        let content = format!("q {pw:.2} 0 0 {ph:.2} 0 0 cm /Im0 Do Q");
        let content_id = doc.add_object(Stream::new(dictionary! {}, content.into_bytes()));
        let page = doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => tree, "MediaBox" => vec![0.into(), 0.into(), Object::Real(pw), Object::Real(ph)],
            "Contents" => content_id, "Resources" => dictionary! { "XObject" => dictionary! { "Im0" => image_id } },
        });
        kids.push(Object::Reference(page));
    }
    let count = kids.len();
    doc.objects
        .insert(tree, Object::Dictionary(dictionary! { "Type" => "Pages", "Kids" => kids, "Count" => count as i64 }));
    let catalog = doc.add_object(dictionary! { "Type" => "Catalog", "Pages" => tree });
    doc.trailer.set("Root", catalog);
    doc.compress();
    doc.save(out).with_context(|| format!("writing {out}"))?;
    Ok(count)
}

pub fn pdf_from_images(paths: Vec<String>, out: String) -> Result<usize, String> {
    from_images(&paths, &out).map_err(|e| format!("{e:#}"))
}
