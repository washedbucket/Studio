//! X3D (XML encoding) and VRML 2.0 (.wrl): Transform/Group hierarchy,
//! Shape with IndexedFaceSet or IndexedTriangleSet, Material and
//! ImageTexture, DEF/USE. Written as X3D 3.3 XML.

use crate::common::*;
use crate::xml::{self, Element};
use anyhow::{Result, ensure};
use modeling::math::*;
use modeling::mesh::{Face, Mesh};
use modeling::scene::{Material, Object, Scene};
use std::collections::{HashMap, HashSet};
use std::fmt::Write;
use std::path::Path;
use std::sync::Arc;

/// A node as both encodings describe it: a type, text fields and child nodes
/// per field.
#[derive(Debug, Clone, Default)]
struct Node {
    kind: String,
    def: Option<String>,
    reference: Option<String>,
    fields: HashMap<String, String>,
    /// Child nodes, with the field that holds them ("children", "geometry", …).
    kids: Vec<(String, Node)>,
}

impl Node {
    fn field(&self, name: &str) -> Option<&str> {
        self.fields.get(name).map(String::as_str)
    }

    fn floats(&self, name: &str) -> Vec<f32> {
        self.field(name).map(xml::numbers).unwrap_or_default()
    }

    fn kid(&self, field: &str) -> Option<&Node> {
        self.kids.iter().find(|(f, _)| f == field).map(|(_, n)| n)
    }
}

fn from_xml(e: &Element) -> Node {
    let mut n = Node { kind: e.local().to_string(), ..Default::default() };
    for (k, v) in &e.attrs {
        match k.as_str() {
            "DEF" => n.def = Some(v.clone()),
            "USE" => n.reference = Some(v.clone()),
            _ => {
                n.fields.insert(k.clone(), v.clone());
            }
        }
    }
    for c in &e.children {
        let child = from_xml(c);
        let field =
            c.attr("containerField").map(str::to_string).unwrap_or_else(|| default_container(&child.kind).to_string());
        n.kids.push((field, child));
    }
    n
}

fn default_container(kind: &str) -> &'static str {
    match kind {
        "Appearance" => "appearance",
        "Material" | "PhysicalMaterial" | "UnlitMaterial" => "material",
        "ImageTexture" | "PixelTexture" => "texture",
        "IndexedFaceSet" | "IndexedTriangleSet" | "TriangleSet" | "Box" | "Sphere" | "Cylinder" | "Cone" => "geometry",
        "Coordinate" => "coord",
        "TextureCoordinate" => "texCoord",
        "Normal" => "normal",
        _ => "children",
    }
}

/// --- VRML 2.0 classic encoding ------------------------------------------------------------------
#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(String),
    Str(String),
    Punct(char),
}

fn tokenize(text: &str) -> Vec<Tok> {
    let b = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'#' => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'"' => {
                let mut j = i + 1;
                let mut s = String::new();
                while j < b.len() && b[j] != b'"' {
                    if b[j] == b'\\' && j + 1 < b.len() {
                        j += 1;
                    }
                    let ch = text[j..].chars().next().unwrap();
                    s.push(ch);
                    j += ch.len_utf8();
                }
                out.push(Tok::Str(s));
                i = j + 1;
            }
            b'{' | b'}' | b'[' | b']' => {
                out.push(Tok::Punct(b[i] as char));
                i += 1;
            }
            c if c.is_ascii_whitespace() || c == b',' => i += 1,
            _ => {
                let s = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && !b"{}[]\",#".contains(&b[i]) {
                    i += 1;
                }
                out.push(Tok::Word(text[s..i].to_string()));
            }
        }
    }
    out
}

fn is_value(w: &str) -> bool {
    w.parse::<f64>().is_ok() || w == "TRUE" || w == "FALSE" || w == "NULL"
}

struct Vrml {
    t: Vec<Tok>,
    i: usize,
}

impl Vrml {
    fn peek(&self, k: usize) -> Option<&Tok> {
        self.t.get(self.i + k)
    }

    /// At a node start: [DEF name] Type { fields } | USE name.
    fn node(&mut self, depth: usize) -> Result<Option<Node>> {
        ensure!(depth < 128, "the VRML file is nested too deeply");
        let mut n = Node::default();
        match self.peek(0).cloned() {
            Some(Tok::Word(w)) if w == "USE" => {
                self.i += 1;
                if let Some(Tok::Word(name)) = self.peek(0).cloned() {
                    self.i += 1;
                    n.reference = Some(name);
                }
                return Ok(Some(n));
            }
            Some(Tok::Word(w)) if w == "DEF" => {
                self.i += 1;
                if let Some(Tok::Word(name)) = self.peek(0).cloned() {
                    self.i += 1;
                    n.def = Some(name);
                }
            }
            _ => {}
        }
        let Some(Tok::Word(kind)) = self.peek(0).cloned() else { return Ok(None) };
        if self.peek(1) != Some(&Tok::Punct('{')) {
            self.i += 1;
            return Ok(None);
        }
        self.i += 2;
        n.kind = kind;
        loop {
            match self.peek(0).cloned() {
                None => break,
                Some(Tok::Punct('}')) => {
                    self.i += 1;
                    break;
                }
                Some(Tok::Word(field)) => {
                    self.i += 1;
                    if matches!(field.as_str(), "ROUTE" | "PROTO" | "EXTERNPROTO") {
                        continue;
                    }
                    self.field(&mut n, &field, depth)?;
                }
                _ => self.i += 1,
            }
        }
        Ok(Some(n))
    }

    fn field(&mut self, n: &mut Node, field: &str, depth: usize) -> Result<()> {
        match self.peek(0).cloned() {
            Some(Tok::Punct('[')) => {
                self.i += 1;
                let mut text = String::new();
                loop {
                    match self.peek(0).cloned() {
                        None => break,
                        Some(Tok::Punct(']')) => {
                            self.i += 1;
                            break;
                        }
                        Some(Tok::Word(w)) if is_value(&w) => {
                            self.i += 1;
                            text.push_str(&w);
                            text.push(' ');
                        }
                        Some(Tok::Str(s)) => {
                            self.i += 1;
                            text.push_str(&format!("\"{s}\" "));
                        }
                        Some(Tok::Word(_)) => {
                            if let Some(child) = self.node(depth + 1)? {
                                n.kids.push((field.to_string(), child));
                            }
                        }
                        _ => self.i += 1,
                    }
                }
                if !text.is_empty() {
                    n.fields.insert(field.to_string(), text);
                }
            }
            Some(Tok::Word(w)) if !is_value(&w) => {
                if let Some(child) = self.node(depth + 1)? {
                    n.kids.push((field.to_string(), child));
                }
            }
            _ => {
                let mut text = String::new();
                while let Some(t) = self.peek(0).cloned() {
                    match t {
                        Tok::Word(w) if is_value(&w) => text.push_str(&w),
                        Tok::Str(s) => text.push_str(&format!("\"{s}\"")),
                        _ => break,
                    }
                    text.push(' ');
                    self.i += 1;
                }
                n.fields.insert(field.to_string(), text);
            }
        }
        Ok(())
    }
}

fn parse_vrml(text: &str) -> Result<Node> {
    let mut p = Vrml { t: tokenize(text), i: 0 };
    let mut root = Node { kind: "Scene".into(), ..Default::default() };
    while p.i < p.t.len() {
        match p.node(0)? {
            Some(n) => root.kids.push(("children".into(), n)),
            None => p.i += 1,
        }
    }
    Ok(root)
}

/// --- interpretation -------------------------------------------------------------------------------
fn transform_of(n: &Node) -> M4 {
    let v3 = |name: &str, d: V3| {
        let f = n.floats(name);
        if f.len() >= 3 { [f[0], f[1], f[2]] } else { d }
    };
    let r = n.floats("rotation");
    let rot = if r.len() >= 4 { axis_angle([r[0], r[1], r[2]], r[3]) } else { I4 };
    let sr = n.floats("scaleOrientation");
    let srot = if sr.len() >= 4 { axis_angle([sr[0], sr[1], sr[2]], sr[3]) } else { I4 };
    let c = translation(v3("center", [0.0; 3]));
    let chain = [
        translation(v3("translation", [0.0; 3])),
        c,
        rot,
        srot,
        scaling(v3("scale", [1.0; 3])),
        invert(&srot).unwrap_or(I4),
        invert(&c).unwrap_or(I4),
    ];
    chain.iter().fold(I4, |a, m| mat_mul(&a, m))
}

fn quoted(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(a) = rest.find('"') {
        let Some(b) = rest[a + 1..].find('"') else { break };
        out.push(rest[a + 1..a + 1 + b].to_string());
        rest = &rest[a + b + 2..];
    }
    if out.is_empty() {
        out.extend(text.split_whitespace().map(str::to_string));
    }
    out
}

struct Ctx<'a> {
    defs: HashMap<String, Node>,
    base: Option<&'a Path>,
    materials: Vec<Material>,
    keyed: HashMap<String, u32>,
}

impl Ctx<'_> {
    fn resolve<'n>(&'n self, n: &'n Node) -> &'n Node {
        match &n.reference {
            Some(name) => self.defs.get(name).unwrap_or(n),
            None => n,
        }
    }

    fn collect_defs(&mut self, n: &Node, depth: usize) {
        if depth > 256 {
            return;
        }
        if let Some(d) = &n.def {
            self.defs.insert(d.clone(), n.clone());
        }
        for (_, k) in &n.kids {
            self.collect_defs(k, depth + 1);
        }
    }

    fn material(&mut self, appearance: Option<&Node>) -> u32 {
        let Some(app) = appearance.map(|a| self.resolve(a).clone()) else { return u32::MAX };
        let mat = app.kid("material").map(|m| self.resolve(m).clone());
        let tex = app.kid("texture").map(|t| self.resolve(t).clone());
        let key = format!(
            "{:?}|{:?}|{:?}",
            mat.as_ref().map(|m| (&m.def, &m.fields)),
            tex.as_ref().map(|t| &t.fields),
            app.def
        );
        if let Some(&i) = self.keyed.get(&key) {
            return i;
        }
        let name = mat
            .as_ref()
            .and_then(|m| m.def.clone())
            .or(app.def.clone())
            .unwrap_or_else(|| format!("Material.{:03}", self.materials.len() + 1));
        let mut m = Material::new(&clean_name(&name, "Material"));
        if let Some(mn) = &mat {
            let c = mn.floats("diffuseColor");
            let c = if c.len() >= 3 { c } else { mn.floats("baseColor") };
            if c.len() >= 3 {
                m.color = [c[0], c[1], c[2], 1.0].map(|x| x.clamp(0.0, 1.0));
            }
            let e = mn.floats("emissiveColor");
            if e.len() >= 3 {
                m.emissive = [e[0], e[1], e[2]].map(|x| x.clamp(0.0, 1.0));
            }
            if let Some(t) = mn.floats("transparency").first() {
                m.color[3] = (1.0 - t).clamp(0.0, 1.0);
            }
            if let Some(s) = mn.floats("shininess").first() {
                m.roughness = (1.0 - s).clamp(0.0, 1.0);
            }
            if let Some(v) = mn.floats("metallic").first() {
                m.metallic = v.clamp(0.0, 1.0);
            }
            if let Some(v) = mn.floats("roughness").first() {
                m.roughness = v.clamp(0.0, 1.0);
            }
        }
        if let Some(t) = &tex {
            for url in t.field("url").map(quoted).unwrap_or_default() {
                let found = match url.strip_prefix("data:").and_then(|d| d.split_once(";base64,")) {
                    Some((_, b)) => {
                        base64_decode(b).ok().and_then(|d| image_kind(&d).map(|k| (d.clone(), format!("image/{k}"))))
                    }
                    None => texture_near(self.base, &url),
                };
                if let Some((data, mime)) = found {
                    m.texture = Some(Arc::new(data));
                    m.texture_mime = mime;
                    break;
                }
            }
        }
        self.materials.push(m);
        let i = (self.materials.len() - 1) as u32;
        self.keyed.insert(key, i);
        i
    }

    fn geometry(&self, g: &Node, material: u32) -> Mesh {
        let g = self.resolve(g);
        let points = g.kid("coord").map(|c| self.resolve(c).floats("point")).unwrap_or_default();
        let tex = g.kid("texCoord").map(|c| self.resolve(c).floats("point")).unwrap_or_default();
        let mut mesh = Mesh {
            verts: points.as_chunks::<3>().0.iter().map(|p| [p[0], p[1], p[2]]).collect(),
            ..Default::default()
        };
        let ccw = g.field("ccw").map(str::trim) != Some("false") && g.field("ccw").map(str::trim) != Some("FALSE");
        let crease = g.floats("creaseAngle").first().copied().unwrap_or(0.0);
        let polys: Vec<Vec<i64>> = match g.kind.as_str() {
            "IndexedFaceSet" => split(&xml::ints(g.field("coordIndex").unwrap_or(""))),
            "IndexedTriangleSet" => {
                xml::ints(g.field("index").unwrap_or("")).as_chunks::<3>().0.iter().map(|c| c.to_vec()).collect()
            }
            "TriangleSet" => (0..mesh.verts.len() as i64 / 3).map(|t| vec![t * 3, t * 3 + 1, t * 3 + 2]).collect(),
            _ => Vec::new(),
        };
        let tpolys: Option<Vec<Vec<i64>>> =
            g.field("texCoordIndex").map(|t| split(&xml::ints(t))).filter(|t| !t.is_empty());
        for (pi, poly) in polys.iter().enumerate() {
            if poly.len() < 3 || poly.iter().any(|&i| i < 0 || i as usize >= mesh.verts.len()) {
                continue;
            }
            let mut v: Vec<u32> = poly.iter().map(|&i| i as u32).collect();
            let mut seen = v.clone();
            seen.sort_unstable();
            if seen.windows(2).any(|w| w[0] == w[1]) {
                continue;
            }
            let mut uv: Vec<V2> = (0..poly.len())
                .map(|k| {
                    let ti = match &tpolys {
                        Some(t) => t.get(pi).and_then(|p| p.get(k)).copied().unwrap_or(-1),
                        None => poly[k],
                    };
                    if ti >= 0 && (ti as usize) * 2 + 1 < tex.len() {
                        [tex[ti as usize * 2], tex[ti as usize * 2 + 1]]
                    } else {
                        [0.0, 0.0]
                    }
                })
                .collect();
            if !ccw {
                v.reverse();
                uv.reverse();
            }
            mesh.faces.push(Face { v, uv, material, smooth: crease > 0.5 });
        }
        mesh
    }

    fn walk(&mut self, n: &Node, parent: M4, depth: usize, parts: &mut Vec<Part>, name: &str) -> Result<()> {
        ensure!(depth < 128, "the X3D hierarchy is too deep");
        let n = self.resolve(n).clone();
        let world = if n.kind == "Transform" || n.kind == "MatrixTransform" {
            mat_mul(&parent, &transform_of(&n))
        } else {
            parent
        };
        let name = n.def.clone().unwrap_or_else(|| name.to_string());
        if n.kind == "Shape" {
            let material = self.material(n.kid("appearance"));
            if let Some(g) = n.kid("geometry") {
                let mesh = self.geometry(g, material);
                if !mesh.faces.is_empty() {
                    let gname = self.resolve(g).def.clone().unwrap_or(name.clone());
                    parts.push(Part { name: clean_name(&gname, "Shape"), mesh, world });
                }
            }
            return Ok(());
        }
        if n.kind == "Inline" || n.kind.starts_with("Proto") {
            return Ok(());
        }
        for (field, k) in &n.kids {
            if matches!(field.as_str(), "children" | "level" | "choice" | "rootNode") {
                self.walk(k, world, depth + 1, parts, &name)?;
            }
        }
        Ok(())
    }
}

fn split(ints: &[i64]) -> Vec<Vec<i64>> {
    let mut out = Vec::new();
    let mut cur = Vec::new();
    for &i in ints {
        if i < 0 {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(i);
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub fn import(bytes: &[u8], base: Option<&Path>) -> Result<Imported> {
    ensure!(bytes.len() <= 1 << 30, "the file is too large");
    let text = String::from_utf8_lossy(bytes);
    let trimmed = text.trim_start();
    let root = if trimmed.starts_with('<') {
        let doc = xml::parse(bytes)?;
        ensure!(doc.local() == "X3D", "this is not an X3D file");
        from_xml(doc.child("Scene").unwrap_or(&doc))
    } else {
        ensure!(
            trimmed.starts_with("#VRML V2.0") || trimmed.starts_with("#X3D"),
            "only VRML 2.0 (VRML97) and X3D files can be imported"
        );
        parse_vrml(&text)?
    };
    let mut ctx = Ctx { defs: HashMap::new(), base, materials: Vec::new(), keyed: HashMap::new() };
    ctx.collect_defs(&root, 0);
    let mut parts = Vec::new();
    ctx.walk(&root, I4, 0, &mut parts, "Shape")?;
    let scene = scene_from(parts, ctx.materials)?;
    // X3D is Y-up in meters by definition.
    Ok(Imported { scene, notes: Vec::new(), turn: Some(I4), unit: 1.0 })
}

pub fn export(
    scene: &Scene,
    evaluate: &dyn Fn(&Object) -> Mesh,
    options: &ExportOptions,
    selected: Option<&[u32]>,
    texture_names: &HashMap<usize, String>,
) -> Result<String> {
    let items = items(scene, evaluate, selected, options.up.unwrap_or(Up::Y), options.scale)?;
    let mut used = HashSet::new();
    let mut o = String::new();
    writeln!(o, r#"<?xml version="1.0" encoding="UTF-8"?>"#)?;
    writeln!(
        o,
        r#"<!DOCTYPE X3D PUBLIC "ISO//Web3D//DTD X3D 3.3//EN" "http://www.web3d.org/specifications/x3d-3.3.dtd">"#
    )?;
    writeln!(
        o,
        r#"<X3D profile="Interchange" version="3.3"><head><meta name="generator" content="Cascade Studio"/></head><Scene>"#
    )?;
    let mut appearance_defs: HashMap<u32, String> = HashMap::new();
    for it in &items {
        let (l, r, s) = decompose(&it.world);
        let q = euler_quat(r);
        let angle = 2.0 * q[3].clamp(-1.0, 1.0).acos();
        let k = (1.0 - q[3] * q[3]).max(0.0).sqrt();
        let axis = if k > 1e-6 { [q[0] / k, q[1] / k, q[2] / k] } else { [0.0, 1.0, 0.0] };
        let name = ident(&it.object.name, &mut used);
        writeln!(
            o,
            "  <Transform DEF=\"{name}\" translation=\"{} {} {}\" rotation=\"{} {} {} {}\" scale=\"{} {} {}\">",
            num(l[0]),
            num(l[1]),
            num(l[2]),
            num(axis[0]),
            num(axis[1]),
            num(axis[2]),
            num(angle),
            num(s[0]),
            num(s[1]),
            num(s[2])
        )?;
        let m = &it.mesh;
        let mut mats: Vec<u32> = m.faces.iter().map(|f| f.material).collect();
        mats.sort_unstable();
        mats.dedup();
        let coords: Vec<String> =
            m.verts.iter().map(|p| format!("{} {} {}", num(p[0]), num(p[1]), num(p[2]))).collect();
        let coord_def = ident(&format!("{name}_coords"), &mut used);
        for (si, mat) in mats.iter().enumerate() {
            writeln!(o, "    <Shape>")?;
            match appearance_defs.get(mat) {
                Some(d) => writeln!(o, "      <Appearance USE=\"{d}\"/>")?,
                None => {
                    let d = ident(
                        &format!("{}_app", scene.materials.get(*mat as usize).map_or("Material", |m| m.name.as_str())),
                        &mut used,
                    );
                    let mt = scene.materials.get(*mat as usize).cloned().unwrap_or_else(|| Material::new("Material"));
                    write!(
                        o,
                        "      <Appearance DEF=\"{d}\"><Material diffuseColor=\"{} {} {}\" emissiveColor=\"{} {} {}\" shininess=\"{}\" transparency=\"{}\"/>",
                        num(mt.color[0]),
                        num(mt.color[1]),
                        num(mt.color[2]),
                        num(mt.emissive[0]),
                        num(mt.emissive[1]),
                        num(mt.emissive[2]),
                        num(1.0 - mt.roughness),
                        num(1.0 - mt.color[3])
                    )?;
                    if let Some(file) = texture_names.get(&(*mat as usize)) {
                        write!(o, "<ImageTexture url='\"{}\"'/>", xml_escape(file))?;
                    }
                    writeln!(o, "</Appearance>")?;
                    appearance_defs.insert(*mat, d);
                }
            }
            let faces: Vec<&Face> = m.faces.iter().filter(|f| f.material == *mat).collect();
            let index: Vec<String> =
                faces.iter().map(|f| f.v.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(" ") + " -1").collect();
            let mut tc = Vec::new();
            let mut tci = Vec::new();
            for f in &faces {
                let mut row = Vec::new();
                for u in &f.uv {
                    row.push((tc.len()).to_string());
                    tc.push(format!("{} {}", num(u[0]), num(u[1])));
                }
                tci.push(row.join(" ") + " -1");
            }
            let smooth = faces.iter().any(|f| f.smooth);
            writeln!(
                o,
                "      <IndexedFaceSet solid=\"false\" creaseAngle=\"{}\" coordIndex=\"{}\" texCoordIndex=\"{}\">",
                if smooth { "3.14159" } else { "0" },
                index.join(" "),
                tci.join(" ")
            )?;
            if si == 0 {
                writeln!(o, "        <Coordinate DEF=\"{coord_def}\" point=\"{}\"/>", coords.join(", "))?;
            } else {
                writeln!(o, "        <Coordinate USE=\"{coord_def}\"/>")?;
            }
            writeln!(o, "        <TextureCoordinate point=\"{}\"/>", tc.join(", "))?;
            writeln!(o, "      </IndexedFaceSet>\n    </Shape>")?;
        }
        writeln!(o, "  </Transform>")?;
    }
    writeln!(o, "</Scene></X3D>")?;
    Ok(o)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_vrml() {
        let text = br#"#VRML V2.0 utf8
DEF Box01 Transform {
  translation 0 1 0
  children [
    Shape {
      appearance Appearance { material Material { diffuseColor 1 0 0 } }
      geometry IndexedFaceSet {
        coord Coordinate { point [ 0 0 0, 1 0 0, 1 1 0, 0 1 0 ] }
        coordIndex [ 0 1 2 3 -1 ]
      }
    }
  ]
}
"#;
        let out = import(text, None).unwrap();
        assert_eq!(out.scene.objects.len(), 1);
        assert_eq!(out.scene.objects[0].mesh.faces[0].v.len(), 4);
        assert!((out.scene.objects[0].location[1] - 1.0).abs() < 1e-6);
        assert_eq!(out.scene.materials[0].color[0], 1.0);
    }

    #[test]
    fn reads_x3d_xml() {
        let text = br#"<X3D><Scene><Transform translation="2 0 0"><Shape><IndexedTriangleSet index="0 1 2"><Coordinate point="0 0 0 1 0 0 0 1 0"/></IndexedTriangleSet></Shape></Transform></Scene></X3D>"#;
        let out = import(text, None).unwrap();
        assert_eq!(out.scene.objects[0].mesh.faces.len(), 1);
        assert!((out.scene.objects[0].location[0] - 2.0).abs() < 1e-6);
    }
}
