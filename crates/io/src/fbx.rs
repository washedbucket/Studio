//! Autodesk FBX 7.x: binary and ASCII import (meshes, hierarchy, materials,
//! embedded or external textures, units and axes); binary 7.4 export,
//! which Blender, Maya, 3ds Max, Unity and Unreal read.

use crate::common::*;
use anyhow::{Context, Result, bail, ensure};
use extras::flate::Compression;
use extras::flate::read::ZlibDecoder;
use extras::flate::write::ZlibEncoder;
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;

const MAGIC: &[u8] = b"Kaydara FBX Binary  \0";
const MAX_DEPTH: usize = 64;
const MAX_ARRAY: usize = 1 << 28;

#[derive(Debug, Clone)]
pub enum Prop {
    Bool(bool),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    Str(Vec<u8>),
    Raw(Vec<u8>),
    Doubles(Vec<f64>),
    Floats(Vec<f32>),
    Ints(Vec<i32>),
    Longs(Vec<i64>),
    Bools(Vec<bool>),
}

impl Prop {
    fn i64(&self) -> Option<i64> {
        Some(match self {
            Prop::Bool(b) => *b as i64,
            Prop::Int(v) => *v as i64,
            Prop::Long(v) => *v,
            Prop::Float(v) => *v as i64,
            Prop::Double(v) => *v as i64,
            _ => return None,
        })
    }

    fn f64(&self) -> Option<f64> {
        Some(match self {
            Prop::Float(v) => *v as f64,
            Prop::Double(v) => *v,
            other => other.i64()? as f64,
        })
    }

    fn str(&self) -> Option<String> {
        match self {
            Prop::Str(s) => Some(String::from_utf8_lossy(s).into_owned()),
            _ => None,
        }
    }

    fn floats(&self) -> Vec<f64> {
        match self {
            Prop::Doubles(v) => v.clone(),
            Prop::Floats(v) => v.iter().map(|&x| x as f64).collect(),
            Prop::Ints(v) => v.iter().map(|&x| x as f64).collect(),
            Prop::Longs(v) => v.iter().map(|&x| x as f64).collect(),
            other => other.f64().into_iter().collect(),
        }
    }

    fn ints(&self) -> Vec<i64> {
        match self {
            Prop::Ints(v) => v.iter().map(|&x| x as i64).collect(),
            Prop::Longs(v) => v.clone(),
            Prop::Doubles(v) => v.iter().map(|&x| x as i64).collect(),
            Prop::Floats(v) => v.iter().map(|&x| x as i64).collect(),
            other => other.i64().into_iter().collect(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Node {
    pub name: String,
    pub props: Vec<Prop>,
    pub children: Vec<Node>,
}

impl Node {
    fn new(name: &str, props: Vec<Prop>) -> Self {
        Node { name: name.to_string(), props, children: Vec::new() }
    }

    fn with(mut self, child: Node) -> Self {
        self.children.push(child);
        self
    }

    fn child(&self, name: &str) -> Option<&Node> {
        self.children.iter().find(|c| c.name == name)
    }

    fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Node> + 'a {
        self.children.iter().filter(move |c| c.name == name)
    }

    fn value(&self, name: &str) -> Option<&Prop> {
        self.child(name)?.props.first()
    }

    fn text(&self, name: &str) -> Option<String> {
        self.value(name)?.str()
    }

    /// Properties70 entry values (after name, type, label and flags).
    fn p70(&self, name: &str) -> Option<&[Prop]> {
        let p = self.child("Properties70").or_else(|| self.child("Properties60"))?;
        let entry = p.children.iter().find(|e| e.props.first().and_then(Prop::str).as_deref() == Some(name))?;
        entry.props.get(4..).or(Some(&[]))
    }

    fn p70_vec(&self, name: &str) -> Option<V3> {
        let v = self.p70(name)?;
        (v.len() >= 3).then(|| {
            [v[0].f64().unwrap_or(0.0) as f32, v[1].f64().unwrap_or(0.0) as f32, v[2].f64().unwrap_or(0.0) as f32]
        })
    }

    fn p70_num(&self, name: &str) -> Option<f64> {
        self.p70(name)?.first()?.f64()
    }
}

/// --- binary reading ---------------------------------------------------------------------------
struct Bin<'a> {
    b: &'a [u8],
    wide: bool,
}

impl Bin<'_> {
    fn take(&self, at: usize, n: usize) -> Result<&[u8]> {
        self.b.get(at..at.checked_add(n).context("the FBX file is damaged")?).context("the FBX file is truncated")
    }

    fn u32(&self, at: usize) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(at, 4)?.try_into()?))
    }

    fn off(&self, at: usize) -> Result<(u64, usize)> {
        if self.wide {
            Ok((u64::from_le_bytes(self.take(at, 8)?.try_into()?), 8))
        } else {
            Ok((self.u32(at)? as u64, 4))
        }
    }

    fn array<T>(&self, at: &mut usize, width: usize, each: impl Fn(&[u8]) -> T) -> Result<Vec<T>> {
        let count = self.u32(*at)? as usize;
        let encoding = self.u32(*at + 4)?;
        let length = self.u32(*at + 8)? as usize;
        ensure!(count <= MAX_ARRAY, "an FBX array is too large");
        let raw = self.take(*at + 12, length)?;
        *at += 12 + length;
        let data = match encoding {
            0 => raw.to_vec(),
            1 => {
                let mut v = Vec::with_capacity(count * width);
                ZlibDecoder::new(raw)
                    .take((count * width) as u64)
                    .read_to_end(&mut v)
                    .context("an FBX array cannot be unpacked")?;
                v
            }
            other => bail!("the FBX file uses array encoding {other}"),
        };
        ensure!(data.len() >= count * width, "an FBX array is shorter than it says");
        Ok(data.chunks_exact(width).take(count).map(each).collect())
    }

    fn prop(&self, at: &mut usize) -> Result<Prop> {
        let code = *self.take(*at, 1)?.first().unwrap();
        *at += 1;
        let p = match code {
            b'Y' => {
                let v = i16::from_le_bytes(self.take(*at, 2)?.try_into()?);
                *at += 2;
                Prop::Int(v as i32)
            }
            b'C' => {
                let v = self.take(*at, 1)?[0];
                *at += 1;
                Prop::Bool(v != 0)
            }
            b'I' => {
                let v = i32::from_le_bytes(self.take(*at, 4)?.try_into()?);
                *at += 4;
                Prop::Int(v)
            }
            b'F' => {
                let v = f32::from_le_bytes(self.take(*at, 4)?.try_into()?);
                *at += 4;
                Prop::Float(v)
            }
            b'D' => {
                let v = f64::from_le_bytes(self.take(*at, 8)?.try_into()?);
                *at += 8;
                Prop::Double(v)
            }
            b'L' => {
                let v = i64::from_le_bytes(self.take(*at, 8)?.try_into()?);
                *at += 8;
                Prop::Long(v)
            }
            b'S' | b'R' => {
                let n = self.u32(*at)? as usize;
                let v = self.take(*at + 4, n)?.to_vec();
                *at += 4 + n;
                if code == b'S' { Prop::Str(v) } else { Prop::Raw(v) }
            }
            b'f' => Prop::Floats(self.array(at, 4, |c| f32::from_le_bytes(c.try_into().unwrap()))?),
            b'd' => Prop::Doubles(self.array(at, 8, |c| f64::from_le_bytes(c.try_into().unwrap()))?),
            b'i' => Prop::Ints(self.array(at, 4, |c| i32::from_le_bytes(c.try_into().unwrap()))?),
            b'l' => Prop::Longs(self.array(at, 8, |c| i64::from_le_bytes(c.try_into().unwrap()))?),
            b'b' | b'c' => Prop::Bools(self.array(at, 1, |c| c[0] != 0)?),
            other => bail!("the FBX file has an unknown property type {:?}", other as char),
        };
        Ok(p)
    }

    /// One node at `at`; returns None for the null record that ends a list.
    fn node(&self, at: &mut usize, depth: usize) -> Result<Option<Node>> {
        ensure!(depth < MAX_DEPTH, "the FBX file is nested too deeply");
        let start = *at;
        let (end, w) = self.off(start)?;
        let (count, _) = self.off(start + w)?;
        let (_list_len, _) = self.off(start + 2 * w)?;
        let name_len = self.take(start + 3 * w, 1)?[0] as usize;
        if end == 0 {
            *at = start + 3 * w + 1;
            return Ok(None);
        }
        let end = end as usize;
        ensure!(end > start && end <= self.b.len(), "the FBX file has a damaged node");
        let name = String::from_utf8_lossy(self.take(start + 3 * w + 1, name_len)?).into_owned();
        let mut p = start + 3 * w + 1 + name_len;
        let mut node = Node { name, ..Default::default() };
        ensure!(count <= 1 << 24, "the FBX file has a damaged node");
        for _ in 0..count {
            node.props.push(self.prop(&mut p)?);
        }
        while p < end {
            match self.node(&mut p, depth + 1)? {
                Some(child) => node.children.push(child),
                None => break,
            }
        }
        *at = end;
        Ok(Some(node))
    }
}

fn read_binary(bytes: &[u8]) -> Result<(u32, Vec<Node>)> {
    ensure!(bytes.len() > 27, "the FBX file is truncated");
    let version = u32::from_le_bytes(bytes[23..27].try_into()?);
    let r = Bin { b: bytes, wide: version >= 7500 };
    let mut at = 27;
    let mut nodes = Vec::new();
    while at < bytes.len() {
        match r.node(&mut at, 0) {
            Ok(Some(n)) => nodes.push(n),
            Ok(None) => break,
            Err(e) if nodes.is_empty() => return Err(e),
            Err(_) => break,
        }
    }
    Ok((version, nodes))
}

/// --- ASCII reading -------------------------------------------------------------------------------
#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(String),
    Str(String),
    Punct(char),
}

fn tokenize(text: &str) -> Vec<Tok> {
    let mut out = Vec::new();
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        let c = b[i];
        match c {
            b';' => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'"' => {
                let end = text[i + 1..].find('"').map_or(b.len(), |e| i + 1 + e);
                out.push(Tok::Str(text[i + 1..end].replace("&quot;", "\"")));
                i = end + 1;
            }
            b'{' | b'}' | b',' | b':' | b'*' => {
                out.push(Tok::Punct(c as char));
                i += 1;
            }
            c if c.is_ascii_whitespace() => i += 1,
            _ => {
                let s = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && !b"{},:;\"*".contains(&b[i]) {
                    i += 1;
                }
                out.push(Tok::Word(text[s..i].to_string()));
            }
        }
    }
    out
}

fn word_prop(w: &str) -> Prop {
    if let Ok(v) = w.parse::<i64>() {
        Prop::Long(v)
    } else if let Ok(v) = w.parse::<f64>() {
        Prop::Double(v)
    } else {
        Prop::Str(w.as_bytes().to_vec())
    }
}

struct Ascii {
    t: Vec<Tok>,
    i: usize,
}

impl Ascii {
    fn peek(&self, k: usize) -> Option<&Tok> {
        self.t.get(self.i + k)
    }

    fn nodes(&mut self, depth: usize) -> Result<Vec<Node>> {
        ensure!(depth < MAX_DEPTH, "the FBX file is nested too deeply");
        let mut out = Vec::new();
        loop {
            match self.peek(0) {
                None => break,
                Some(Tok::Punct('}')) => {
                    self.i += 1;
                    break;
                }
                Some(Tok::Word(w)) if self.peek(1) == Some(&Tok::Punct(':')) => {
                    let name = w.clone();
                    // N { a: v, v, ... }
                    self.i += 2;
                    let mut node = Node { name, ..Default::default() };
                    self.props(&mut node, depth)?;
                    out.push(node);
                }
                _ => self.i += 1,
            }
        }
        Ok(out)
    }

    fn props(&mut self, node: &mut Node, depth: usize) -> Result<()> {
        loop {
            match self.peek(0).cloned() {
                Some(Tok::Punct('{')) => {
                    self.i += 1;
                    node.children = self.nodes(depth + 1)?;
                    return Ok(());
                }
                Some(Tok::Punct('*')) => {
                    self.i += 2;
                    if self.peek(0) == Some(&Tok::Punct('{')) {
                        self.i += 1;
                    }
                    if matches!(self.peek(1), Some(Tok::Punct(':'))) {
                        self.i += 2;
                    }
                    let mut values = Vec::new();
                    let mut float = false;
                    while let Some(t) = self.peek(0).cloned() {
                        self.i += 1;
                        match t {
                            Tok::Punct('}') => break,
                            Tok::Word(w) => {
                                float |= w.contains(['.', 'e', 'E']);
                                values.push(w);
                            }
                            _ => {}
                        }
                        ensure!(values.len() <= MAX_ARRAY, "an FBX array is too large");
                    }
                    node.props.push(if float {
                        Prop::Doubles(values.iter().filter_map(|w| w.parse().ok()).collect())
                    } else {
                        Prop::Longs(values.iter().filter_map(|w| w.parse().ok()).collect())
                    });
                    return Ok(());
                }
                Some(Tok::Word(w)) if self.peek(1) != Some(&Tok::Punct(':')) => {
                    self.i += 1;
                    node.props.push(word_prop(&w));
                }
                Some(Tok::Str(s)) => {
                    self.i += 1;
                    node.props.push(Prop::Str(s.into_bytes()));
                }
                _ => return Ok(()),
            }
            match self.peek(0) {
                Some(Tok::Punct(',')) => self.i += 1,
                Some(Tok::Punct('{')) => {}
                _ => return Ok(()),
            }
        }
    }
}

fn read_ascii(bytes: &[u8]) -> Result<(u32, Vec<Node>)> {
    let text = String::from_utf8_lossy(bytes);
    let mut p = Ascii { t: tokenize(&text), i: 0 };
    let nodes = p.nodes(0)?;
    let version = nodes
        .iter()
        .find(|n| n.name == "FBXHeaderExtension")
        .and_then(|h| h.value("FBXVersion"))
        .and_then(Prop::i64)
        .unwrap_or(7400) as u32;
    Ok((version, nodes))
}

pub fn parse(bytes: &[u8]) -> Result<(u32, Vec<Node>)> {
    if bytes.starts_with(MAGIC) { read_binary(bytes) } else { read_ascii(bytes) }
}

/// --- building the scene ---------------------------------------------------------------------
fn object_name(p: Option<&Prop>, fallback: &str) -> String {
    let raw = p.and_then(Prop::str).unwrap_or_default();
    let name = match raw.find("\u{0}\u{1}") {
        Some(i) => raw[..i].to_string(),
        None => raw.split("::").last().unwrap_or("").to_string(),
    };
    clean_name(&name, fallback)
}

fn euler_order(degrees: V3, order: i64) -> M4 {
    let r = |k: usize| {
        let mut d = [0.0; 3];
        d[k] = degrees[k];
        euler_matrix(d)
    };
    let seq: [usize; 3] = match order {
        1 => [0, 2, 1],
        2 => [1, 2, 0],
        3 => [1, 0, 2],
        4 => [2, 0, 1],
        5 => [2, 1, 0],
        _ => [0, 1, 2],
    };
    // The first axis in the order turns first.
    mat_mul(&r(seq[2]), &mat_mul(&r(seq[1]), &r(seq[0])))
}

fn inv(m: &M4) -> M4 {
    invert(m).unwrap_or(I4)
}

fn local_matrix(model: &Node) -> M4 {
    let v = |n: &str, d: V3| model.p70_vec(n).unwrap_or(d);
    let t = translation(v("Lcl Translation", [0.0; 3]));
    let order = model.p70_num("RotationOrder").unwrap_or(0.0) as i64;
    let r = euler_order(v("Lcl Rotation", [0.0; 3]), order);
    let s = scaling(v("Lcl Scaling", [1.0; 3]));
    let roff = translation(v("RotationOffset", [0.0; 3]));
    let rp = translation(v("RotationPivot", [0.0; 3]));
    let soff = translation(v("ScalingOffset", [0.0; 3]));
    let sp = translation(v("ScalingPivot", [0.0; 3]));
    let rpre = euler_matrix(v("PreRotation", [0.0; 3]));
    let rpost = euler_matrix(v("PostRotation", [0.0; 3]));
    let chain = [t, roff, rp, rpre, r, inv(&rpost), inv(&rp), soff, sp, s, inv(&sp)];
    chain.iter().fold(I4, |acc, m| mat_mul(&acc, m))
}

fn geometric(model: &Node) -> M4 {
    let t = translation(model.p70_vec("GeometricTranslation").unwrap_or([0.0; 3]));
    let r = euler_matrix(model.p70_vec("GeometricRotation").unwrap_or([0.0; 3]));
    let s = scaling(model.p70_vec("GeometricScaling").unwrap_or([1.0; 3]));
    mat_mul(&t, &mat_mul(&r, &s))
}

/// A layer element's value for a corner: by polygon vertex or by control point,
/// direct or through an index array.
struct Layer {
    data: Vec<f64>,
    index: Option<Vec<i64>>,
    by_corner: bool,
    by_polygon: bool,
    all_same: bool,
    width: usize,
}

impl Layer {
    fn read(geom: &Node, element: &str, data: &str, index: &str, width: usize) -> Option<Layer> {
        let e = geom.child(element)?;
        let mapping = e.text("MappingInformationType").unwrap_or_default();
        let reference = e.text("ReferenceInformationType").unwrap_or_default();
        let values = e.value(data)?.floats();
        let index = if reference.starts_with("Index") { e.value(index).map(Prop::ints) } else { None };
        Some(Layer {
            data: values,
            index,
            by_corner: mapping == "ByPolygonVertex",
            by_polygon: mapping == "ByPolygon",
            all_same: mapping == "AllSame",
            width,
        })
    }

    fn get(&self, corner: usize, vertex: usize, polygon: usize) -> Option<&[f64]> {
        let at = if self.all_same {
            0
        } else if self.by_polygon {
            polygon
        } else if self.by_corner {
            corner
        } else {
            vertex
        };
        let at = match &self.index {
            Some(ix) => usize::try_from(*ix.get(at)?).ok()?,
            None => at,
        };
        self.data.get(at * self.width..at * self.width + self.width)
    }
}

fn texture_of(
    objects: &HashMap<i64, &Node>,
    links: &[(String, i64, i64, String)],
    material: i64,
    base: Option<&Path>,
) -> Option<(Vec<u8>, String)> {
    let texture = links
        .iter()
        .find(|(_, c, p, prop)| {
            *p == material
                && (prop.contains("DiffuseColor")
                    || prop.contains("baseColor")
                    || prop.contains("base_color")
                    || prop == "Diffuse")
                && objects.get(c).is_some_and(|n| n.name == "Texture")
        })?
        .1;
    let tex = objects.get(&texture)?;
    // Embedded first (a Video holding the bytes), then the file next to the model.
    for (_, c, p, _) in links.iter().filter(|(_, _, p, _)| *p == texture) {
        let _ = p;
        if let Some(video) = objects.get(c).filter(|n| n.name == "Video") {
            let content = match video.value("Content") {
                Some(Prop::Raw(b)) => b.clone(),
                Some(Prop::Str(s)) => base64_decode(&String::from_utf8_lossy(s)).unwrap_or_default(),
                _ => Vec::new(),
            };
            if let Some(kind) = image_kind(&content) {
                return Some((content, format!("image/{kind}")));
            }
        }
    }
    for key in ["RelativeFilename", "FileName", "Filename"] {
        if let Some(found) = tex.text(key).and_then(|f| texture_near(base, &f)) {
            return Some(found);
        }
    }
    None
}

pub fn import(bytes: &[u8], base: Option<&Path>) -> Result<Imported> {
    ensure!(bytes.len() <= 1 << 30, "the FBX file is too large");
    let (version, nodes) = parse(bytes)?;
    ensure!(version >= 7100, "FBX {version} files are too old; save as FBX 2011 (7.1) or newer");
    let root = Node { name: String::new(), props: Vec::new(), children: nodes };
    let mut notes = Vec::new();
    // Units and axes.
    let mut turn: Option<M4> = None;
    let mut unit = 0.01f32;
    if let Some(gs) = root.child("GlobalSettings") {
        let get = |n: &str, d: f64| gs.p70_num(n).unwrap_or(d);
        let u = (get("UnitScaleFactor", 1.0) / 100.0) as f32;
        if u.is_finite() && u > 0.0 {
            unit = u;
        }
        let (up, up_s) = (get("UpAxis", 1.0) as usize, get("UpAxisSign", 1.0).signum() as f32);
        let (front, front_s) = (get("FrontAxis", 2.0) as usize, get("FrontAxisSign", 1.0).signum() as f32);
        let (coord, coord_s) = (get("CoordAxis", 0.0) as usize, get("CoordAxisSign", 1.0).signum() as f32);
        if up < 3 && front < 3 && coord < 3 && up != front && up != coord && front != coord {
            // Rows: this editor's X, Y, Z from the file's coord, up and front axes.
            let mut m = [0.0f32; 16];
            m[15] = 1.0;
            m[coord * 4] = coord_s;
            m[up * 4 + 1] = up_s;
            m[front * 4 + 2] = front_s;
            turn = Some(m);
        }
    }
    let objects_node = root.child("Objects").context("the FBX file has no objects")?;
    let mut objects: HashMap<i64, &Node> = HashMap::new();
    for o in &objects_node.children {
        if let Some(id) = o.props.first().and_then(Prop::i64) {
            objects.insert(id, o);
        }
    }
    let mut links: Vec<(String, i64, i64, String)> = Vec::new();
    if let Some(c) = root.child("Connections") {
        for l in c.all("C").chain(c.all("Connect")) {
            let kind = l.props.first().and_then(Prop::str).unwrap_or_default();
            let (Some(child), Some(parent)) = (l.props.get(1).and_then(Prop::i64), l.props.get(2).and_then(Prop::i64))
            else {
                continue;
            };
            links.push((kind, child, parent, l.props.get(3).and_then(Prop::str).unwrap_or_default()));
        }
    }
    let parent_model = |id: i64| {
        links
            .iter()
            .find(|(k, c, p, _)| k == "OO" && *c == id && objects.get(p).is_some_and(|n| n.name == "Model"))
            .map(|l| l.2)
    };
    let mut world_cache: HashMap<i64, M4> = HashMap::new();
    fn world(
        id: i64,
        objects: &HashMap<i64, &Node>,
        parent: &dyn Fn(i64) -> Option<i64>,
        cache: &mut HashMap<i64, M4>,
        depth: usize,
    ) -> M4 {
        if let Some(m) = cache.get(&id) {
            return *m;
        }
        let local = objects.get(&id).map(|n| local_matrix(n)).unwrap_or(I4);
        let m = match parent(id) {
            Some(p) if depth < MAX_DEPTH && p != id => mat_mul(&world(p, objects, parent, cache, depth + 1), &local),
            _ => local,
        };
        cache.insert(id, m);
        m
    }
    let mut materials: Vec<Material> = Vec::new();
    let mut material_index: HashMap<i64, u32> = HashMap::new();
    let mut parts = Vec::new();
    let mut ids: Vec<&i64> = objects.keys().collect();
    ids.sort();
    for &model_id in ids {
        let model = objects[&model_id];
        if model.name != "Model" {
            continue;
        }
        // Geometry and materials attached to this model, in connection order.
        let mut geometry = None;
        let mut slots: Vec<i64> = Vec::new();
        for (k, c, p, _) in &links {
            if k != "OO" || *p != model_id {
                continue;
            }
            match objects.get(c).map(|n| n.name.as_str()) {
                Some("Geometry") if geometry.is_none() => geometry = Some(*c),
                Some("Material") => slots.push(*c),
                _ => {}
            }
        }
        let Some(geom) = geometry.and_then(|g| objects.get(&g)) else { continue };
        if geom.props.get(2).and_then(Prop::str).is_some_and(|k| k != "Mesh") {
            continue;
        }
        let Some(points) = geom.value("Vertices").map(Prop::floats) else { continue };
        let Some(polys) = geom.value("PolygonVertexIndex").map(Prop::ints) else { continue };
        ensure!(points.len() % 3 == 0 && points.len() / 3 <= MAX_VERTS, "the FBX mesh has bad vertices");
        let g = geometric(model);
        let mut mesh = Mesh {
            verts: points
                .as_chunks::<3>()
                .0
                .iter()
                .map(|p| transform_point(&g, [p[0] as f32, p[1] as f32, p[2] as f32]))
                .collect(),
            ..Default::default()
        };
        let count = mesh.verts.len();
        let uv = Layer::read(geom, "LayerElementUV", "UV", "UVIndex", 2);
        let normal = Layer::read(geom, "LayerElementNormal", "Normals", "NormalsIndex", 3)
            .or_else(|| Layer::read(geom, "LayerElementNormal", "Normals", "NormalIndex", 3));
        let matl = Layer::read(geom, "LayerElementMaterial", "Materials", "", 1).map(|mut l| {
            // Material indices are always direct.
            l.index = None;
            l
        });
        let smoothing = Layer::read(geom, "LayerElementSmoothing", "Smoothing", "", 1).filter(|l| l.by_polygon);
        let global_slot = |slot: usize, materials: &mut Vec<Material>, index: &mut HashMap<i64, u32>| -> u32 {
            let Some(&mid) = slots.get(slot) else { return u32::MAX };
            if let Some(&i) = index.get(&mid) {
                return i;
            }
            let node = objects[&mid];
            let mut m = Material::new(&object_name(node.props.get(1), "Material"));
            if let Some(c) = node
                .p70_vec("DiffuseColor")
                .or_else(|| node.p70_vec("Diffuse"))
                .or_else(|| node.p70_vec("Maya|baseColor"))
            {
                let f = node.p70_num("DiffuseFactor").unwrap_or(1.0) as f32;
                m.color = [(c[0] * f).clamp(0.0, 1.0), (c[1] * f).clamp(0.0, 1.0), (c[2] * f).clamp(0.0, 1.0), 1.0];
            }
            if let Some(c) = node.p70_vec("EmissiveColor").or_else(|| node.p70_vec("Emissive")) {
                let f = node.p70_num("EmissiveFactor").unwrap_or(1.0) as f32;
                m.emissive = [(c[0] * f).clamp(0.0, 1.0), (c[1] * f).clamp(0.0, 1.0), (c[2] * f).clamp(0.0, 1.0)];
            }
            if let Some(o) = node.p70_num("Opacity") {
                m.color[3] = o.clamp(0.0, 1.0) as f32;
            } else if let Some(t) = node.p70_num("TransparencyFactor").filter(|t| *t > 0.0) {
                m.color[3] = (1.0 - t).clamp(0.0, 1.0) as f32;
            }
            if let Some(r) = node.p70_num("ReflectionFactor") {
                m.metallic = r.clamp(0.0, 1.0) as f32;
            }
            if let Some(s) = node.p70_num("Shininess").or_else(|| node.p70_num("ShininessExponent")) {
                m.roughness = (1.0 - (s.max(0.0).sqrt() / 10.0)).clamp(0.0, 1.0) as f32;
            }
            if let Some((data, mime)) = texture_of(&objects, &links, mid, base) {
                m.texture = Some(Arc::new(data));
                m.texture_mime = mime;
            }
            materials.push(m);
            let i = (materials.len() - 1) as u32;
            index.insert(mid, i);
            i
        };
        let mut corner = 0usize;
        let mut polygon = 0usize;
        let mut current: Vec<(u32, usize)> = Vec::new();
        #[allow(clippy::explicit_counter_loop)]
        for &raw in &polys {
            let (v, last) = if raw < 0 { ((-raw - 1) as usize, true) } else { (raw as usize, false) };
            ensure!(v < count, "the FBX mesh points at a missing vertex");
            current.push((v as u32, corner));
            corner += 1;
            if !last {
                continue;
            }
            let face_corners = std::mem::take(&mut current);
            let p = polygon;
            polygon += 1;
            if face_corners.len() < 3 {
                continue;
            }
            let v: Vec<u32> = face_corners.iter().map(|c| c.0).collect();
            let mut seen = v.clone();
            seen.sort_unstable();
            if seen.windows(2).any(|w| w[0] == w[1]) {
                continue;
            }
            let uvs: Vec<V2> = face_corners
                .iter()
                .map(|&(vi, ci)| {
                    uv.as_ref()
                        .and_then(|l| l.get(ci, vi as usize, p))
                        .map_or([0.0, 0.0], |u| [u[0] as f32, u[1] as f32])
                })
                .collect();
            let slot = matl.as_ref().and_then(|l| l.get(p, p, p)).map_or(0, |m| m[0].max(0.0) as usize);
            let material = global_slot(slot, &mut materials, &mut material_index);
            let mut face = Face { v: v.clone(), uv: uvs, material, smooth: false };
            if let Some(s) = &smoothing {
                face.smooth = s.get(p, p, p).is_some_and(|x| x[0] != 0.0);
            } else if let Some(n) = &normal {
                let pts: Vec<V3> = v.iter().map(|&i| mesh.verts[i as usize]).collect();
                let fnormal = modeling::mesh::newell(&pts);
                face.smooth = face_corners.iter().any(|&(vi, ci)| {
                    n.get(ci, vi as usize, p).is_some_and(|x| {
                        dot(norm(transform_dir(&g, [x[0] as f32, x[1] as f32, x[2] as f32])), fnormal) < 0.9995
                    })
                });
            }
            mesh.faces.push(face);
        }
        if mesh.faces.is_empty() {
            continue;
        }
        let w = world(model_id, &objects, &parent_model, &mut world_cache, 0);
        parts.push(Part { name: object_name(model.props.get(1), "Object"), mesh, world: w });
    }
    if objects.values().any(|n| n.name == "Deformer" || n.name == "AnimationStack") {
        notes.push("bones, skinning and animation are not imported".into());
    }
    // Faces whose material slot was empty use a default material.
    let scene = scene_from(parts, materials)?;
    Ok(Imported { scene, notes, turn, unit })
}

/// --- binary writing ---------------------------------------------------------------------------
fn s(v: &str) -> Prop {
    Prop::Str(v.as_bytes().to_vec())
}

fn named(name: &str, class: &str) -> Prop {
    let mut b = name.as_bytes().to_vec();
    b.extend_from_slice(b"\x00\x01");
    b.extend_from_slice(class.as_bytes());
    Prop::Str(b)
}

fn p(name: &str, kind: &str, label: &str, flags: &str, values: Vec<Prop>) -> Node {
    let mut props = vec![s(name), s(kind), s(label), s(flags)];
    props.extend(values);
    Node::new("P", props)
}

fn p_vec(name: &str, kind: &str, v: V3) -> Node {
    p(name, kind, "", "A", v.iter().map(|&x| Prop::Double(x as f64)).collect())
}

fn write_array<T: Copy>(out: &mut Vec<u8>, code: u8, values: &[T], bytes: impl Fn(T) -> Vec<u8>) {
    out.push(code);
    let raw: Vec<u8> = values.iter().flat_map(|&v| bytes(v)).collect();
    out.extend_from_slice(&(values.len() as u32).to_le_bytes());
    if raw.len() > 128 {
        let mut z = ZlibEncoder::new(Vec::new(), Compression::default());
        let _ = z.write_all(&raw);
        let packed = z.finish().unwrap_or_default();
        out.extend_from_slice(&1u32.to_le_bytes());
        out.extend_from_slice(&(packed.len() as u32).to_le_bytes());
        out.extend_from_slice(&packed);
    } else {
        out.extend_from_slice(&0u32.to_le_bytes());
        out.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        out.extend_from_slice(&raw);
    }
}

fn write_prop(out: &mut Vec<u8>, p: &Prop) {
    match p {
        Prop::Bool(v) => out.extend_from_slice(&[b'C', *v as u8]),
        Prop::Int(v) => {
            out.push(b'I');
            out.extend_from_slice(&v.to_le_bytes());
        }
        Prop::Long(v) => {
            out.push(b'L');
            out.extend_from_slice(&v.to_le_bytes());
        }
        Prop::Float(v) => {
            out.push(b'F');
            out.extend_from_slice(&v.to_le_bytes());
        }
        Prop::Double(v) => {
            out.push(b'D');
            out.extend_from_slice(&v.to_le_bytes());
        }
        Prop::Str(v) | Prop::Raw(v) => {
            out.push(if matches!(p, Prop::Str(_)) { b'S' } else { b'R' });
            out.extend_from_slice(&(v.len() as u32).to_le_bytes());
            out.extend_from_slice(v);
        }
        Prop::Doubles(v) => write_array(out, b'd', v, |x| x.to_le_bytes().to_vec()),
        Prop::Floats(v) => write_array(out, b'f', v, |x| x.to_le_bytes().to_vec()),
        Prop::Ints(v) => write_array(out, b'i', v, |x| x.to_le_bytes().to_vec()),
        Prop::Longs(v) => write_array(out, b'l', v, |x| x.to_le_bytes().to_vec()),
        Prop::Bools(v) => write_array(out, b'b', v, |x| vec![x as u8]),
    }
}

fn write_node(out: &mut Vec<u8>, n: &Node) {
    let start = out.len();
    out.extend_from_slice(&[0u8; 12]);
    out.push(n.name.len() as u8);
    out.extend_from_slice(n.name.as_bytes());
    let props_at = out.len();
    for p in &n.props {
        write_prop(out, p);
    }
    let props_len = out.len() - props_at;
    for c in &n.children {
        write_node(out, c);
    }
    if !n.children.is_empty() || n.props.is_empty() {
        out.extend_from_slice(&[0u8; 13]);
    }
    let end = out.len() as u32;
    out[start..start + 4].copy_from_slice(&end.to_le_bytes());
    out[start + 4..start + 8].copy_from_slice(&(n.props.len() as u32).to_le_bytes());
    out[start + 8..start + 12].copy_from_slice(&(props_len as u32).to_le_bytes());
}

const FILE_ID: [u8; 16] =
    [0x28, 0xb3, 0x2a, 0xeb, 0xb6, 0x24, 0xcc, 0xc2, 0xbf, 0xc8, 0xb0, 0x2a, 0xa9, 0x2b, 0xfc, 0xf1];
const FOOT_ID: [u8; 16] =
    [0xfa, 0xbc, 0xab, 0x09, 0xd0, 0xc8, 0xd4, 0x66, 0xb1, 0x76, 0xfb, 0x83, 0x1c, 0xf7, 0x26, 0x7e];
const FOOT_MAGIC: [u8; 16] =
    [0xf8, 0x5a, 0x8c, 0x6a, 0xde, 0xf5, 0xd9, 0x7e, 0xec, 0xe9, 0x0c, 0xe3, 0x75, 0x8f, 0x29, 0x0b];

pub fn encode(nodes: &[Node]) -> Vec<u8> {
    let mut out = MAGIC.to_vec();
    out.extend_from_slice(&[0x1a, 0x00]);
    out.extend_from_slice(&7400u32.to_le_bytes());
    for n in nodes {
        write_node(&mut out, n);
    }
    out.extend_from_slice(&[0u8; 13]);
    out.extend_from_slice(&FOOT_ID);
    out.extend_from_slice(&[0u8; 4]);
    let pad = match (16 - out.len() % 16) % 16 {
        0 => 16,
        n => n,
    };
    out.extend(std::iter::repeat_n(0u8, pad));
    out.extend_from_slice(&7400u32.to_le_bytes());
    out.extend_from_slice(&[0u8; 120]);
    out.extend_from_slice(&FOOT_MAGIC);
    out
}

pub fn export(
    scene: &Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    options: &ExportOptions,
    selected: Option<&[u32]>,
) -> Result<Vec<u8>> {
    let items = items(scene, evaluate, selected, options.up.unwrap_or(Up::Y), options.scale)?;
    let up_z = options.up == Some(Up::Z);
    let mut next = 1_000_000i64;
    let mut id = || {
        next += 1;
        next
    };
    let mut objects = Node::new("Objects", vec![]);
    let mut connections = Node::new("Connections", vec![]);
    let link = |c: &mut Node, child: i64, parent: i64| {
        c.children.push(Node::new("C", vec![s("OO"), Prop::Long(child), Prop::Long(parent)]))
    };
    // Materials (and their textures, embedded).
    let mut material_ids: BTreeMap<usize, i64> = BTreeMap::new();
    let used: std::collections::BTreeSet<u32> =
        items.iter().flat_map(|i| i.mesh.faces.iter().map(|f| f.material)).collect();
    let (mut counts_tex, mut counts_mat) = (0usize, 0usize);
    for &mi in &used {
        let Some(m) = scene.materials.get(mi as usize) else { continue };
        let mid = id();
        material_ids.insert(mi as usize, mid);
        counts_mat += 1;
        let props = Node::new("Properties70", vec![])
            .with(p("ShadingModel", "KString", "", "", vec![s("Phong")]))
            .with(p_vec("DiffuseColor", "Color", [m.color[0], m.color[1], m.color[2]]))
            .with(p("DiffuseFactor", "Number", "", "A", vec![Prop::Double(1.0)]))
            .with(p_vec("EmissiveColor", "Color", m.emissive))
            .with(p("EmissiveFactor", "Number", "", "A", vec![Prop::Double(1.0)]))
            .with(p("Opacity", "double", "Number", "", vec![Prop::Double(m.color[3] as f64)]))
            .with(p("TransparencyFactor", "Number", "", "A", vec![Prop::Double(1.0 - m.color[3] as f64)]))
            .with(p("ReflectionFactor", "Number", "", "A", vec![Prop::Double(m.metallic as f64)]))
            .with(p(
                "Shininess",
                "double",
                "Number",
                "",
                vec![Prop::Double(((1.0 - m.roughness as f64) * 10.0).powi(2))],
            ))
            .with(p(
                "ShininessExponent",
                "Number",
                "",
                "A",
                vec![Prop::Double(((1.0 - m.roughness as f64) * 10.0).powi(2))],
            ));
        objects.children.push(
            Node::new("Material", vec![Prop::Long(mid), named(&m.name, "Material"), s("")])
                .with(Node::new("Version", vec![Prop::Int(102)]))
                .with(Node::new("ShadingModel", vec![s("phong")]))
                .with(Node::new("MultiLayer", vec![Prop::Int(0)]))
                .with(props),
        );
        if let Some(t) = &m.texture {
            let ext = if image_kind(t) == Some("jpeg") { "jpg" } else { "png" };
            let file = format!("{}.{ext}", safe_file(&m.name));
            let (vid, tid) = (id(), id());
            counts_tex += 1;
            objects.children.push(
                Node::new("Video", vec![Prop::Long(vid), named(&m.name, "Video"), s("Clip")])
                    .with(Node::new("Type", vec![s("Clip")]))
                    .with(Node::new("Properties70", vec![]).with(p("Path", "KString", "XRefUrl", "", vec![s(&file)])))
                    .with(Node::new("UseMipMap", vec![Prop::Int(0)]))
                    .with(Node::new("Filename", vec![s(&file)]))
                    .with(Node::new("RelativeFilename", vec![s(&file)]))
                    .with(Node::new("Content", vec![Prop::Raw(t.to_vec())])),
            );
            objects.children.push(
                Node::new("Texture", vec![Prop::Long(tid), named(&m.name, "Texture"), s("")])
                    .with(Node::new("Type", vec![s("TextureVideoClip")]))
                    .with(Node::new("Version", vec![Prop::Int(202)]))
                    .with(Node::new("TextureName", vec![named(&m.name, "Texture")]))
                    .with(Node::new("Media", vec![named(&m.name, "Video")]))
                    .with(Node::new("FileName", vec![s(&file)]))
                    .with(Node::new("RelativeFilename", vec![s(&file)])),
            );
            link(&mut connections, vid, tid);
            connections
                .children
                .push(Node::new("C", vec![s("OP"), Prop::Long(tid), Prop::Long(mid), s("DiffuseColor")]));
        }
    }
    for it in &items {
        let (gid, mid) = (id(), id());
        let mesh = &it.mesh;
        let normals = corner_normals(mesh);
        let mut verts = Vec::with_capacity(mesh.verts.len() * 3);
        for v in &mesh.verts {
            verts.extend(v.iter().map(|&x| x as f64));
        }
        let (mut index, mut nrm, mut uv, mut uvi, mut mats, mut smooth) =
            (Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new());
        let mut slots: Vec<u32> = Vec::new();
        for (fi, f) in mesh.faces.iter().enumerate() {
            for (k, &v) in f.v.iter().enumerate() {
                index.push(if k + 1 == f.v.len() { -(v as i32) - 1 } else { v as i32 });
                nrm.extend(normals[fi][k].iter().map(|&x| x as f64));
                uv.extend([f.uv[k][0] as f64, f.uv[k][1] as f64]);
                uvi.push((uvi.len()) as i32);
            }
            let slot = slots.iter().position(|&m| m == f.material).unwrap_or_else(|| {
                slots.push(f.material);
                slots.len() - 1
            });
            mats.push(slot as i32);
            smooth.push(f.smooth as i32);
        }
        let element = |kind: &str, name: &str, mapping: &str, reference: &str| {
            Node::new(kind, vec![Prop::Int(0)])
                .with(Node::new("Version", vec![Prop::Int(101)]))
                .with(Node::new("Name", vec![s(name)]))
                .with(Node::new("MappingInformationType", vec![s(mapping)]))
                .with(Node::new("ReferenceInformationType", vec![s(reference)]))
        };
        let layer_ref = |kind: &str| {
            Node::new("LayerElement", vec![])
                .with(Node::new("Type", vec![s(kind)]))
                .with(Node::new("TypedIndex", vec![Prop::Int(0)]))
        };
        objects.children.push(
            Node::new("Geometry", vec![Prop::Long(gid), named(&it.object.name, "Geometry"), s("Mesh")])
                .with(Node::new("Properties70", vec![]))
                .with(Node::new("GeometryVersion", vec![Prop::Int(124)]))
                .with(Node::new("Vertices", vec![Prop::Doubles(verts)]))
                .with(Node::new("PolygonVertexIndex", vec![Prop::Ints(index)]))
                .with(
                    element("LayerElementNormal", "", "ByPolygonVertex", "Direct")
                        .with(Node::new("Normals", vec![Prop::Doubles(nrm)])),
                )
                .with(
                    element("LayerElementSmoothing", "", "ByPolygon", "Direct")
                        .with(Node::new("Smoothing", vec![Prop::Ints(smooth)])),
                )
                .with(
                    element("LayerElementUV", "UVMap", "ByPolygonVertex", "IndexToDirect")
                        .with(Node::new("UV", vec![Prop::Doubles(uv)]))
                        .with(Node::new("UVIndex", vec![Prop::Ints(uvi)])),
                )
                .with(
                    element("LayerElementMaterial", "", "ByPolygon", "IndexToDirect")
                        .with(Node::new("Materials", vec![Prop::Ints(mats)])),
                )
                .with(
                    Node::new("Layer", vec![Prop::Int(0)])
                        .with(Node::new("Version", vec![Prop::Int(100)]))
                        .with(layer_ref("LayerElementNormal"))
                        .with(layer_ref("LayerElementSmoothing"))
                        .with(layer_ref("LayerElementUV"))
                        .with(layer_ref("LayerElementMaterial")),
                ),
        );
        let (l, r, sc) = decompose(&it.world);
        objects.children.push(
            Node::new("Model", vec![Prop::Long(mid), named(&it.object.name, "Model"), s("Mesh")])
                .with(Node::new("Version", vec![Prop::Int(232)]))
                .with(
                    Node::new("Properties70", vec![])
                        .with(p("RotationActive", "bool", "", "", vec![Prop::Int(1)]))
                        .with(p("InheritType", "enum", "", "", vec![Prop::Int(1)]))
                        .with(p(
                            "ScalingMax",
                            "Vector3D",
                            "Vector",
                            "",
                            vec![Prop::Double(0.0), Prop::Double(0.0), Prop::Double(0.0)],
                        ))
                        .with(p("DefaultAttributeIndex", "int", "Integer", "", vec![Prop::Int(0)]))
                        .with(p_vec("Lcl Translation", "Lcl Translation", l))
                        .with(p_vec("Lcl Rotation", "Lcl Rotation", r))
                        .with(p_vec("Lcl Scaling", "Lcl Scaling", sc)),
                )
                .with(Node::new("MultiLayer", vec![Prop::Int(0)]))
                .with(Node::new("MultiTake", vec![Prop::Int(0)]))
                .with(Node::new("Shading", vec![Prop::Bool(true)]))
                .with(Node::new("Culling", vec![s("CullingOff")])),
        );
        link(&mut connections, mid, 0);
        link(&mut connections, gid, mid);
        for slot in slots {
            if let Some(&m) = material_ids.get(&(slot as usize)) {
                link(&mut connections, m, mid);
            }
        }
    }
    let n = items.len();
    let count =
        |t: &str, c: usize| Node::new("ObjectType", vec![s(t)]).with(Node::new("Count", vec![Prop::Int(c as i32)]));
    let mut defs = Node::new("Definitions", vec![])
        .with(Node::new("Version", vec![Prop::Int(100)]))
        .with(Node::new("Count", vec![Prop::Int((1 + 2 * n + counts_mat + 2 * counts_tex) as i32)]))
        .with(count("GlobalSettings", 1))
        .with(count("Model", n))
        .with(count("Geometry", n));
    if counts_mat > 0 {
        defs = defs.with(count("Material", counts_mat));
    }
    if counts_tex > 0 {
        defs = defs.with(count("Texture", counts_tex)).with(count("Video", counts_tex));
    }
    let (up, front, front_sign) = if up_z { (2, 1, -1) } else { (1, 2, 1) };
    let unit = 100.0;
    let global = Node::new("GlobalSettings", vec![]).with(Node::new("Version", vec![Prop::Int(1000)])).with(
        Node::new("Properties70", vec![])
            .with(p("UpAxis", "int", "Integer", "", vec![Prop::Int(up)]))
            .with(p("UpAxisSign", "int", "Integer", "", vec![Prop::Int(1)]))
            .with(p("FrontAxis", "int", "Integer", "", vec![Prop::Int(front)]))
            .with(p("FrontAxisSign", "int", "Integer", "", vec![Prop::Int(front_sign)]))
            .with(p("CoordAxis", "int", "Integer", "", vec![Prop::Int(0)]))
            .with(p("CoordAxisSign", "int", "Integer", "", vec![Prop::Int(1)]))
            .with(p("OriginalUpAxis", "int", "Integer", "", vec![Prop::Int(up)]))
            .with(p("OriginalUpAxisSign", "int", "Integer", "", vec![Prop::Int(1)]))
            .with(p("UnitScaleFactor", "double", "Number", "", vec![Prop::Double(unit)]))
            .with(p("OriginalUnitScaleFactor", "double", "Number", "", vec![Prop::Double(unit)]))
            .with(p(
                "AmbientColor",
                "ColorRGB",
                "Color",
                "",
                vec![Prop::Double(0.0), Prop::Double(0.0), Prop::Double(0.0)],
            ))
            .with(p("DefaultCamera", "KString", "", "", vec![s("Producer Perspective")]))
            .with(p("TimeMode", "enum", "", "", vec![Prop::Int(11)]))
            .with(p("TimeSpanStart", "KTime", "Time", "", vec![Prop::Long(0)]))
            .with(p("TimeSpanStop", "KTime", "Time", "", vec![Prop::Long(46_186_158_000)]))
            .with(p("CustomFrameRate", "double", "Number", "", vec![Prop::Double(24.0)])),
    );
    let header = Node::new("FBXHeaderExtension", vec![])
        .with(Node::new("FBXHeaderVersion", vec![Prop::Int(1003)]))
        .with(Node::new("FBXVersion", vec![Prop::Int(7400)]))
        .with(Node::new("EncryptionType", vec![Prop::Int(0)]))
        .with(
            Node::new("CreationTimeStamp", vec![])
                .with(Node::new("Version", vec![Prop::Int(1000)]))
                .with(Node::new("Year", vec![Prop::Int(1970)]))
                .with(Node::new("Month", vec![Prop::Int(1)]))
                .with(Node::new("Day", vec![Prop::Int(1)]))
                .with(Node::new("Hour", vec![Prop::Int(10)]))
                .with(Node::new("Minute", vec![Prop::Int(0)]))
                .with(Node::new("Second", vec![Prop::Int(0)]))
                .with(Node::new("Millisecond", vec![Prop::Int(0)])),
        )
        .with(Node::new("Creator", vec![s("Cascade Studio")]));
    let document = Node::new("Documents", vec![]).with(Node::new("Count", vec![Prop::Int(1)])).with(
        Node::new("Document", vec![Prop::Long(999_999), s("Scene"), s("Scene")])
            .with(Node::new("Properties70", vec![]).with(p("SourceObject", "object", "", "", vec![])).with(p(
                "ActiveAnimStackName",
                "KString",
                "",
                "",
                vec![s("")],
            )))
            .with(Node::new("RootNode", vec![Prop::Long(0)])),
    );
    let nodes = vec![
        header,
        Node::new("FileId", vec![Prop::Raw(FILE_ID.to_vec())]),
        Node::new("CreationTime", vec![s("1970-01-01 10:00:00:000")]),
        Node::new("Creator", vec![s("Cascade Studio")]),
        global,
        document,
        Node::new("References", vec![]),
        defs,
        objects,
        connections,
        Node::new("Takes", vec![]).with(Node::new("Current", vec![s("")])),
    ];
    Ok(encode(&nodes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ascii_nodes_and_arrays() {
        let text = br#"; FBX 7.4.0 project file
FBXHeaderExtension:  {
	FBXVersion: 7400
}
Objects:  {
	Geometry: 10, "Geometry::Tri", "Mesh" {
		Vertices: *9 {
			a: 0,0,0,1,0,0,0,1,0
		}
		PolygonVertexIndex: *3 {
			a: 0,1,-3
		}
	}
	Model: 20, "Model::Tri", "Mesh" {
		Properties70:  {
			P: "Lcl Translation", "Lcl Translation", "", "A",1,2,3
		}
		Shading: T
	}
}
Connections:  {
	C: "OO",10,20
	C: "OO",20,0
}
"#;
        let out = import(text, None).unwrap();
        assert_eq!(out.scene.objects.len(), 1);
        let o = &out.scene.objects[0];
        assert_eq!(o.name, "Tri");
        assert_eq!(o.mesh.faces.len(), 1);
        assert!((o.location[2] - 3.0).abs() < 1e-6);
    }
}
