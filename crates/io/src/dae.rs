//! COLLADA 1.4/1.5 (.dae): triangles, polylists and polygons, node
//! hierarchy with matrix/translate/rotate/scale, common-profile materials
//! and image textures, unit and up axis. Written as COLLADA 1.4.1.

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

fn id_of(url: &str) -> &str {
    url.trim_start_matches('#')
}

struct Library<'a> {
    by_id: HashMap<String, &'a Element>,
}

impl<'a> Library<'a> {
    fn new(root: &'a Element) -> Self {
        let mut by_id = HashMap::new();
        fn walk<'a>(e: &'a Element, map: &mut HashMap<String, &'a Element>, depth: usize) {
            if depth > 200 {
                return;
            }
            if let Some(id) = e.attr("id") {
                map.entry(id.to_string()).or_insert(e);
            }
            for c in &e.children {
                walk(c, map, depth + 1);
            }
        }
        walk(root, &mut by_id, 0);
        Library { by_id }
    }

    fn get(&self, url: &str) -> Option<&'a Element> {
        self.by_id.get(id_of(url)).copied()
    }

    /// A source's float array and its stride.
    fn source(&self, url: &str) -> Option<(Vec<f32>, usize)> {
        let src = self.get(url)?;
        // <vertices> redirects to the POSITION source.
        if src.local() == "vertices" {
            let input = src.all("input").find(|i| i.attr("semantic") == Some("POSITION"))?;
            return self.source(input.attr("source")?);
        }
        let data = src.child("float_array")?.floats();
        let stride = src
            .at(&["technique_common", "accessor"])
            .and_then(|a| a.attr("stride"))
            .and_then(|s| s.parse().ok())
            .unwrap_or(3usize)
            .max(1);
        Some((data, stride))
    }
}

fn node_matrix(node: &Element) -> M4 {
    let mut m = I4;
    for t in &node.children {
        let v = t.floats();
        let step = match t.local() {
            "matrix" if v.len() >= 16 => {
                // Row-major in the file.
                let mut c = [0.0; 16];
                for r in 0..4 {
                    for k in 0..4 {
                        c[k * 4 + r] = v[r * 4 + k];
                    }
                }
                c
            }
            "translate" if v.len() >= 3 => translation([v[0], v[1], v[2]]),
            "rotate" if v.len() >= 4 => axis_angle([v[0], v[1], v[2]], v[3].to_radians()),
            "scale" if v.len() >= 3 => scaling([v[0], v[1], v[2]]),
            _ => continue,
        };
        m = mat_mul(&m, &step);
    }
    m
}

struct Effects<'a> {
    lib: &'a Library<'a>,
    base: Option<&'a Path>,
    materials: Vec<Material>,
    index: HashMap<String, u32>,
}

impl Effects<'_> {
    fn material(&mut self, url: &str) -> u32 {
        let key = id_of(url).to_string();
        if let Some(&i) = self.index.get(&key) {
            return i;
        }
        let mat_el = self.lib.get(url);
        let name = mat_el.and_then(|m| m.attr("name").or(m.attr("id"))).unwrap_or("Material");
        let mut m = Material::new(&clean_name(name, "Material"));
        let effect =
            mat_el.and_then(|e| e.child("instance_effect")).and_then(|i| i.attr("url")).and_then(|u| self.lib.get(u));
        if let Some(fx) = effect {
            let mut techs = Vec::new();
            fx.descendants("technique", &mut techs);
            for t in techs {
                let Some(shader) =
                    t.children.iter().find(|c| matches!(c.local(), "phong" | "lambert" | "blinn" | "constant"))
                else {
                    continue;
                };
                if let Some(d) = shader.child("diffuse") {
                    if let Some(c) = d.child("color") {
                        let v = c.floats();
                        if v.len() >= 3 {
                            m.color = [v[0], v[1], v[2], v.get(3).copied().unwrap_or(1.0)].map(|x| x.clamp(0.0, 1.0));
                        }
                    }
                    if let Some(tex) = d.child("texture").and_then(|t| t.attr("texture"))
                        && let Some((data, mime)) = self.image(fx, tex)
                    {
                        m.texture = Some(Arc::new(data));
                        m.texture_mime = mime;
                    }
                }
                if let Some(v) = shader.at(&["emission", "color"]).map(Element::floats).filter(|v| v.len() >= 3) {
                    m.emissive = [v[0], v[1], v[2]].map(|x| x.clamp(0.0, 1.0));
                }
                if let Some(v) =
                    shader.at(&["transparency", "float"]).map(Element::floats).and_then(|v| v.first().copied())
                {
                    // A_ONE (the default): 1 is opaque.
                    let inverted = shader.child("transparent").and_then(|t| t.attr("opaque")) == Some("RGB_ZERO");
                    m.color[3] = (if inverted { 1.0 - v } else { v }).clamp(0.0, 1.0);
                }
                if let Some(v) =
                    shader.at(&["shininess", "float"]).map(Element::floats).and_then(|v| v.first().copied())
                {
                    m.roughness = (1.0 - (v.max(0.0).sqrt() / 10.0)).clamp(0.0, 1.0);
                }
                break;
            }
        }
        self.materials.push(m);
        let i = (self.materials.len() - 1) as u32;
        self.index.insert(key, i);
        i
    }

    /// texture="sampler" -> newparam sampler2D -> surface -> image -> file.
    fn image(&self, fx: &Element, reference: &str) -> Option<(Vec<u8>, String)> {
        let mut params = Vec::new();
        fx.descendants("newparam", &mut params);
        let find = |sid: &str| params.iter().find(|p| p.attr("sid") == Some(sid)).copied();
        let mut image_id = reference.to_string();
        if let Some(sampler) = find(reference).and_then(|p| p.child("sampler2D")) {
            if let Some(src) = sampler.child("source") {
                if let Some(surface) = find(src.text.trim()).and_then(|p| p.child("surface")) {
                    image_id = surface.child("init_from").map(|i| i.text.trim().to_string()).unwrap_or_default();
                }
            } else if let Some(i) = sampler.at(&["instance_image"]).and_then(|i| i.attr("url")) {
                image_id = id_of(i).to_string();
            }
        }
        let image = self.lib.get(&image_id)?;
        let init = image.child("init_from")?;
        let file = init.child("ref").map_or(init.text.trim(), |r| r.text.trim());
        if let Some(data) =
            file.strip_prefix("data:").and_then(|d| d.split_once(";base64,")).and_then(|(_, b)| base64_decode(b).ok())
        {
            return image_kind(&data).map(|k| (data.clone(), format!("image/{k}")));
        }
        texture_near(self.base, file)
    }
}

fn read_mesh(lib: &Library, mesh_el: &Element, bindings: &HashMap<String, String>, fx: &mut Effects) -> Result<Mesh> {
    let mut mesh = Mesh::default();
    let mut weld: HashMap<(usize, usize), u32> = HashMap::new();
    for prim in &mesh_el.children {
        let kind = prim.local();
        if !matches!(kind, "triangles" | "polylist" | "polygons" | "trifans" | "tristrips") {
            continue;
        }
        let inputs: Vec<&Element> = prim.all("input").collect();
        let stride =
            inputs.iter().filter_map(|i| i.attr("offset").and_then(|o| o.parse::<usize>().ok())).max().unwrap_or(0) + 1;
        let mut position = None;
        let mut texcoord = None;
        let mut normal = None;
        for i in &inputs {
            let offset: usize = i.attr("offset").and_then(|o| o.parse().ok()).unwrap_or(0);
            let source = i.attr("source").unwrap_or("");
            match i.attr("semantic") {
                Some("VERTEX") | Some("POSITION") => position = lib.source(source).map(|s| (s, offset)),
                Some("TEXCOORD") if texcoord.is_none() => texcoord = lib.source(source).map(|s| (s, offset)),
                Some("NORMAL") if normal.is_none() => normal = lib.source(source).map(|s| (s, offset)),
                _ => {}
            }
        }
        let Some(((positions, pstride), poff)) = position else { continue };
        ensure!(pstride >= 3, "a COLLADA position source is too narrow");
        let material = prim
            .attr("material")
            .map(|sym| bindings.get(sym).map(String::as_str).unwrap_or(sym))
            .map(|url| fx.material(url))
            .unwrap_or(u32::MAX);
        // Polygons as lists of index tuples.
        let mut polygons: Vec<Vec<i64>> = Vec::new();
        match kind {
            "triangles" => {
                let p = prim.child("p").map(|p| xml::ints(&p.text)).unwrap_or_default();
                polygons.extend(p.chunks_exact(stride * 3).map(|c| c.to_vec()));
            }
            "polylist" => {
                let p = prim.child("p").map(|p| xml::ints(&p.text)).unwrap_or_default();
                let counts = prim.child("vcount").map(|v| xml::ints(&v.text)).unwrap_or_default();
                let mut at = 0usize;
                for c in counts {
                    let n = c.max(0) as usize * stride;
                    let Some(chunk) = p.get(at..at + n) else { break };
                    polygons.push(chunk.to_vec());
                    at += n;
                }
            }
            "polygons" => {
                for p in prim.all("p") {
                    polygons.push(xml::ints(&p.text));
                }
                for ph in prim.all("ph") {
                    if let Some(p) = ph.child("p") {
                        polygons.push(xml::ints(&p.text));
                    }
                }
            }
            _ => {
                for p in prim.all("p") {
                    let v = xml::ints(&p.text);
                    let n = v.len() / stride;
                    for k in 2..n {
                        let pick = |i: usize| v[i * stride..(i + 1) * stride].to_vec();
                        let tri = if kind == "trifans" {
                            [pick(0), pick(k - 1), pick(k)]
                        } else if k % 2 == 0 {
                            [pick(k - 2), pick(k - 1), pick(k)]
                        } else {
                            [pick(k - 1), pick(k - 2), pick(k)]
                        };
                        polygons.push(tri.concat());
                    }
                }
            }
        }
        for poly in polygons {
            let n = poly.len() / stride;
            if n < 3 {
                continue;
            }
            let mut v = Vec::with_capacity(n);
            let mut uv = Vec::with_capacity(n);
            let mut ok = true;
            for k in 0..n {
                let pi = poly[k * stride + poff];
                if pi < 0 || (pi as usize + 1) * pstride > positions.len() {
                    ok = false;
                    break;
                }
                let pi = pi as usize;
                let id = *weld.entry((pi, 0)).or_insert_with(|| {
                    mesh.push_vert([positions[pi * pstride], positions[pi * pstride + 1], positions[pi * pstride + 2]])
                });
                v.push(id);
                uv.push(match &texcoord {
                    Some(((t, ts), toff)) => {
                        let ti = poly[k * stride + toff].max(0) as usize;
                        if *ts >= 2 && ti * ts + 1 < t.len() { [t[ti * ts], t[ti * ts + 1]] } else { [0.0, 0.0] }
                    }
                    None => [0.0, 0.0],
                });
            }
            if !ok {
                continue;
            }
            let mut seen = v.clone();
            seen.sort_unstable();
            if seen.windows(2).any(|w| w[0] == w[1]) {
                continue;
            }
            let smooth = match &normal {
                Some(((nd, ns), noff)) if *ns >= 3 => {
                    let pts: Vec<V3> = v.iter().map(|&i| mesh.verts[i as usize]).collect();
                    let fnormal = modeling::mesh::newell(&pts);
                    (0..n).any(|k| {
                        let ni = poly[k * stride + noff].max(0) as usize;
                        ni * ns + 2 < nd.len()
                            && dot(norm([nd[ni * ns], nd[ni * ns + 1], nd[ni * ns + 2]]), fnormal) < 0.9995
                    })
                }
                _ => false,
            };
            mesh.faces.push(Face { v, uv, material, smooth });
        }
    }
    ensure!(mesh.verts.len() <= MAX_VERTS, "the COLLADA model has too many vertices");
    Ok(mesh)
}

pub fn import(bytes: &[u8], base: Option<&Path>) -> Result<Imported> {
    ensure!(bytes.len() <= 1 << 30, "the COLLADA file is too large");
    let root = xml::parse(bytes)?;
    ensure!(root.local() == "COLLADA", "this is not a COLLADA file");
    let lib = Library::new(&root);
    let mut fx = Effects { lib: &lib, base, materials: Vec::new(), index: HashMap::new() };
    let mut parts = Vec::new();
    let mut notes = Vec::new();
    let scene_url = root.at(&["scene", "instance_visual_scene"]).and_then(|i| i.attr("url"));
    let visual = scene_url.and_then(|u| lib.get(u)).or_else(|| root.at(&["library_visual_scenes", "visual_scene"]));
    let mut cache: HashMap<String, Mesh> = HashMap::new();
    let mut instance = |geom_url: &str,
                        bindings: &HashMap<String, String>,
                        world: M4,
                        name: &str,
                        parts: &mut Vec<Part>|
     -> Result<()> {
        let Some(geom) = lib.get(geom_url) else { return Ok(()) };
        let Some(mesh_el) = geom.child("mesh") else { return Ok(()) };
        let key = format!("{geom_url}|{bindings:?}");
        let mesh = match cache.get(&key) {
            Some(m) => m.clone(),
            None => {
                let m = read_mesh(&lib, mesh_el, bindings, &mut fx)?;
                cache.insert(key, m.clone());
                m
            }
        };
        if !mesh.faces.is_empty() {
            let name = if name.is_empty() { geom.attr("name").or(geom.attr("id")).unwrap_or("Object") } else { name };
            parts.push(Part { name: clean_name(name, "Object"), mesh, world });
        }
        Ok(())
    };
    fn bindings(inst: &Element) -> HashMap<String, String> {
        let mut out = HashMap::new();
        let mut list = Vec::new();
        inst.descendants("instance_material", &mut list);
        for m in list {
            if let (Some(sym), Some(target)) = (m.attr("symbol"), m.attr("target")) {
                out.insert(sym.to_string(), target.to_string());
            }
        }
        out
    }
    match visual {
        Some(vs) => {
            let mut stack: Vec<(&Element, M4, usize)> = vs.all("node").map(|n| (n, I4, 0)).collect();
            stack.reverse();
            let mut skinned = false;
            while let Some((node, parent, depth)) = stack.pop() {
                ensure!(depth < 128, "the COLLADA hierarchy is too deep");
                let world = mat_mul(&parent, &node_matrix(node));
                let name = node.attr("name").or(node.attr("id")).unwrap_or("");
                for g in node.all("instance_geometry") {
                    instance(g.attr("url").unwrap_or(""), &bindings(g), world, name, &mut parts)?;
                }
                for c in node.all("instance_controller") {
                    skinned = true;
                    // Use the controller's bind-pose mesh.
                    if let Some(skin) = c.attr("url").and_then(|u| lib.get(u)).and_then(|ctl| ctl.child("skin")) {
                        let shape =
                            skin.child("bind_shape_matrix").map(|m| m.floats()).filter(|v| v.len() >= 16).map(|v| {
                                let mut c = [0.0; 16];
                                for r in 0..4 {
                                    for k in 0..4 {
                                        c[k * 4 + r] = v[r * 4 + k];
                                    }
                                }
                                c
                            });
                        instance(
                            skin.attr("source").unwrap_or(""),
                            &bindings(c),
                            mat_mul(&world, &shape.unwrap_or(I4)),
                            name,
                            &mut parts,
                        )?;
                    }
                }
                for inst in node.all("instance_node") {
                    if let Some(n) = inst.attr("url").and_then(|u| lib.get(u)) {
                        stack.push((n, world, depth + 1));
                    }
                }
                for child in node.all("node").collect::<Vec<_>>().into_iter().rev() {
                    stack.push((child, world, depth + 1));
                }
            }
            if skinned {
                notes.push("skinned meshes come in their bind pose; bones are not imported".into());
            }
        }
        None => {
            for g in root.at(&["library_geometries"]).into_iter().flat_map(|l| l.all("geometry")) {
                let url = format!("#{}", g.attr("id").unwrap_or(""));
                instance(&url, &HashMap::new(), I4, "", &mut parts)?;
            }
        }
    }
    if root.child("library_animations").is_some_and(|a| !a.children.is_empty()) {
        notes.push("animations are not imported".into());
    }
    let unit = root
        .at(&["asset", "unit"])
        .and_then(|u| u.attr("meter"))
        .and_then(|m| m.parse::<f32>().ok())
        .filter(|m| m.is_finite() && *m > 0.0)
        .unwrap_or(1.0);
    let turn = match root.at(&["asset", "up_axis"]).map(|u| u.text.trim().to_string()).as_deref() {
        Some("Z_UP") => Some(Z_TO_Y),
        // X up: X -> Y, Y -> -X.
        Some("X_UP") => Some([0.0, 1.0, 0.0, 0.0, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0]),
        Some(_) => Some(I4),
        None => None,
    };
    let scene = scene_from(parts, fx.materials)?;
    Ok(Imported { scene, notes, turn, unit })
}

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
    writeln!(o, r#"<?xml version="1.0" encoding="utf-8"?>"#)?;
    writeln!(o, r#"<COLLADA xmlns="http://www.collada.org/2005/11/COLLADASchema" version="1.4.1">"#)?;
    writeln!(
        o,
        "  <asset><contributor><authoring_tool>Cascade Studio</authoring_tool></contributor><unit name=\"meter\" meter=\"1\"/><up_axis>{}</up_axis></asset>",
        if up == Up::Z { "Z_UP" } else { "Y_UP" }
    )?;
    let mat_ids: Vec<String> = scene.materials.iter().map(|m| ident(&m.name, &mut used)).collect();
    if !texture_names.is_empty() {
        writeln!(o, "  <library_images>")?;
        for (i, file) in texture_names {
            writeln!(
                o,
                "    <image id=\"{}-image\" name=\"{}\"><init_from>{}</init_from></image>",
                mat_ids[*i],
                mat_ids[*i],
                xml_escape(file)
            )?;
        }
        writeln!(o, "  </library_images>")?;
    }
    writeln!(o, "  <library_effects>")?;
    for (i, m) in scene.materials.iter().enumerate() {
        let id = &mat_ids[i];
        writeln!(o, "    <effect id=\"{id}-effect\"><profile_COMMON>")?;
        let textured = texture_names.contains_key(&i);
        if textured {
            writeln!(
                o,
                "      <newparam sid=\"{id}-surface\"><surface type=\"2D\"><init_from>{id}-image</init_from></surface></newparam>"
            )?;
            writeln!(
                o,
                "      <newparam sid=\"{id}-sampler\"><sampler2D><source>{id}-surface</source></sampler2D></newparam>"
            )?;
        }
        writeln!(o, "      <technique sid=\"common\"><phong>")?;
        writeln!(
            o,
            "        <emission><color sid=\"emission\">{} {} {} 1</color></emission>",
            num(m.emissive[0]),
            num(m.emissive[1]),
            num(m.emissive[2])
        )?;
        if textured {
            writeln!(o, "        <diffuse><texture texture=\"{id}-sampler\" texcoord=\"UVMap\"/></diffuse>")?;
        } else {
            writeln!(
                o,
                "        <diffuse><color sid=\"diffuse\">{} {} {} {}</color></diffuse>",
                num(m.color[0]),
                num(m.color[1]),
                num(m.color[2]),
                num(m.color[3])
            )?;
        }
        writeln!(
            o,
            "        <shininess><float sid=\"shininess\">{}</float></shininess>",
            num(((1.0 - m.roughness) * 10.0).powi(2))
        )?;
        writeln!(o, "        <transparency><float sid=\"transparency\">{}</float></transparency>", num(m.color[3]))?;
        writeln!(o, "      </phong></technique>")?;
        writeln!(o, "    </profile_COMMON></effect>")?;
    }
    writeln!(o, "  </library_effects>")?;
    writeln!(o, "  <library_materials>")?;
    for (i, m) in scene.materials.iter().enumerate() {
        writeln!(
            o,
            "    <material id=\"{}-material\" name=\"{}\"><instance_effect url=\"#{}-effect\"/></material>",
            mat_ids[i],
            xml_escape(&m.name),
            mat_ids[i]
        )?;
    }
    writeln!(o, "  </library_materials>")?;
    writeln!(o, "  <library_geometries>")?;
    let mut geom_ids = Vec::new();
    for it in &items {
        let gid = ident(&format!("{}-mesh", it.object.name), &mut used);
        let m = &it.mesh;
        let normals = corner_normals(m);
        writeln!(o, "    <geometry id=\"{gid}\" name=\"{}\"><mesh>", xml_escape(&it.object.name))?;
        let pos: Vec<String> = m.verts.iter().flat_map(|p| p.iter().map(|&x| num(x))).collect();
        writeln!(
            o,
            "      <source id=\"{gid}-positions\"><float_array id=\"{gid}-positions-array\" count=\"{}\">{}</float_array><technique_common><accessor source=\"#{gid}-positions-array\" count=\"{}\" stride=\"3\"><param name=\"X\" type=\"float\"/><param name=\"Y\" type=\"float\"/><param name=\"Z\" type=\"float\"/></accessor></technique_common></source>",
            pos.len(),
            pos.join(" "),
            m.verts.len()
        )?;
        let corners: usize = m.faces.iter().map(|f| f.v.len()).sum();
        let nrm: Vec<String> = normals.iter().flatten().flat_map(|n| n.iter().map(|&x| num(x))).collect();
        writeln!(
            o,
            "      <source id=\"{gid}-normals\"><float_array id=\"{gid}-normals-array\" count=\"{}\">{}</float_array><technique_common><accessor source=\"#{gid}-normals-array\" count=\"{corners}\" stride=\"3\"><param name=\"X\" type=\"float\"/><param name=\"Y\" type=\"float\"/><param name=\"Z\" type=\"float\"/></accessor></technique_common></source>",
            nrm.len(),
            nrm.join(" ")
        )?;
        let uv: Vec<String> = m.faces.iter().flat_map(|f| f.uv.iter().flat_map(|u| [num(u[0]), num(u[1])])).collect();
        writeln!(
            o,
            "      <source id=\"{gid}-map\"><float_array id=\"{gid}-map-array\" count=\"{}\">{}</float_array><technique_common><accessor source=\"#{gid}-map-array\" count=\"{corners}\" stride=\"2\"><param name=\"S\" type=\"float\"/><param name=\"T\" type=\"float\"/></accessor></technique_common></source>",
            uv.len(),
            uv.join(" ")
        )?;
        writeln!(
            o,
            "      <vertices id=\"{gid}-vertices\"><input semantic=\"POSITION\" source=\"#{gid}-positions\"/></vertices>"
        )?;
        // One polylist per material.
        let mut corner_base = Vec::with_capacity(m.faces.len());
        let mut c = 0usize;
        for f in &m.faces {
            corner_base.push(c);
            c += f.v.len();
        }
        let mut mats: Vec<u32> = m.faces.iter().map(|f| f.material).collect();
        mats.sort_unstable();
        mats.dedup();
        for mat in mats {
            let faces: Vec<usize> = (0..m.faces.len()).filter(|&f| m.faces[f].material == mat).collect();
            let vcount: Vec<String> = faces.iter().map(|&f| m.faces[f].v.len().to_string()).collect();
            let mut p = String::new();
            for &f in &faces {
                for (k, v) in m.faces[f].v.iter().enumerate() {
                    let ci = corner_base[f] + k;
                    write!(p, "{v} {ci} {ci} ")?;
                }
            }
            let sym = mat_ids.get(mat as usize).cloned().unwrap_or_else(|| "default".into());
            writeln!(
                o,
                "      <polylist material=\"{sym}-material\" count=\"{}\"><input semantic=\"VERTEX\" source=\"#{gid}-vertices\" offset=\"0\"/><input semantic=\"NORMAL\" source=\"#{gid}-normals\" offset=\"1\"/><input semantic=\"TEXCOORD\" source=\"#{gid}-map\" offset=\"2\" set=\"0\"/><vcount>{}</vcount><p>{}</p></polylist>",
                faces.len(),
                vcount.join(" "),
                p.trim_end()
            )?;
        }
        writeln!(o, "    </mesh></geometry>")?;
        geom_ids.push(gid);
    }
    writeln!(o, "  </library_geometries>")?;
    writeln!(o, "  <library_visual_scenes><visual_scene id=\"Scene\" name=\"Scene\">")?;
    for (it, gid) in items.iter().zip(&geom_ids) {
        let nid = ident(&it.object.name, &mut used);
        let w = it.world;
        let rows: Vec<String> = (0..4).flat_map(|r| (0..4).map(move |k| num(w[k * 4 + r]))).collect();
        writeln!(
            o,
            "    <node id=\"{nid}\" name=\"{}\" type=\"NODE\"><matrix sid=\"transform\">{}</matrix><instance_geometry url=\"#{gid}\" name=\"{}\"><bind_material><technique_common>",
            xml_escape(&it.object.name),
            rows.join(" "),
            xml_escape(&it.object.name)
        )?;
        let mut mats: Vec<u32> = it.mesh.faces.iter().map(|f| f.material).collect();
        mats.sort_unstable();
        mats.dedup();
        for mat in mats {
            if let Some(id) = mat_ids.get(mat as usize) {
                writeln!(
                    o,
                    "      <instance_material symbol=\"{id}-material\" target=\"#{id}-material\"><bind_vertex_input semantic=\"UVMap\" input_semantic=\"TEXCOORD\" input_set=\"0\"/></instance_material>"
                )?;
            }
        }
        writeln!(o, "    </technique_common></bind_material></instance_geometry></node>")?;
    }
    writeln!(o, "  </visual_scene></library_visual_scenes>")?;
    writeln!(o, "  <scene><instance_visual_scene url=\"#Scene\"/></scene>")?;
    writeln!(o, "</COLLADA>")?;
    Ok(o)
}
