//! Universal Scene Description in its text form (.usda) and USDZ packages
//! holding a .usda layer: Xform/Mesh hierarchy with xformOps, face-varying
//! or vertex UVs, UsdPreviewSurface materials with textures, GeomSubsets,
//! upAxis and metersPerUnit. The binary crate form (.usdc) is not read.

use crate::common::*;
use crate::zip;
use anyhow::{Result, bail, ensure};
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;
use std::path::Path;
use std::sync::Arc;

const MAX_DEPTH: usize = 128;

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(String),
    Str(String),
    Asset(String),
    Path(String),
    Punct(char),
}

fn tokenize(text: &str) -> Result<Vec<(Tok, usize)>> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let (mut i, mut line) = (0usize, 0usize);
    while i < b.len() {
        let c = b[i];
        match c {
            b'\n' => {
                line += 1;
                i += 1;
            }
            b'#' => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'"' | b'\'' => {
                let q = c as char;
                let triple = text[i..].starts_with(&format!("{q}{q}{q}"));
                let (open, close) = if triple { (3, format!("{q}{q}{q}")) } else { (1, q.to_string()) };
                let mut j = i + open;
                let mut s = String::new();
                loop {
                    ensure!(j < b.len(), "a USD string is not closed");
                    if text[j..].starts_with(&close) {
                        break;
                    }
                    if b[j] == b'\\' && j + 1 < b.len() {
                        s.push(match b[j + 1] {
                            b'n' => '\n',
                            b't' => '\t',
                            o => o as char,
                        });
                        j += 2;
                        continue;
                    }
                    let ch = text[j..].chars().next().unwrap();
                    if ch == '\n' {
                        line += 1;
                    }
                    s.push(ch);
                    j += ch.len_utf8();
                }
                out.push((Tok::Str(s), line));
                i = j + close.len();
            }
            b'@' => {
                let triple = text[i..].starts_with("@@@");
                let close = if triple { "@@@" } else { "@" };
                let start = i + close.len();
                let end = text[start..].find(close).map_or(b.len(), |e| start + e);
                out.push((Tok::Asset(text[start..end].to_string()), line));
                i = (end + close.len()).min(b.len());
            }
            b'<' => {
                let end = text[i..].find('>').map_or(b.len(), |e| i + e);
                out.push((Tok::Path(text[i + 1..end].to_string()), line));
                i = end + 1;
            }
            b'(' | b')' | b'[' | b']' | b'{' | b'}' | b'=' | b',' | b';' => {
                out.push((Tok::Punct(c as char), line));
                i += 1;
            }
            c if c.is_ascii_whitespace() => i += 1,
            _ => {
                let s = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && !b"()[]{}=,;\"'@<#".contains(&b[i]) {
                    i += 1;
                }
                if i == s {
                    i += 1;
                    continue;
                }
                out.push((Tok::Word(text[s..i].to_string()), line));
            }
        }
    }
    Ok(out)
}

#[derive(Debug, Clone)]
enum Val {
    Num(f64),
    Text(String),
    Path(String),
    List(Vec<Val>),
    None,
}

impl Val {
    fn nums(&self, out: &mut Vec<f64>) {
        match self {
            Val::Num(n) => out.push(*n),
            Val::List(v) => v.iter().for_each(|x| x.nums(out)),
            _ => {}
        }
    }

    fn flat(&self) -> Vec<f64> {
        let mut v = Vec::new();
        self.nums(&mut v);
        v
    }

    fn text(&self) -> Option<&str> {
        match self {
            Val::Text(s) | Val::Path(s) => Some(s),
            Val::List(v) => v.first()?.text(),
            _ => None,
        }
    }

    fn texts(&self) -> Vec<String> {
        match self {
            Val::List(v) => v.iter().filter_map(|x| x.text().map(str::to_string)).collect(),
            other => other.text().map(str::to_string).into_iter().collect(),
        }
    }
}

#[derive(Debug, Default)]
struct Prim {
    kind: String,
    name: String,
    path: String,
    attrs: HashMap<String, Val>,
    /// Interpolation and other per-attribute metadata.
    meta: HashMap<String, String>,
    children: Vec<Prim>,
}

struct Parser {
    t: Vec<(Tok, usize)>,
    i: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.t.get(self.i).map(|t| &t.0)
    }

    fn line(&self) -> usize {
        self.t.get(self.i).map_or(usize::MAX, |t| t.1)
    }

    fn skip_group(&mut self) {
        // At an opening bracket: skip to its partner.
        let mut depth = 0i32;
        while let Some(t) = self.peek().cloned() {
            self.i += 1;
            match t {
                Tok::Punct('(') | Tok::Punct('[') | Tok::Punct('{') => depth += 1,
                Tok::Punct(')') | Tok::Punct(']') | Tok::Punct('}') => {
                    depth -= 1;
                    if depth <= 0 {
                        return;
                    }
                }
                _ => {}
            }
        }
    }

    fn value(&mut self, depth: usize) -> Result<Val> {
        ensure!(depth < MAX_DEPTH, "the USD values are nested too deeply");
        let Some(t) = self.peek().cloned() else { return Ok(Val::None) };
        self.i += 1;
        Ok(match t {
            Tok::Punct('(') | Tok::Punct('[') => {
                let close = if t == Tok::Punct('(') { ')' } else { ']' };
                let mut items = Vec::new();
                loop {
                    match self.peek() {
                        None => break,
                        Some(Tok::Punct(c)) if *c == close => {
                            self.i += 1;
                            break;
                        }
                        Some(Tok::Punct(',')) => self.i += 1,
                        _ => items.push(self.value(depth + 1)?),
                    }
                }
                Val::List(items)
            }
            Tok::Punct('{') => {
                // timeSamples: take the first sample.
                let mut first = None;
                loop {
                    match self.peek() {
                        None => break,
                        Some(Tok::Punct('}')) => {
                            // def|over|class [Type] "name" (meta)? { body }
                            self.i += 1;
                            break;
                        }
                        Some(Tok::Punct(',')) => self.i += 1,
                        _ => {
                            let _time = self.value(depth + 1)?;
                            if let Some(Tok::Word(w)) = self.peek()
                                && w == ":"
                            {
                                self.i += 1;
                            }
                            let v = self.value(depth + 1)?;
                            first.get_or_insert(v);
                        }
                    }
                }
                first.unwrap_or(Val::None)
            }
            Tok::Word(w) => match w.trim_end_matches(':').parse::<f64>() {
                Ok(n) => Val::Num(n),
                Err(_) if w == "None" => Val::None,
                Err(_) => Val::Text(w),
            },
            Tok::Str(s) | Tok::Asset(s) => Val::Text(s),
            Tok::Path(p) => Val::Path(p),
            Tok::Punct(_) => Val::None,
        })
    }

    fn prim(&mut self, parent: &str, depth: usize) -> Result<Prim> {
        ensure!(depth < MAX_DEPTH, "the USD prims are nested too deeply");
        self.i += 1;
        let mut prim = Prim::default();
        if let Some(Tok::Word(w)) = self.peek().cloned() {
            prim.kind = w;
            self.i += 1;
        }
        if let Some(Tok::Str(s)) = self.peek().cloned() {
            prim.name = s;
            self.i += 1;
        }
        prim.path = format!("{parent}/{}", prim.name);
        if self.peek() == Some(&Tok::Punct('(')) {
            self.skip_group();
        }
        if self.peek() != Some(&Tok::Punct('{')) {
            return Ok(prim);
        }
        self.i += 1;
        self.body(&mut prim, depth)?;
        Ok(prim)
    }

    fn body(&mut self, prim: &mut Prim, depth: usize) -> Result<()> {
        loop {
            let Some(t) = self.peek().cloned() else { return Ok(()) };
            match t {
                Tok::Punct('}') => {
                    self.i += 1;
                    return Ok(());
                }
                Tok::Word(w) if w == "def" || w == "over" || w == "class" => {
                    let path = prim.path.clone();
                    let child = self.prim(&path, depth + 1)?;
                    if w != "class" {
                        prim.children.push(child);
                    }
                }
                Tok::Word(w) if w == "variantSet" => {
                    // variantSet "name" = { "a" { ... } } : skipped.
                    while let Some(t) = self.peek() {
                        if *t == Tok::Punct('{') {
                            break;
                        }
                        self.i += 1;
                    }
                    self.skip_group();
                }
                Tok::Punct(_) => self.i += 1,
                _ => self.statement(prim)?,
            }
        }
    }

    /// `[custom] [uniform] type name [= value] [(meta)]` or `rel name = <path>`.
    fn statement(&mut self, prim: &mut Prim) -> Result<()> {
        let line = self.line();
        let mut words = Vec::new();
        loop {
            match self.peek().cloned() {
                Some(Tok::Word(w)) => {
                    if self.line() != line && !words.is_empty() {
                        break;
                    }
                    words.push(w);
                    self.i += 1;
                }
                // Array types: token[] name
                Some(Tok::Punct('[')) if self.t.get(self.i + 1).map(|t| &t.0) == Some(&Tok::Punct(']')) => self.i += 2,
                _ => break,
            }
        }
        let Some(name) = words.last().cloned() else {
            self.i += 1;
            return Ok(());
        };
        let mut value = Val::None;
        if self.peek() == Some(&Tok::Punct('=')) {
            self.i += 1;
            value = self.value(0)?;
        }
        if self.peek() == Some(&Tok::Punct('(')) && self.line() == line {
            let start = self.i;
            self.skip_group();
            // interpolation = "faceVarying"
            for k in start..self.i {
                if let (Tok::Word(w), Some((Tok::Str(v), _))) = (&self.t[k].0, self.t.get(k + 2))
                    && w == "interpolation"
                {
                    prim.meta.insert(format!("{name}:interpolation"), v.clone());
                }
            }
        }
        let key = name.trim_end_matches(".timeSamples").trim_end_matches(".connect").to_string();
        if name.ends_with(".connect") {
            prim.attrs.insert(format!("{key}.connect"), value);
        } else if !matches!(value, Val::None) || !prim.attrs.contains_key(&key) {
            prim.attrs.insert(key, value);
        }
        Ok(())
    }
}

struct Layer {
    root: Prim,
    up: Option<String>,
    meters: Option<f64>,
}

fn parse(text: &str) -> Result<Layer> {
    ensure!(text.trim_start().starts_with("#usda"), "this is not a text USD file (.usda)");
    let mut p = Parser { t: tokenize(text)?, i: 0 };
    let mut layer = Layer { root: Prim::default(), up: None, meters: None };
    // Layer metadata.
    if p.peek() == Some(&Tok::Punct('(')) {
        let start = p.i;
        p.skip_group();
        for k in start..p.i {
            if let Tok::Word(w) = &p.t[k].0 {
                let v = p.t.get(k + 2).map(|t| t.0.clone());
                match (w.as_str(), v) {
                    ("upAxis", Some(Tok::Str(s))) => layer.up = Some(s),
                    ("metersPerUnit", Some(Tok::Word(n))) => layer.meters = n.parse().ok(),
                    _ => {}
                }
            }
        }
    }
    p.body(&mut layer.root, 0)?;
    Ok(layer)
}

fn op_matrix(prim: &Prim, op: &str) -> M4 {
    let (inverse, name) = match op.strip_prefix("!invert!") {
        Some(n) => (true, n),
        None => (false, op),
    };
    let Some(v) = prim.attrs.get(name) else { return I4 };
    let f = v.flat();
    let g = |k: usize| f.get(k).copied().unwrap_or(0.0) as f32;
    let kind = name.trim_start_matches("xformOp:");
    let kind = kind.split(':').next().unwrap_or(kind);
    let m = match kind {
        "translate" => translation([g(0), g(1), g(2)]),
        "scale" => {
            if f.len() == 1 {
                scaling([g(0); 3])
            } else {
                scaling([g(0), g(1), g(2)])
            }
        }
        "rotateX" => euler_matrix([g(0), 0.0, 0.0]),
        "rotateY" => euler_matrix([0.0, g(0), 0.0]),
        "rotateZ" => euler_matrix([0.0, 0.0, g(0)]),
        "orient" => trs([0.0; 3], [g(1), g(2), g(3), g(0)], [1.0; 3]),
        "transform" if f.len() >= 16 => {
            let mut m = [0.0; 16];
            for (k, x) in m.iter_mut().enumerate() {
                *x = f[k] as f32;
            }
            m
        }
        r if r.starts_with("rotate") && r.len() == 9 => {
            // rotateXYZ etc.: the first letter turns first.
            let axes: Vec<usize> = r[6..].chars().map(|c| (c as u8 - b'X') as usize).collect();
            let one = |a: usize| {
                let mut d = [0.0; 3];
                d[a.min(2)] = g(a.min(2));
                euler_matrix(d)
            };
            mat_mul(&one(axes[2]), &mat_mul(&one(axes[1]), &one(axes[0])))
        }
        _ => I4,
    };
    if inverse { invert(&m).unwrap_or(I4) } else { m }
}

fn local_matrix(prim: &Prim) -> M4 {
    let order = prim.attrs.get("xformOpOrder").map(Val::texts).unwrap_or_default();
    order.iter().fold(I4, |acc, op| if op == "!resetXformStack!" { acc } else { mat_mul(&acc, &op_matrix(prim, op)) })
}

struct Materials<'a> {
    prims: HashMap<String, &'a Prim>,
    files: &'a dyn Fn(&str) -> Option<(Vec<u8>, String)>,
    list: Vec<Material>,
    index: HashMap<String, u32>,
}

impl Materials<'_> {
    fn get(&mut self, path: &str) -> u32 {
        if let Some(&i) = self.index.get(path) {
            return i;
        }
        let Some(&prim) = self.prims.get(path) else { return u32::MAX };
        let mut m = Material::new(&clean_name(&prim.name, "Material"));
        // The surface shader: a UsdPreviewSurface below the material.
        let mut shaders = Vec::new();
        fn collect<'a>(p: &'a Prim, out: &mut Vec<&'a Prim>) {
            for c in &p.children {
                if c.kind == "Shader" {
                    out.push(c);
                }
                collect(c, out);
            }
        }
        collect(prim, &mut shaders);
        if let Some(s) =
            shaders.iter().find(|s| s.attrs.get("info:id").and_then(Val::text) == Some("UsdPreviewSurface"))
        {
            let num = |n: &str| s.attrs.get(n).map(Val::flat);
            if let Some(c) = num("inputs:diffuseColor").filter(|c| c.len() >= 3) {
                m.color = [c[0] as f32, c[1] as f32, c[2] as f32, 1.0].map(|x| x.clamp(0.0, 1.0));
            }
            if let Some(c) = num("inputs:emissiveColor").filter(|c| c.len() >= 3) {
                m.emissive = [c[0] as f32, c[1] as f32, c[2] as f32].map(|x| x.clamp(0.0, 1.0));
            }
            if let Some(v) = num("inputs:metallic").and_then(|v| v.first().copied()) {
                m.metallic = v.clamp(0.0, 1.0) as f32;
            }
            if let Some(v) = num("inputs:roughness").and_then(|v| v.first().copied()) {
                m.roughness = v.clamp(0.0, 1.0) as f32;
            }
            if let Some(v) = num("inputs:opacity").and_then(|v| v.first().copied()) {
                m.color[3] = v.clamp(0.0, 1.0) as f32;
            }
            // diffuseColor.connect = </Mat/Tex.outputs:rgb>
            let tex_path = s
                .attrs
                .get("inputs:diffuseColor.connect")
                .and_then(Val::text)
                .map(|p| p.split('.').next().unwrap_or(p).to_string());
            let tex = tex_path.and_then(|p| self.prims.get(&p).copied()).or_else(|| {
                shaders.iter().find(|s| s.attrs.get("info:id").and_then(Val::text) == Some("UsdUVTexture")).copied()
            });
            if let Some(file) = tex.and_then(|t| t.attrs.get("inputs:file")).and_then(Val::text)
                && let Some((data, mime)) = (self.files)(file)
            {
                m.texture = Some(Arc::new(data));
                m.texture_mime = mime;
            }
        }
        self.list.push(m);
        let i = (self.list.len() - 1) as u32;
        self.index.insert(path.to_string(), i);
        i
    }
}

fn read_mesh(prim: &Prim, mats: &mut Materials) -> Result<Mesh> {
    let points = prim.attrs.get("points").map(Val::flat).unwrap_or_default();
    let counts = prim.attrs.get("faceVertexCounts").map(Val::flat).unwrap_or_default();
    let indices = prim.attrs.get("faceVertexIndices").map(Val::flat).unwrap_or_default();
    ensure!(points.len().is_multiple_of(3) && points.len() / 3 <= MAX_VERTS, "a USD mesh has bad points");
    let mut mesh = Mesh {
        verts: points.as_chunks::<3>().0.iter().map(|p| [p[0] as f32, p[1] as f32, p[2] as f32]).collect(),
        ..Default::default()
    };
    let left = prim.attrs.get("orientation").and_then(Val::text) == Some("leftHanded");
    // UVs: primvars:st (or any texCoord primvar), maybe indexed.
    let uv_name = ["primvars:st", "primvars:UVMap", "primvars:uv", "primvars:st0", "primvars:map1"]
        .into_iter()
        .find(|n| prim.attrs.contains_key(*n));
    let uv_data = uv_name.and_then(|n| prim.attrs.get(n)).map(Val::flat).unwrap_or_default();
    let uv_index = uv_name.and_then(|n| prim.attrs.get(&format!("{n}:indices"))).map(Val::flat);
    let uv_interp = uv_name
        .and_then(|n| prim.meta.get(&format!("{n}:interpolation")))
        .cloned()
        .unwrap_or_else(|| "faceVarying".into());
    let base_material = prim.attrs.get("material:binding").and_then(Val::text).map(|p| mats.get(p)).unwrap_or(u32::MAX);
    let mut face_material: HashMap<usize, u32> = HashMap::new();
    for sub in prim.children.iter().filter(|c| c.kind == "GeomSubset") {
        let Some(path) = sub.attrs.get("material:binding").and_then(Val::text) else { continue };
        let m = mats.get(path);
        for f in sub.attrs.get("indices").map(Val::flat).unwrap_or_default() {
            face_material.insert(f as usize, m);
        }
    }
    let normal_name = ["normals", "primvars:normals"].into_iter().find(|n| prim.attrs.contains_key(*n));
    let normals = normal_name.and_then(|n| prim.attrs.get(n)).map(Val::flat);
    let normal_interp = normal_name
        .and_then(|n| prim.meta.get(&format!("{n}:interpolation")))
        .cloned()
        .unwrap_or_else(|| "vertex".into());
    let subdivided = prim.attrs.get("subdivisionScheme").and_then(Val::text) != Some("none");
    let mut at = 0usize;
    for (fi, &c) in counts.iter().enumerate() {
        let n = c.max(0.0) as usize;
        let Some(face) = indices.get(at..at + n) else { break };
        let corner0 = at;
        at += n;
        if n < 3 || face.iter().any(|&i| i < 0.0 || i as usize >= mesh.verts.len()) {
            continue;
        }
        let mut v: Vec<u32> = face.iter().map(|&i| i as u32).collect();
        let mut seen = v.clone();
        seen.sort_unstable();
        if seen.windows(2).any(|w| w[0] == w[1]) {
            continue;
        }
        let mut uv: Vec<V2> = (0..n)
            .map(|k| {
                let slot = match uv_interp.as_str() {
                    "vertex" | "varying" => v[k] as usize,
                    "uniform" => fi,
                    "constant" => 0,
                    _ => corner0 + k,
                };
                let slot = match &uv_index {
                    Some(ix) => ix.get(slot).map_or(usize::MAX, |&x| x as usize),
                    None => slot,
                };
                if slot * 2 + 1 < uv_data.len() {
                    [uv_data[slot * 2] as f32, uv_data[slot * 2 + 1] as f32]
                } else {
                    [0.0, 0.0]
                }
            })
            .collect();
        let smooth = match &normals {
            Some(nd) => {
                let pts: Vec<V3> = v.iter().map(|&i| mesh.verts[i as usize]).collect();
                let fnormal = modeling::mesh::newell(&pts);
                let flip = if left { -1.0 } else { 1.0 };
                (0..n).any(|k| {
                    let slot = if normal_interp == "faceVarying" {
                        corner0 + k
                    } else if normal_interp == "uniform" {
                        fi
                    } else {
                        v[k] as usize
                    };
                    slot * 3 + 2 < nd.len()
                        && dot(
                            mul(norm([nd[slot * 3] as f32, nd[slot * 3 + 1] as f32, nd[slot * 3 + 2] as f32]), flip),
                            fnormal,
                        ) < 0.9995
                })
            }
            None => subdivided,
        };
        if left {
            v.reverse();
            uv.reverse();
        }
        mesh.faces.push(Face { v, uv, material: *face_material.get(&fi).unwrap_or(&base_material), smooth });
    }
    Ok(mesh)
}

pub fn import_text(text: &str, files: &dyn Fn(&str) -> Option<(Vec<u8>, String)>) -> Result<Imported> {
    let layer = parse(text)?;
    let mut prims: HashMap<String, &Prim> = HashMap::new();
    fn index<'a>(p: &'a Prim, map: &mut HashMap<String, &'a Prim>) {
        for c in &p.children {
            map.insert(c.path.clone(), c);
            index(c, map);
        }
    }
    index(&layer.root, &mut prims);
    let mut mats = Materials { prims, files, list: Vec::new(), index: HashMap::new() };
    let mut parts = Vec::new();
    let mut notes = Vec::new();
    let mut stack: Vec<(&Prim, M4, usize)> = layer.root.children.iter().rev().map(|p| (p, I4, 0)).collect();
    while let Some((prim, parent, depth)) = stack.pop() {
        ensure!(depth < MAX_DEPTH, "the USD hierarchy is too deep");
        if prim.kind == "Material" || prim.kind == "Shader" || prim.kind == "GeomSubset" {
            continue;
        }
        if prim.attrs.get("visibility").and_then(Val::text) == Some("invisible") {
            continue;
        }
        let local = if prim
            .attrs
            .get("xformOpOrder")
            .map(Val::texts)
            .is_some_and(|o| o.iter().any(|x| x == "!resetXformStack!"))
        {
            local_matrix(prim)
        } else {
            mat_mul(&parent, &local_matrix(prim))
        };
        if prim.kind == "Mesh" {
            let mesh = read_mesh(prim, &mut mats)?;
            if !mesh.faces.is_empty() {
                parts.push(Part { name: clean_name(&prim.name, "Mesh"), mesh, world: local });
            }
        } else if prim.kind == "SkelRoot" || prim.kind == "Skeleton" {
            notes.push("skeletons are not imported; skinned meshes come in their rest pose".to_string());
        }
        for c in prim.children.iter().rev() {
            stack.push((c, local, depth + 1));
        }
    }
    let turn = match layer.up.as_deref() {
        Some("Z") => Some(Z_TO_Y),
        Some(_) => Some(I4),
        None => None,
    };
    notes.dedup();
    let scene = scene_from(parts, mats.list)?;
    Ok(Imported { scene, notes, turn, unit: layer.meters.filter(|m| m.is_finite() && *m > 0.0).unwrap_or(1.0) as f32 })
}

pub fn import(bytes: &[u8], base: Option<&Path>) -> Result<Imported> {
    ensure!(bytes.len() <= 1 << 30, "the USD file is too large");
    if bytes.starts_with(b"PXR-USDC") {
        bail!("this is a binary USD file (usdc); save it as text USD (.usda) or USDZ with a .usda layer");
    }
    if bytes.starts_with(b"PK") {
        let entries = zip::read(bytes)?;
        let main = entries.iter().find(|e| {
            e.name.to_ascii_lowercase().ends_with(".usda")
                || (e.name.to_ascii_lowercase().ends_with(".usd") && !e.data.starts_with(b"PXR-USDC"))
        });
        let Some(main) = main else {
            bail!(
                "this USDZ package holds a binary USD layer (usdc), which is not supported; export it with a .usda layer"
            );
        };
        let text = String::from_utf8_lossy(&main.data).into_owned();
        let dir = Path::new(&main.name).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
        let files = |r: &str| -> Option<(Vec<u8>, String)> {
            let r = r.trim_start_matches("./");
            let inner = r.split(['[', ']']).nth(1).unwrap_or(r);
            let joined = if dir.is_empty() { inner.to_string() } else { format!("{dir}/{inner}") };
            let e = entries
                .iter()
                .find(|e| e.name == joined || e.name == inner || e.name.ends_with(&format!("/{inner}")))?;
            image_kind(&e.data).map(|k| (e.data.clone(), format!("image/{k}")))
        };
        return import_text(&text, &files);
    }
    let text = String::from_utf8_lossy(bytes);
    import_text(&text, &|r| texture_near(base, r))
}

fn tuple(v: &[f32]) -> String {
    format!("({})", v.iter().map(|&x| num(x)).collect::<Vec<_>>().join(", "))
}

/// Writes a .usda layer; textures are referenced by the given file names.
pub fn export(
    scene: &Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    options: &ExportOptions,
    selected: Option<&[u32]>,
    texture_names: &HashMap<usize, String>,
) -> Result<String> {
    let up = options.up.unwrap_or(Up::Y);
    let items = items(scene, evaluate, selected, up, options.scale)?;
    let mut used = HashSet::new();
    let mut o = String::new();
    writeln!(
        o,
        "#usda 1.0\n(\n    defaultPrim = \"root\"\n    doc = \"Cascade Studio\"\n    metersPerUnit = 1\n    upAxis = \"{}\"\n)\n",
        if up == Up::Z { "Z" } else { "Y" }
    )?;
    writeln!(o, "def Xform \"root\" (\n    kind = \"component\"\n)\n{{")?;
    let mat_names: Vec<String> = scene.materials.iter().map(|m| ident(&m.name, &mut used)).collect();
    writeln!(o, "    def Scope \"Looks\"\n    {{")?;
    for (i, m) in scene.materials.iter().enumerate() {
        let n = &mat_names[i];
        writeln!(o, "        def Material \"{n}\"\n        {{")?;
        writeln!(o, "            token outputs:surface.connect = </root/Looks/{n}/Surface.outputs:surface>")?;
        writeln!(o, "            def Shader \"Surface\"\n            {{")?;
        writeln!(o, "                uniform token info:id = \"UsdPreviewSurface\"")?;
        if texture_names.contains_key(&i) {
            writeln!(o, "                color3f inputs:diffuseColor.connect = </root/Looks/{n}/Texture.outputs:rgb>")?;
        } else {
            writeln!(o, "                color3f inputs:diffuseColor = {}", tuple(&m.color[..3]))?;
        }
        writeln!(o, "                color3f inputs:emissiveColor = {}", tuple(&m.emissive))?;
        writeln!(o, "                float inputs:metallic = {}", num(m.metallic))?;
        writeln!(o, "                float inputs:roughness = {}", num(m.roughness))?;
        writeln!(o, "                float inputs:opacity = {}", num(m.color[3]))?;
        writeln!(o, "                token outputs:surface\n            }}")?;
        if let Some(file) = texture_names.get(&i) {
            writeln!(
                o,
                "            def Shader \"PrimvarReader\"\n            {{\n                uniform token info:id = \"UsdPrimvarReader_float2\"\n                string inputs:varname = \"st\"\n                float2 outputs:result\n            }}"
            )?;
            writeln!(
                o,
                "            def Shader \"Texture\"\n            {{\n                uniform token info:id = \"UsdUVTexture\"\n                asset inputs:file = @{file}@\n                float2 inputs:st.connect = </root/Looks/{n}/PrimvarReader.outputs:result>\n                token inputs:wrapS = \"repeat\"\n                token inputs:wrapT = \"repeat\"\n                float3 outputs:rgb\n            }}"
            )?;
        }
        writeln!(o, "        }}")?;
    }
    writeln!(o, "    }}\n")?;
    for it in &items {
        let name = ident(&it.object.name, &mut used);
        let m = &it.mesh;
        let w = it.world;
        writeln!(o, "    def Mesh \"{name}\" (\n        prepend apiSchemas = [\"MaterialBindingAPI\"]\n    )\n    {{")?;
        let rows: Vec<String> = (0..4).map(|r| tuple(&w[r * 4..r * 4 + 4])).collect();
        writeln!(o, "        matrix4d xformOp:transform = ( {} )", rows.join(", "))?;
        writeln!(o, "        uniform token[] xformOpOrder = [\"xformOp:transform\"]")?;
        writeln!(o, "        uniform token subdivisionScheme = \"none\"")?;
        let pts: Vec<String> = m.verts.iter().map(|p| tuple(p)).collect();
        writeln!(o, "        point3f[] points = [{}]", pts.join(", "))?;
        let counts: Vec<String> = m.faces.iter().map(|f| f.v.len().to_string()).collect();
        writeln!(o, "        int[] faceVertexCounts = [{}]", counts.join(", "))?;
        let idx: Vec<String> = m.faces.iter().flat_map(|f| f.v.iter().map(|v| v.to_string())).collect();
        writeln!(o, "        int[] faceVertexIndices = [{}]", idx.join(", "))?;
        let normals = corner_normals(m);
        let nrm: Vec<String> = normals.iter().flatten().map(|n| tuple(n)).collect();
        writeln!(
            o,
            "        normal3f[] normals = [{}] (\n            interpolation = \"faceVarying\"\n        )",
            nrm.join(", ")
        )?;
        let st: Vec<String> = m.faces.iter().flat_map(|f| f.uv.iter().map(|u| tuple(u))).collect();
        writeln!(
            o,
            "        texCoord2f[] primvars:st = [{}] (\n            interpolation = \"faceVarying\"\n        )",
            st.join(", ")
        )?;
        let mut mats: Vec<u32> = m.faces.iter().map(|f| f.material).collect();
        mats.sort_unstable();
        mats.dedup();
        if mats.len() == 1 {
            if let Some(n) = mat_names.get(mats[0] as usize) {
                writeln!(o, "        rel material:binding = </root/Looks/{n}>")?;
            }
        } else {
            for mat in mats {
                let Some(n) = mat_names.get(mat as usize) else { continue };
                let faces: Vec<String> =
                    (0..m.faces.len()).filter(|&f| m.faces[f].material == mat).map(|f| f.to_string()).collect();
                writeln!(
                    o,
                    "        def GeomSubset \"{n}_faces\" (\n            prepend apiSchemas = [\"MaterialBindingAPI\"]\n        )\n        {{\n            uniform token elementType = \"face\"\n            uniform token familyName = \"materialBind\"\n            int[] indices = [{}]\n            rel material:binding = </root/Looks/{n}>\n        }}",
                    faces.join(", ")
                )?;
            }
        }
        writeln!(o, "    }}\n")?;
    }
    writeln!(o, "}}")?;
    Ok(o)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_simple_layer() {
        let text = r#"#usda 1.0
(
    upAxis = "Z"
    metersPerUnit = 0.01
)
def Xform "World"
{
    double3 xformOp:translate = (1, 2, 3)
    uniform token[] xformOpOrder = ["xformOp:translate"]
    def Mesh "Quad"
    {
        int[] faceVertexCounts = [4]
        int[] faceVertexIndices = [0, 1, 2, 3]
        point3f[] points = [(0,0,0), (1,0,0), (1,1,0), (0,1,0)]
        texCoord2f[] primvars:st = [(0,0),(1,0),(1,1),(0,1)] (
            interpolation = "faceVarying"
        )
    }
}
"#;
        let out = import_text(text, &|_| None).unwrap();
        assert_eq!(out.scene.objects.len(), 1);
        let o = &out.scene.objects[0];
        assert_eq!(o.mesh.faces[0].uv[2], [1.0, 1.0]);
        assert!((o.location[0] - 1.0).abs() < 1e-6);
        assert!((out.unit - 0.01).abs() < 1e-6);
        assert!(out.turn.is_some());
    }
}
