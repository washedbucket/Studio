//! The editor the Studio interface drives: the scene, the active object and selection, undo, and the commands the
//! interface calls by name, each returning the updated geometry for the viewport.

use crate::bevel;
use crate::boolean::{self, Operation};
use crate::bridge;
use crate::cut;
use crate::frame::{self, Section};
use crate::math::*;
use crate::mesh::{Mesh, Topology};
use crate::modifiers::{self, Modifier};
use crate::ops::{self, Delete, Merge};
use crate::primitives::Primitive;
use crate::scene::{Material, Object, Scene, Slot};
use crate::sculpt::{self, Brush};
use crate::select::{self, Combine, Items, Mode, Selection};
use crate::uv;
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Clone)]
struct Snapshot {
    objects: Vec<Arc<Object>>,
    materials: Vec<Material>,
    next: u32,
    active: Option<u32>,
    selected: BTreeSet<u32>,
    editing: bool,
    sel: Selection,
}

struct Drag {
    pre: Snapshot,
    weights: Option<Vec<f32>>,
}

pub struct Editor {
    pub scene: Scene,
    pub active: Option<u32>,
    pub selected: BTreeSet<u32>,
    pub editing: bool,
    pub sel: Selection,
    pub uv_view: bool,
    pub path: Option<String>,
    pub modified: bool,
    undo: Vec<Snapshot>,
    redo: Vec<Snapshot>,
    drag: Option<Drag>,
    sent: BTreeMap<u32, u64>,
    sent_textures: BTreeMap<usize, usize>,
    serial: u64,
    message: String,
    pub notes: Vec<Value>,
    /// Play mode's camera and log, set by the session while a game runs.
    pub play: Value,
    /// Meshes drawn instead of the objects' own, such as a posed skeleton, with the bones' ends. Any editing call
    /// drops them.
    posed: BTreeMap<u32, (Mesh, Value)>,
}

fn arg<T: for<'de> Deserialize<'de>>(args: &Value) -> Result<T> {
    serde_json::from_value(args.clone()).map_err(|e| anyhow!("bad arguments: {e}"))
}

fn vec3(v: &Value, name: &str) -> Result<V3> {
    let a = v.get(name).and_then(Value::as_array).with_context(|| format!("{name} is missing"))?;
    ensure!(a.len() == 3, "{name} needs three numbers");
    let mut out = [0.0; 3];
    for (slot, item) in out.iter_mut().zip(a) {
        *slot = item.as_f64().with_context(|| format!("{name} needs numbers"))? as f32;
    }
    ensure!(finite3(out), "{name} has invalid numbers");
    Ok(out)
}

fn opt_vec3(v: &Value, name: &str) -> Result<Option<V3>> {
    if v.get(name).is_none_or(Value::is_null) { Ok(None) } else { vec3(v, name).map(Some) }
}

impl Editor {
    pub fn new() -> Self {
        let mut e = Editor {
            scene: Scene::default(),
            active: None,
            selected: BTreeSet::new(),
            editing: false,
            sel: Selection::default(),
            uv_view: false,
            path: None,
            modified: false,
            undo: Vec::new(),
            redo: Vec::new(),
            drag: None,
            sent: BTreeMap::new(),
            sent_textures: BTreeMap::new(),
            serial: 1,
            message: String::new(),
            notes: Vec::new(),
            play: Value::Null,
            posed: BTreeMap::new(),
        };
        e.reset();
        e
    }

    pub fn reset(&mut self) {
        self.scene = Scene::default();
        self.scene.materials.push(Material::new("Material"));
        self.active = None;
        self.selected.clear();
        self.editing = false;
        self.sel = Selection::default();
        self.undo.clear();
        self.redo.clear();
        self.drag = None;
        self.path = None;
        self.modified = false;
        self.sent.clear();
        self.sent_textures.clear();
        let cube = Primitive::Cube { size: 2.0 }.build().unwrap_or_default();
        let id = self.add_object("Cube", cube);
        self.active = Some(id);
        self.selected.insert(id);
        self.undo.clear();
        self.modified = false;
    }

    pub fn replace_scene(&mut self, mut scene: Scene, path: Option<String>) {
        if scene.materials.is_empty() {
            scene.materials.push(Material::new("Material"));
        }
        self.scene = scene;
        for o in self.scene.objects.iter_mut() {
            Arc::make_mut(o).version = self.serial;
            self.serial += 1;
        }
        self.active = self.scene.objects.first().map(|o| o.id);
        self.selected = self.active.into_iter().collect();
        self.editing = false;
        self.sel = Selection::default();
        self.undo.clear();
        self.redo.clear();
        self.drag = None;
        self.path = path;
        self.modified = false;
        self.sent.clear();
        self.sent_textures.clear();
    }

    pub fn merge_scene(&mut self, scene: Scene) -> Result<()> {
        ensure!(self.scene.materials.len() + scene.materials.len() <= 256, "there are too many materials");
        let pre = self.snapshot();
        let offset = self.scene.materials.len() as u32;
        self.scene.materials.extend(scene.materials);
        let mut fresh = BTreeSet::new();
        for source in scene.objects {
            let mut mesh = source.mesh.clone();
            for f in mesh.faces.iter_mut() {
                f.material += offset;
            }
            let id = self.add_object(&source.name, mesh);
            let index = self.index(id)?;
            let o = self.touch(index);
            o.location = source.location;
            o.rotation = source.rotation;
            o.scale = source.scale;
            o.game = source.game.clone();
            fresh.insert(id);
        }
        self.editing = false;
        self.sel.clear();
        self.active = fresh.iter().next().copied();
        self.selected = fresh;
        self.commit(pre);
        Ok(())
    }

    /// Stores an object's game settings, undoably.
    pub fn set_game(&mut self, id: u32, data: Value) -> Result<()> {
        self.pose(BTreeMap::new());
        let index = self.index(id)?;
        let pre = self.snapshot();
        self.touch(index).game = data;
        self.commit(pre);
        Ok(())
    }

    pub fn add_object(&mut self, name: &str, mesh: Mesh) -> u32 {
        let id = self.scene.next + 1;
        self.scene.next = id;
        let name = self.scene.unique_name(name);
        let object = Object {
            id,
            name,
            mesh,
            location: [0.0; 3],
            rotation: [0.0; 3],
            scale: [1.0; 3],
            modifiers: Vec::new(),
            visible: true,
            game: Default::default(),
            version: self.serial,
        };
        self.serial += 1;
        self.scene.objects.push(Arc::new(object));
        id
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            objects: self.scene.objects.clone(),
            materials: self.scene.materials.clone(),
            next: self.scene.next,
            active: self.active,
            selected: self.selected.clone(),
            editing: self.editing,
            sel: self.sel.clone(),
        }
    }

    fn restore(&mut self, s: Snapshot) {
        self.scene.objects = s.objects;
        self.scene.materials = s.materials;
        self.scene.next = s.next;
        self.active = s.active;
        self.selected = s.selected;
        self.editing = s.editing;
        self.sel = s.sel;
    }

    fn commit(&mut self, pre: Snapshot) {
        self.undo.push(pre);
        self.redo.clear();
        self.modified = true;
        let weight = self.scene.bytes().max(1);
        while self.undo.len() > 200 || (self.undo.len() > 8 && self.undo.len() * weight > 3_000_000_000) {
            self.undo.remove(0);
        }
    }

    fn finish_drag(&mut self) {
        if let Some(d) = self.drag.take() {
            self.commit(d.pre);
        }
    }

    fn index(&self, id: u32) -> Result<usize> {
        self.scene.find(id).with_context(|| "that object no longer exists")
    }

    fn active_index(&self) -> Result<usize> {
        self.index(self.active.context("there is no active object")?)
    }

    fn touch(&mut self, index: usize) -> &mut Object {
        self.serial += 1;
        let serial = self.serial;
        let o = Arc::make_mut(&mut self.scene.objects[index]);
        o.version = serial;
        o
    }

    fn edit_mesh<R>(&mut self, op: impl FnOnce(&mut Mesh, &mut Selection) -> Result<R>) -> Result<R> {
        ensure!(self.editing, "enter Edit Mode first");
        let index = self.active_index()?;
        let pre = self.snapshot();
        let mut mesh = self.scene.objects[index].mesh.clone();
        let mut sel = self.sel.clone();
        let out = op(&mut mesh, &mut sel)?;
        ensure!(mesh.valid(), "the operation produced an invalid mesh");
        let topo = Topology::build(&mesh);
        sel.flush(&mesh, &topo);
        self.touch(index).mesh = mesh;
        self.sel = sel;
        self.commit(pre);
        Ok(out)
    }

    fn topology(&self) -> Result<(Topology, usize)> {
        let index = self.active_index()?;
        Ok((Topology::build(&self.scene.objects[index].mesh), index))
    }

    pub fn call(&mut self, name: &str, args: Value) -> Result<Vec<u8>> {
        self.pose(BTreeMap::new());
        if name != "transform" {
            self.finish_drag();
        }
        self.message.clear();
        self.notes.clear();
        match name {
            "state" => {}
            // A fresh view (e.g. the UI reloaded) needs every mesh and texture again.
            "resync" => {
                self.sent.clear();
                self.sent_textures.clear();
            }
            "new" => self.reset(),
            "add" => self.add(&args)?,
            "mode" => self.mode(&args)?,
            "select" => self.select(&args)?,
            "select_all" => self.select_all(&args)?,
            "transform" => self.transform(&args)?,
            "edit" => self.edit(&args)?,
            "object" => self.object(&args)?,
            "modifier" => self.modifier(&args)?,
            "material" => self.material(&args)?,
            "uv" => self.uv(&args)?,
            "sculpt" => self.sculpt(&args)?,
            "undo" => self.step_history(true),
            "redo" => self.step_history(false),
            other => bail!("unknown command {other}"),
        }
        Ok(self.reply())
    }

    fn step_history(&mut self, back: bool) {
        let now = self.snapshot();
        let from = if back { self.undo.pop() } else { self.redo.pop() };
        match from {
            Some(s) => {
                if back {
                    self.redo.push(now);
                } else {
                    self.undo.push(now);
                }
                self.restore(s);
                self.modified = true;
            }
            None => self.message = if back { "nothing to undo".into() } else { "nothing to redo".into() },
        }
    }

    fn add(&mut self, args: &Value) -> Result<()> {
        let primitive: Primitive = arg(args)?;
        let mut mesh = primitive.build()?;
        // New geometry goes to the 3D cursor when one is given.
        let at = opt_vec3(args, "location")?;
        if self.editing
            && let (Some(at), Ok(index)) = (at, self.active_index())
            && let Some(inv) = invert(&self.scene.objects[index].matrix())
        {
            for v in mesh.verts.iter_mut() {
                *v = transform_point(&inv, add(at, *v));
            }
        }
        if self.editing {
            let name = primitive.name();
            return self.edit_mesh(|m, sel| {
                let base = m.append(&mesh);
                sel.clear();
                sel.mode = Mode::Face;
                sel.faces = (m.faces.len() - mesh.faces.len()..m.faces.len()).map(|f| f as u32).collect();
                let _ = (base, name);
                Ok(())
            });
        }
        let pre = self.snapshot();
        for f in mesh.faces.iter_mut() {
            f.material = 0;
        }
        let id = self.add_object(primitive.name(), mesh);
        if let (Some(at), Some(i)) = (at, self.scene.find(id)) {
            let mut o = (*self.scene.objects[i]).clone();
            o.location = at;
            self.scene.objects[i] = std::sync::Arc::new(o);
        }
        self.active = Some(id);
        self.selected = BTreeSet::from([id]);
        self.commit(pre);
        Ok(())
    }

    fn mode(&mut self, args: &Value) -> Result<()> {
        if let Some(m) = args.get("mode").and_then(Value::as_str) {
            match m {
                "object" => {
                    self.editing = false;
                    self.uv_view = false;
                    self.sel.clear();
                }
                "edit" => {
                    let index = self.active_index()?;
                    self.editing = true;
                    let topo = Topology::build(&self.scene.objects[index].mesh);
                    self.sel.flush(&self.scene.objects[index].mesh, &topo);
                }
                other => bail!("unknown mode {other}"),
            }
        }
        if let Some(s) = args.get("select").and_then(Value::as_str) {
            let mode: Mode = serde_json::from_value(json!(s)).map_err(|_| anyhow!("unknown selection mode {s}"))?;
            if self.editing {
                let index = self.active_index()?;
                let mesh = &self.scene.objects[index].mesh;
                let topo = Topology::build(mesh);
                self.sel.set_mode(mode, mesh, &topo);
            } else {
                self.sel.mode = mode;
            }
        }
        if let Some(v) = args.get("uv").and_then(Value::as_bool) {
            self.uv_view = v;
        }
        Ok(())
    }

    fn select(&mut self, args: &Value) -> Result<()> {
        if !self.editing {
            let ids: Vec<u32> = args.get("ids").map(arg).transpose()?.unwrap_or_default();
            let how: Combine = args.get("how").map(arg).transpose()?.unwrap_or(Combine::Set);
            if how == Combine::Set {
                self.selected.clear();
            }
            for id in ids {
                if self.scene.find(id).is_none() {
                    continue;
                }
                match how {
                    Combine::Remove => {
                        self.selected.remove(&id);
                    }
                    Combine::Toggle => {
                        if !self.selected.remove(&id) {
                            self.selected.insert(id);
                            self.active = Some(id);
                        }
                    }
                    _ => {
                        self.selected.insert(id);
                        self.active = Some(id);
                    }
                }
            }
            if self.active.is_some_and(|a| !self.selected.contains(&a)) {
                self.active = self.selected.iter().next().copied();
            }
            return Ok(());
        }
        let how: Combine = args.get("how").map(arg).transpose()?.unwrap_or(Combine::Set);
        let items: Items = arg(args)?;
        if let Some(m) = args.get("mode").and_then(Value::as_str) {
            let mode: Mode = serde_json::from_value(json!(m)).map_err(|_| anyhow!("unknown selection mode"))?;
            let index = self.active_index()?;
            let mesh = &self.scene.objects[index].mesh;
            let topo = Topology::build(mesh);
            self.sel.set_mode(mode, mesh, &topo);
        }
        let index = self.active_index()?;
        let mesh = &self.scene.objects[index].mesh;
        let topo = Topology::build(mesh);
        self.sel.apply(mesh, &topo, how, &items);
        Ok(())
    }

    fn select_all(&mut self, args: &Value) -> Result<()> {
        let action = args.get("action").and_then(Value::as_str).unwrap_or("all");
        if !self.editing {
            match action {
                "none" => self.selected.clear(),
                "invert" => {
                    let all: BTreeSet<u32> = self.scene.objects.iter().map(|o| o.id).collect();
                    self.selected = all.difference(&self.selected).copied().collect();
                }
                _ => self.selected = self.scene.objects.iter().filter(|o| o.visible).map(|o| o.id).collect(),
            }
            if self.active.is_none_or(|a| !self.selected.contains(&a)) {
                self.active = self.selected.iter().next().copied().or(self.active);
            }
            return Ok(());
        }
        let (topo, index) = self.topology()?;
        let mesh = &self.scene.objects[index].mesh;
        match action {
            "all" => self.sel.select_all(mesh, &topo),
            "none" => self.sel.clear(),
            "invert" => self.sel.invert(mesh, &topo),
            "grow" => self.sel.grow(mesh, &topo),
            "shrink" => self.sel.shrink(mesh, &topo),
            "linked" => self.sel.linked(mesh, &topo),
            "loop" | "ring" => {
                let edge = args.get("edge").and_then(Value::as_u64).context("pick an edge")? as usize;
                ensure!(edge < topo.edges.len(), "that edge is gone");
                let list = if action == "loop" {
                    select::edge_loop(mesh, &topo, edge)
                } else {
                    select::edge_ring(mesh, &topo, edge)
                };
                let how: Combine = args.get("how").map(arg).transpose()?.unwrap_or(Combine::Set);
                if self.sel.mode != Mode::Edge {
                    self.sel.set_mode(Mode::Edge, mesh, &topo);
                }
                let items = Items { edges: list.into_iter().map(|e| e as u32).collect(), ..Default::default() };
                self.sel.apply(mesh, &topo, how, &items);
            }
            other => bail!("unknown selection action {other}"),
        }
        Ok(())
    }

    fn transform(&mut self, args: &Value) -> Result<()> {
        if args.get("cancel").and_then(Value::as_bool).unwrap_or(false) {
            if let Some(d) = self.drag.take() {
                self.restore(d.pre);
            }
            return Ok(());
        }
        let kind = args.get("kind").and_then(Value::as_str).context("transform needs a kind")?;
        let commit = args.get("commit").and_then(Value::as_bool).unwrap_or(false);
        let pivot = opt_vec3(args, "pivot")?.unwrap_or([0.0; 3]);
        let vector = opt_vec3(args, "vector")?.unwrap_or(if kind == "scale" { [1.0; 3] } else { [0.0; 3] });
        let axis = opt_vec3(args, "axis")?.unwrap_or([0.0, 1.0, 0.0]);
        let angle = args.get("angle").and_then(Value::as_f64).unwrap_or(0.0) as f32;
        ensure!(angle.is_finite(), "invalid angle");
        ensure!(["move", "rotate", "scale"].contains(&kind), "unknown transform {kind}");
        if kind == "scale" {
            ensure!(vector.iter().all(|s| s.abs() < 1e6), "scale is too large");
        }
        let world = |p: V3| -> V3 {
            match kind {
                "move" => add(p, vector),
                "rotate" => add(pivot, rotate_axis(sub(p, pivot), axis, angle.to_radians())),
                _ => add(
                    pivot,
                    [(p[0] - pivot[0]) * vector[0], (p[1] - pivot[1]) * vector[1], (p[2] - pivot[2]) * vector[2]],
                ),
            }
        };
        if self.drag.is_none() {
            let pre = self.snapshot();
            let weights = if self.editing { self.proportional(args)? } else { None };
            self.drag = Some(Drag { pre, weights });
        }
        let drag = self.drag.as_ref().unwrap();
        if self.editing {
            let index = self.active_index()?;
            let base_obj = drag
                .pre
                .objects
                .iter()
                .find(|o| Some(o.id) == self.active)
                .context("the edited object is gone")?
                .clone();
            let m = base_obj.matrix();
            let inv = invert(&m).context("the object has a degenerate scale")?;
            let weights = drag.weights.clone();
            let moving: Vec<u32> = if let Some(w) = &weights {
                (0..base_obj.mesh.verts.len() as u32).filter(|&v| w[v as usize] > 0.0).collect()
            } else {
                self.sel.verts.iter().copied().collect()
            };
            let mut verts = base_obj.mesh.verts.clone();
            for v in moving {
                let p = base_obj.mesh.verts[v as usize];
                let target = transform_point(&inv, world(transform_point(&m, p)));
                let w = weights.as_ref().map_or(1.0, |w| w[v as usize]);
                verts[v as usize] = lerp(p, target, w);
            }
            ensure!(verts.iter().all(|p| finite3(*p)), "the transform produced invalid numbers");
            self.touch(index).mesh.verts = verts;
        } else {
            let ids: Vec<u32> = self.selected.iter().copied().collect();
            ensure!(!ids.is_empty(), "select an object first");
            let bases: Vec<Arc<Object>> = drag.pre.objects.iter().filter(|o| ids.contains(&o.id)).cloned().collect();
            for base in bases {
                let index = self.index(base.id)?;
                let (loc, rot, scl) = match kind {
                    "move" => (add(base.location, vector), base.rotation, base.scale),
                    "rotate" => {
                        let q = quat_mul(axis_quat(axis, angle), euler_quat(base.rotation));
                        (
                            add(pivot, rotate_axis(sub(base.location, pivot), axis, angle.to_radians())),
                            quat_euler(q),
                            base.scale,
                        )
                    }
                    _ => (
                        world(base.location),
                        base.rotation,
                        [base.scale[0] * vector[0], base.scale[1] * vector[1], base.scale[2] * vector[2]],
                    ),
                };
                let o = self.touch(index);
                o.location = loc;
                o.rotation = rot;
                o.scale = scl;
            }
        }
        if commit {
            self.finish_drag();
        }
        Ok(())
    }

    fn proportional(&self, args: &Value) -> Result<Option<Vec<f32>>> {
        let Some(p) = args.get("proportional").filter(|p| !p.is_null()) else { return Ok(None) };
        let radius = p.get("radius").and_then(Value::as_f64).unwrap_or(1.0) as f32;
        ensure!(radius.is_finite() && radius > 0.0, "the influence radius must be positive");
        let falloff = p.get("falloff").and_then(Value::as_str).unwrap_or("smooth");
        let index = self.active_index()?;
        let obj = &self.scene.objects[index];
        let m = obj.matrix();
        let selected: Vec<V3> =
            self.sel.verts.iter().map(|&v| transform_point(&m, obj.mesh.verts[v as usize])).collect();
        if selected.is_empty() {
            return Ok(None);
        }
        let cell = radius;
        let mut grid: BTreeMap<[i64; 3], Vec<V3>> = BTreeMap::new();
        for p in &selected {
            grid.entry([(p[0] / cell).floor() as i64, (p[1] / cell).floor() as i64, (p[2] / cell).floor() as i64])
                .or_default()
                .push(*p);
        }
        let mut weights = vec![0.0f32; obj.mesh.verts.len()];
        for (i, p) in obj.mesh.verts.iter().enumerate() {
            if self.sel.verts.contains(&(i as u32)) {
                weights[i] = 1.0;
                continue;
            }
            let w = transform_point(&m, *p);
            let k = [(w[0] / cell).floor() as i64, (w[1] / cell).floor() as i64, (w[2] / cell).floor() as i64];
            let mut best = f32::MAX;
            for dx in -1..=1 {
                for dy in -1..=1 {
                    for dz in -1..=1 {
                        if let Some(list) = grid.get(&[k[0] + dx, k[1] + dy, k[2] + dz]) {
                            for q in list {
                                best = best.min(len(sub(w, *q)));
                            }
                        }
                    }
                }
            }
            if best < radius {
                let t = 1.0 - best / radius;
                weights[i] = match falloff {
                    "linear" => t,
                    "sharp" => t * t,
                    "root" => t.sqrt(),
                    "constant" => 1.0,
                    "sphere" => (1.0 - (1.0 - t) * (1.0 - t)).max(0.0).sqrt(),
                    _ => t * t * (3.0 - 2.0 * t),
                };
            }
        }
        Ok(Some(weights))
    }

    fn edit(&mut self, args: &Value) -> Result<()> {
        let op = args.get("op").and_then(Value::as_str).context("edit needs an op")?.to_string();
        let num = |k: &str, d: f64| args.get(k).and_then(Value::as_f64).unwrap_or(d) as f32;
        let flag = |k: &str, d: bool| args.get(k).and_then(Value::as_bool).unwrap_or(d);
        let count = |k: &str, d: u64| args.get(k).and_then(Value::as_u64).unwrap_or(d) as usize;
        match op.as_str() {
            "delete" => {
                let kind: Delete = args.get("what").map(arg).transpose()?.unwrap_or(match self.sel.mode {
                    Mode::Vert => Delete::Verts,
                    Mode::Edge => Delete::Edges,
                    Mode::Face => Delete::Faces,
                });
                self.edit_mesh(|m, s| ops::delete(m, s, kind))
            }
            "extrude" => {
                let individual = flag("individual", false);
                let normal = self.edit_mesh(|m, s| ops::extrude(m, s, individual))?;
                self.notes.push(json!({"extrude_normal": normal}));
                Ok(())
            }
            "inset" => self.edit_mesh(|m, s| {
                ops::inset(m, s, num("thickness", 0.1), num("depth", 0.0), flag("individual", false))
            }),
            "bevel" => self.edit_mesh(|m, s| bevel::bevel(m, s, num("width", 0.1), count("segments", 1))),
            "loop_cut" => {
                let edge = args.get("edge").and_then(Value::as_u64).context("pick an edge")? as usize;
                self.edit_mesh(|m, s| cut::loop_cut(m, s, edge, count("cuts", 1), num("slide", 0.0)))
            }
            "subdivide" => self.edit_mesh(|m, s| cut::subdivide_edges(m, s, count("cuts", 1))),
            "merge" => {
                let how: Merge = args.get("how").map(arg).transpose()?.unwrap_or(Merge::Center);
                self.edit_mesh(|m, s| ops::merge(m, s, how))
            }
            "merge_distance" => {
                let threshold = num("threshold", 0.0001);
                ensure!(threshold.is_finite() && threshold >= 0.0, "invalid distance");
                let removed = self.edit_mesh(|m, s| {
                    let chosen = if s.verts.is_empty() { None } else { Some(s.verts.clone()) };
                    let n = ops::remove_doubles(m, chosen.as_ref(), threshold);
                    s.clear();
                    Ok(n)
                })?;
                self.message = format!("removed {removed} vertices");
                Ok(())
            }
            "dissolve" => self.edit_mesh(ops::dissolve),
            "fill" => self.edit_mesh(ops::fill),
            "bridge" => self.edit_mesh(|m, s| bridge::bridge(m, s, count("twist", 0))),
            "flip" => self.edit_mesh(|m, s| {
                ops::flip(m, s);
                Ok(())
            }),
            "shade" => {
                let smooth = flag("smooth", true);
                self.edit_mesh(|m, s| {
                    ops::shade(m, s, smooth);
                    Ok(())
                })
            }
            "duplicate" => self.edit_mesh(ops::duplicate),
            "separate" => self.separate(),
            "seam" => {
                let on = flag("on", true);
                self.edit_mesh(|m, s| ops::mark_seams(m, s, on))
            }
            "triangulate" => self.edit_mesh(|m, s| {
                ops::triangulate(m, s);
                Ok(())
            }),
            "join_tris" => {
                let angle = num("angle", 40.0);
                let joined = self.edit_mesh(|m, s| Ok(ops::join_triangles(m, s, angle)))?;
                self.message = format!("joined {joined} pairs of triangles");
                Ok(())
            }
            "recalc_normals" => {
                let inside = flag("inside", false);
                self.edit_mesh(|m, _| {
                    ops::recalc_normals(m, inside);
                    Ok(())
                })
            }
            "smooth_verts" => {
                let iterations = count("iterations", 1).min(100);
                let factor = num("factor", 0.5);
                ensure!((0.0..=1.0).contains(&factor), "the factor is between 0 and 1");
                self.edit_mesh(|m, s| {
                    smooth_vertices(m, s, iterations, factor);
                    Ok(())
                })
            }
            "poke" => self.edit_mesh(|m, s| poke(m, s, num("offset", 0.0))),
            "spin" => self.edit_mesh(|m, s| {
                spin(
                    m,
                    s,
                    count("steps", 12),
                    num("angle", 360.0),
                    vec3(args, "axis").unwrap_or([0.0, 1.0, 0.0]),
                    vec3(args, "center").unwrap_or([0.0; 3]),
                )
            }),
            "origin_to_selection" => self.origin_to_selection(),
            other => bail!("unknown edit operation {other}"),
        }
    }

    fn separate(&mut self) -> Result<()> {
        ensure!(self.editing, "enter Edit Mode first");
        let index = self.active_index()?;
        let pre = self.snapshot();
        let source = self.scene.objects[index].clone();
        let part = ops::extract(&source.mesh, &self.sel)?;
        ensure!(!part.faces.is_empty(), "select faces to separate");
        let mut mesh = source.mesh.clone();
        let mut sel = self.sel.clone();
        ops::delete(&mut mesh, &mut sel, Delete::Faces)?;
        let name = format!("{}.part", source.name);
        let (loc, rot, scl) = (source.location, source.rotation, source.scale);
        self.touch(index).mesh = mesh;
        let id = self.add_object(&name, part);
        let i = self.index(id)?;
        let o = self.touch(i);
        o.location = loc;
        o.rotation = rot;
        o.scale = scl;
        self.sel = Selection { mode: self.sel.mode, ..Default::default() };
        self.commit(pre);
        Ok(())
    }

    fn origin_to_selection(&mut self) -> Result<()> {
        let index = self.active_index()?;
        let pre = self.snapshot();
        let obj = self.scene.objects[index].clone();
        let verts: Vec<V3> = if self.editing && !self.sel.verts.is_empty() {
            self.sel.verts.iter().map(|&v| obj.mesh.verts[v as usize]).collect()
        } else {
            obj.mesh.verts.clone()
        };
        ensure!(!verts.is_empty(), "the object has no geometry");
        let c = centroid(&verts);
        let m = obj.matrix();
        let shift_world = transform_dir(&m, c);
        let o = self.touch(index);
        for p in o.mesh.verts.iter_mut() {
            *p = sub(*p, c);
        }
        o.location = add(o.location, shift_world);
        self.commit(pre);
        Ok(())
    }

    fn object(&mut self, args: &Value) -> Result<()> {
        let action = args.get("action").and_then(Value::as_str).context("object needs an action")?;
        let ids: Vec<u32> = match args.get("ids") {
            Some(v) if !v.is_null() => arg(v)?,
            _ => self.selected.iter().copied().collect(),
        };
        match action {
            // A light or a camera: an object without a mesh that carries game settings.
            "marker" => {
                ensure!(!self.editing, "leave Edit Mode first");
                let kind = args.get("kind").and_then(Value::as_str).context("a light or a camera?")?;
                ensure!(kind == "light" || kind == "camera", "there are light and camera objects");
                let location = vec3(args, "location")?;
                let rotation = if args.get("rotation").is_some() { vec3(args, "rotation")? } else { [0.0; 3] };
                let pre = self.snapshot();
                let id = self.add_object(if kind == "light" { "Light" } else { "Camera" }, Mesh::default());
                let index = self.scene.find(id).context("the object was not added")?;
                let object = self.touch(index);
                object.location = location;
                object.rotation = rotation;
                object.game = if kind == "light" { json!({"light": {"intensity": 3}}) } else { json!({"camera": {}}) };
                self.selected = BTreeSet::from([id]);
                self.active = Some(id);
                self.commit(pre);
            }
            "delete" => {
                ensure!(!ids.is_empty(), "select an object to delete");
                let pre = self.snapshot();
                self.scene.objects.retain(|o| !ids.contains(&o.id));
                self.selected.retain(|i| !ids.contains(i));
                if self.active.is_some_and(|a| ids.contains(&a)) {
                    self.active =
                        self.selected.iter().next().copied().or_else(|| self.scene.objects.last().map(|o| o.id));
                    self.editing = false;
                    self.sel.clear();
                }
                self.commit(pre);
            }
            "duplicate" => {
                ensure!(!ids.is_empty(), "select an object to duplicate");
                let pre = self.snapshot();
                let mut fresh = BTreeSet::new();
                for id in ids {
                    let src = self.scene.objects[self.index(id)?].clone();
                    let new_id = self.add_object(&src.name, src.mesh.clone());
                    let i = self.index(new_id)?;
                    let o = self.touch(i);
                    o.location = src.location;
                    o.rotation = src.rotation;
                    o.scale = src.scale;
                    o.modifiers = src.modifiers.clone();
                    fresh.insert(new_id);
                }
                self.active = fresh.iter().next().copied();
                self.selected = fresh;
                self.commit(pre);
            }
            "rename" => {
                let id = args.get("id").and_then(Value::as_u64).context("which object?")? as u32;
                let name = args.get("name").and_then(Value::as_str).context("a name is required")?;
                let name: String = name.chars().filter(|c| !c.is_control()).take(80).collect();
                ensure!(!name.trim().is_empty(), "the name cannot be empty");
                let pre = self.snapshot();
                let i = self.index(id)?;
                self.touch(i).name = name;
                self.commit(pre);
            }
            "visible" => {
                let id = args.get("id").and_then(Value::as_u64).context("which object?")? as u32;
                let visible = args.get("visible").and_then(Value::as_bool).unwrap_or(true);
                let pre = self.snapshot();
                let i = self.index(id)?;
                self.touch(i).visible = visible;
                if !visible {
                    self.selected.remove(&id);
                    if self.active == Some(id) {
                        self.active = self.selected.iter().next().copied();
                        self.editing = false;
                    }
                }
                self.commit(pre);
            }
            "set" => {
                let id = args.get("id").and_then(Value::as_u64).context("which object?")? as u32;
                let (loc, rot, scl) =
                    (opt_vec3(args, "location")?, opt_vec3(args, "rotation")?, opt_vec3(args, "scale")?);
                if let Some(s) = scl {
                    ensure!(
                        s.iter().all(|v| v.abs() >= 1e-6 && v.abs() < 1e6),
                        "scale must be between 0.000001 and 1000000"
                    );
                }
                let pre = self.snapshot();
                let i = self.index(id)?;
                let o = self.touch(i);
                if let Some(v) = loc {
                    o.location = v;
                }
                if let Some(v) = rot {
                    o.rotation = v;
                }
                if let Some(v) = scl {
                    o.scale = v;
                }
                self.commit(pre);
            }
            "apply_transform" => {
                ensure!(!ids.is_empty(), "select an object first");
                let pre = self.snapshot();
                for id in ids {
                    let i = self.index(id)?;
                    let m = self.scene.objects[i].matrix();
                    let flips = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9])
                        + m[8] * (m[1] * m[6] - m[2] * m[5])
                        < 0.0;
                    let o = self.touch(i);
                    for p in o.mesh.verts.iter_mut() {
                        *p = transform_point(&m, *p);
                    }
                    if flips {
                        for f in 0..o.mesh.faces.len() {
                            o.mesh.flip_face(f);
                        }
                    }
                    o.location = [0.0; 3];
                    o.rotation = [0.0; 3];
                    o.scale = [1.0; 3];
                }
                self.commit(pre);
            }
            "origin_to_geometry" => {
                ensure!(!self.editing, "leave Edit Mode first");
                self.origin_to_selection()?;
            }
            "union" | "difference" | "intersect" => {
                ensure!(!self.editing, "leave Edit Mode first");
                ensure!(ids.len() >= 2, "select the object to cut and at least one more");
                let operation = match action {
                    "union" => Operation::Union,
                    "difference" => Operation::Difference,
                    _ => Operation::Intersect,
                };
                let target =
                    self.active.filter(|a| ids.contains(a)).context("the active object must be among the selected")?;
                let pre = self.snapshot();
                let ti = self.index(target)?;
                let inv = invert(&self.scene.objects[ti].matrix()).context("the target has a degenerate scale")?;
                let evaluated = |o: &Object| modifiers::evaluate(&o.mesh, &o.stack());
                let mut mesh = evaluated(&self.scene.objects[ti])?;
                for id in ids.iter().copied().filter(|&i| i != target) {
                    let src = &self.scene.objects[self.index(id)?];
                    let m = mat_mul(&inv, &src.matrix());
                    let mut tool = evaluated(src)?;
                    for p in tool.verts.iter_mut() {
                        *p = transform_point(&m, *p);
                    }
                    // A mirrored tool would be inside out.
                    if src.scale[0] * src.scale[1] * src.scale[2] * self.scene.objects[ti].scale.iter().product::<f32>()
                        < 0.0
                    {
                        tool.faces.iter_mut().for_each(|f| {
                            f.v.reverse();
                            f.uv.reverse();
                        });
                    }
                    mesh = boolean::combine(&mesh, &tool, operation)?;
                }
                ensure!(mesh.valid(), "the operation produced an invalid mesh");
                let o = self.touch(ti);
                o.mesh = mesh;
                o.modifiers.clear();
                self.scene.objects.retain(|o| o.id == target || !ids.contains(&o.id));
                self.selected = BTreeSet::from([target]);
                self.sel.clear();
                self.commit(pre);
            }
            "join" => {
                ensure!(ids.len() >= 2, "select at least two objects to join");
                let target = self.active.filter(|a| ids.contains(a)).unwrap_or(ids[0]);
                let pre = self.snapshot();
                let ti = self.index(target)?;
                let inv = invert(&self.scene.objects[ti].matrix()).context("the target has a degenerate scale")?;
                for id in ids.iter().copied().filter(|&i| i != target) {
                    let src = self.scene.objects[self.index(id)?].clone();
                    let m = mat_mul(&inv, &src.matrix());
                    let mut part = src.mesh.clone();
                    for p in part.verts.iter_mut() {
                        *p = transform_point(&m, *p);
                    }
                    self.touch(ti).mesh.append(&part);
                }
                self.scene.objects.retain(|o| o.id == target || !ids.contains(&o.id));
                self.selected = BTreeSet::from([target]);
                self.active = Some(target);
                self.commit(pre);
            }
            "shade" => {
                let smooth = args.get("smooth").and_then(Value::as_bool).unwrap_or(true);
                let pre = self.snapshot();
                for id in ids {
                    let i = self.index(id)?;
                    for f in self.touch(i).mesh.faces.iter_mut() {
                        f.smooth = smooth;
                    }
                }
                self.commit(pre);
            }
            "recalc_normals" => {
                let pre = self.snapshot();
                for id in ids {
                    let i = self.index(id)?;
                    ops::recalc_normals(&mut self.touch(i).mesh, false);
                }
                self.commit(pre);
            }
            "activate" => {
                let id = args.get("id").and_then(Value::as_u64).context("which object?")? as u32;
                self.index(id)?;
                self.active = Some(id);
                self.selected.insert(id);
                if self.editing {
                    self.sel.clear();
                }
            }
            other => bail!("unknown object action {other}"),
        }
        Ok(())
    }

    /// One dab of a sculpting brush where the ray `origin`, `direction` meets the active object. `start` opens a
    /// stroke, which undoes as one step.
    fn sculpt(&mut self, args: &Value) -> Result<()> {
        ensure!(!self.editing, "leave Edit Mode first");
        let index = self.active_index()?;
        let vector = |key: &str| -> Result<V3> { arg(args.get(key).with_context(|| format!("sculpt needs {key}"))?) };
        let (origin, direction) = (vector("origin")?, vector("direction")?);
        let number = |key: &str, other: f32| args.get(key).and_then(Value::as_f64).map_or(other, |v| v as f32);
        let brush: Brush = arg(args.get("brush").context("which brush?")?)?;
        let object = &self.scene.objects[index];
        let inv = invert(&object.matrix()).context("the object has a degenerate scale")?;
        let from = transform_point(&inv, origin);
        let towards = norm(sub(transform_point(&inv, add(origin, direction)), from));
        let Some((at, normal)) = sculpt::hit(&object.mesh, from, towards) else { return Ok(()) };
        let size = object.scale.iter().map(|s| s.abs()).sum::<f32>() / 3.0;
        let (radius, strength) = (number("radius", 0.5) / size.max(1e-6), number("strength", 0.5));
        let pre = args.get("start").and_then(Value::as_bool).unwrap_or(false).then(|| self.snapshot());
        let mut mesh = object.mesh.clone();
        sculpt::dab(&mut mesh, brush, at, normal, radius, strength)?;
        // The same dab on the other side of the object's X = 0 plane.
        if args.get("mirror").and_then(Value::as_bool) == Some(true) && at[0].abs() > 1e-4 {
            let flip = |v: V3| [-v[0], v[1], v[2]];
            sculpt::dab(&mut mesh, brush, flip(at), flip(normal), radius, strength)?;
        }
        ensure!(mesh.valid(), "the brush produced an invalid mesh");
        self.touch(index).mesh = mesh;
        match pre {
            Some(pre) => self.commit(pre),
            None => self.modified = true,
        }
        Ok(())
    }

    fn modifier(&mut self, args: &Value) -> Result<()> {
        let action = args.get("action").and_then(Value::as_str).context("modifier needs an action")?;
        let index = self.active_index()?;
        let pre = self.snapshot();
        let at = args.get("index").and_then(Value::as_u64).map(|v| v as usize);
        let len = self.scene.objects[index].modifiers.len();
        match action {
            "add" => {
                ensure!(len < 32, "an object holds at most 32 modifiers");
                let modifier: Modifier = arg(args.get("modifier").context("which modifier?")?)?;
                self.serial += 1;
                let id = self.serial as u32;
                self.touch(index).modifiers.push(Slot { id, enabled: true, modifier });
            }
            "remove" => {
                let i = at.filter(|&i| i < len).context("no such modifier")?;
                self.touch(index).modifiers.remove(i);
            }
            "move" => {
                let i = at.filter(|&i| i < len).context("no such modifier")?;
                let down = args.get("down").and_then(Value::as_bool).unwrap_or(true);
                let j = if down { i + 1 } else { i.wrapping_sub(1) };
                ensure!(j < len, "it cannot move further");
                self.touch(index).modifiers.swap(i, j);
            }
            "toggle" => {
                let i = at.filter(|&i| i < len).context("no such modifier")?;
                let o = self.touch(index);
                o.modifiers[i].enabled = !o.modifiers[i].enabled;
            }
            "set" => {
                let i = at.filter(|&i| i < len).context("no such modifier")?;
                let modifier: Modifier = arg(args.get("modifier").context("which modifier?")?)?;
                self.touch(index).modifiers[i].modifier = modifier;
            }
            "apply" => {
                let i = at.filter(|&i| i < len).context("no such modifier")?;
                let slot = self.scene.objects[index].modifiers[i].clone();
                let mesh = slot.modifier.apply(&self.scene.objects[index].mesh)?;
                ensure!(mesh.valid(), "the modifier produced an invalid mesh");
                let o = self.touch(index);
                o.mesh = mesh;
                o.modifiers.remove(i);
                self.sel.clear();
            }
            other => bail!("unknown modifier action {other}"),
        }
        self.commit(pre);
        Ok(())
    }

    fn material(&mut self, args: &Value) -> Result<()> {
        let action = args.get("action").and_then(Value::as_str).context("material needs an action")?;
        let pre = self.snapshot();
        let at = args.get("index").and_then(Value::as_u64).map(|v| v as usize);
        match action {
            "add" => {
                ensure!(self.scene.materials.len() < 64, "at most 64 materials");
                let name = args.get("name").and_then(Value::as_str).unwrap_or("Material");
                let mut m = Material::new(&name.chars().filter(|c| !c.is_control()).take(60).collect::<String>());
                m.color = [0.8, 0.8, 0.8, 1.0];
                self.scene.materials.push(m);
            }
            "set" => {
                let i = at.filter(|&i| i < self.scene.materials.len()).context("no such material")?;
                let m = &mut self.scene.materials[i];
                if let Some(n) = args.get("name").and_then(Value::as_str) {
                    m.name = n.chars().filter(|c| !c.is_control()).take(60).collect();
                }
                let unit = |v: f64| -> Result<f32> {
                    ensure!(v.is_finite() && (0.0..=1.0).contains(&v), "values are between 0 and 1");
                    Ok(v as f32)
                };
                if let Some(c) = args.get("color").and_then(Value::as_array) {
                    ensure!(c.len() == 4, "color needs four numbers");
                    for (k, v) in c.iter().enumerate() {
                        m.color[k] = unit(v.as_f64().context("color needs numbers")?)?;
                    }
                }
                if let Some(v) = args.get("metallic").and_then(Value::as_f64) {
                    m.metallic = unit(v)?;
                }
                if let Some(v) = args.get("transmission").and_then(Value::as_f64) {
                    m.transmission = unit(v)?;
                }
                if let Some(v) = args.get("roughness").and_then(Value::as_f64) {
                    m.roughness = unit(v)?;
                }
                if let Some(c) = args.get("emissive").and_then(Value::as_array) {
                    ensure!(c.len() == 3, "emissive needs three numbers");
                    for (k, v) in c.iter().enumerate() {
                        m.emissive[k] = unit(v.as_f64().context("emissive needs numbers")?)?;
                    }
                }
                if args.get("clear_texture").and_then(Value::as_bool).unwrap_or(false) {
                    m.texture = None;
                    m.texture_mime.clear();
                }
            }
            "assign" => {
                let i = at.filter(|&i| i < self.scene.materials.len()).context("no such material")?;
                let index = self.active_index()?;
                let faces: Option<BTreeSet<u32>> =
                    if self.editing && !self.sel.faces.is_empty() { Some(self.sel.faces.clone()) } else { None };
                let o = self.touch(index);
                for (f, face) in o.mesh.faces.iter_mut().enumerate() {
                    if faces.as_ref().is_none_or(|s| s.contains(&(f as u32))) {
                        face.material = i as u32;
                    }
                }
            }
            "remove" => {
                let i = at.filter(|&i| i < self.scene.materials.len()).context("no such material")?;
                ensure!(self.scene.materials.len() > 1, "keep at least one material");
                self.scene.materials.remove(i);
                for k in 0..self.scene.objects.len() {
                    let o = self.touch(k);
                    for face in o.mesh.faces.iter_mut() {
                        if face.material as usize == i {
                            face.material = 0;
                        } else if face.material as usize > i {
                            face.material -= 1;
                        }
                    }
                }
            }
            other => bail!("unknown material action {other}"),
        }
        self.commit(pre);
        Ok(())
    }

    pub fn set_texture(&mut self, index: usize, bytes: Vec<u8>, mime: &str) -> Result<()> {
        ensure!(index < self.scene.materials.len(), "no such material");
        ensure!(["image/png", "image/jpeg"].contains(&mime), "only PNG and JPEG textures are supported");
        ensure!(bytes.len() <= 64 << 20, "the texture is too large");
        let pre = self.snapshot();
        self.scene.materials[index].texture = Some(Arc::new(bytes));
        self.scene.materials[index].texture_mime = mime.to_string();
        self.commit(pre);
        Ok(())
    }

    fn uv(&mut self, args: &Value) -> Result<()> {
        let action = args.get("action").and_then(Value::as_str).context("uv needs an action")?.to_string();
        let num = |k: &str, d: f64| args.get(k).and_then(Value::as_f64).unwrap_or(d) as f32;
        let sel = if self.editing { self.sel.clone() } else { Selection::default() };
        let index = self.active_index()?;
        let pre = self.snapshot();
        let mut mesh = self.scene.objects[index].mesh.clone();
        match action.as_str() {
            "reset" => uv::reset(&mut mesh, &sel),
            "box" => uv::project_box(&mut mesh, &sel, num("scale", 1.0))?,
            "view" => uv::project_view(&mut mesh, &sel, vec3(args, "right")?, vec3(args, "up")?, num("scale", 1.0))?,
            "smart" => uv::smart_project(&mut mesh, &sel, num("angle", 66.0), num("margin", 0.02))?,
            "unwrap" => uv::unwrap(&mut mesh, &sel, num("margin", 0.02))?,
            "seam_from_sharp" => {
                let topo = Topology::build(&mesh);
                let limit = num("angle", 60.0).to_radians().cos();
                for (ei, e) in topo.edges.iter().enumerate() {
                    if topo.edge_faces[ei].len() == 2
                        && dot(
                            mesh.face_normal(topo.edge_faces[ei][0] as usize),
                            mesh.face_normal(topo.edge_faces[ei][1] as usize),
                        ) < limit
                    {
                        mesh.seams.insert(*e);
                    }
                }
            }
            "clear_seams" => mesh.seams.clear(),
            other => bail!("unknown uv action {other}"),
        }
        self.touch(index).mesh = mesh;
        self.commit(pre);
        Ok(())
    }

    fn selection_meta(&self) -> Value {
        let Some(id) = self.active.filter(|_| self.editing) else { return Value::Null };
        let Some(index) = self.scene.find(id) else { return Value::Null };
        let obj = &self.scene.objects[index];
        let m = obj.matrix();
        let verts: Vec<V3> = self.sel.verts.iter().filter_map(|&v| obj.mesh.verts.get(v as usize).copied()).collect();
        let center = transform_point(&m, centroid(&verts));
        let mut normal = [0.0; 3];
        if !self.sel.faces.is_empty() {
            for &f in &self.sel.faces {
                if (f as usize) < obj.mesh.faces.len() {
                    normal = add(normal, obj.mesh.face_normal(f as usize));
                }
            }
        } else if !verts.is_empty() {
            let vn = obj.mesh.vertex_normals();
            for &v in &self.sel.verts {
                if let Some(n) = vn.get(v as usize) {
                    normal = add(normal, *n);
                }
            }
        }
        let normal = norm(transform_dir(&m, norm(normal)));
        json!({"verts": self.sel.verts.len(), "edges": self.sel.edges.len(), "faces": self.sel.faces.len(), "center": center, "normal": normal})
    }

    /// Replaces the poses on show.
    pub fn pose(&mut self, posed: BTreeMap<u32, (Mesh, Value)>) {
        for id in self.posed.keys().chain(posed.keys()) {
            self.sent.remove(id);
        }
        self.posed = posed;
    }

    pub fn reply(&mut self) -> Vec<u8> {
        let mut sections: Vec<Section> = Vec::new();
        let mut objects = Vec::new();
        let ids: BTreeSet<u32> = self.scene.objects.iter().map(|o| o.id).collect();
        self.sent.retain(|k, _| ids.contains(k));
        for o in self.scene.objects.iter() {
            let stack = o.stack();
            let mut error = Value::Null;
            let evaluated = if stack.is_empty() {
                None
            } else {
                match modifiers::evaluate(&o.mesh, &stack) {
                    Ok(m) => Some(m),
                    Err(e) => {
                        error = json!(e.to_string());
                        None
                    }
                }
            };
            let posed = self.posed.get(&o.id);
            let shown = posed.map(|p| &p.0).or(evaluated.as_ref()).unwrap_or(&o.mesh);
            if o.visible && self.sent.get(&o.id) != Some(&o.version) {
                sections.extend(frame::shade(&format!("o{}", o.id), shown, false));
                self.sent.insert(o.id, o.version);
            }
            let bounds = shown.bounds().map(|(lo, hi)| json!([lo, hi])).unwrap_or(Value::Null);
            objects.push(json!({
                "id": o.id, "name": o.name, "visible": o.visible, "version": o.version,
                "matrix": o.matrix(), "location": o.location, "rotation": o.rotation, "scale": o.scale,
                "game": o.game, "verts": o.mesh.verts.len(), "faces": o.mesh.faces.len(), "tris": shown.triangle_count(),
                "bounds": bounds, "error": error, "bones": posed.map(|p| &p.1),
                "modifiers": o.modifiers.iter().map(|s| json!({"id": s.id, "enabled": s.enabled, "name": s.modifier.name(), "params": s.modifier})).collect::<Vec<_>>(),
            }));
        }
        if self.editing
            && let Some(index) = self.active.and_then(|a| self.scene.find(a))
        {
            let mesh = &self.scene.objects[index].mesh;
            let topo = Topology::build(mesh);
            sections.extend(frame::cage(mesh, &topo, &self.sel));
            if self.uv_view {
                sections.extend(frame::uv_layout(mesh, &self.sel, self.sel.faces.is_empty()));
            }
        }
        let mut textures = Vec::new();
        for (i, m) in self.scene.materials.iter().enumerate() {
            if let Some(t) = &m.texture {
                let ptr = Arc::as_ptr(t) as usize;
                if self.sent_textures.get(&i) != Some(&ptr) {
                    sections.push(Section::bytes(&format!("tex.{i}"), t.as_ref().clone()));
                    self.sent_textures.insert(i, ptr);
                }
            } else {
                self.sent_textures.remove(&i);
            }
            textures.push(json!({"name": m.name, "color": m.color, "metallic": m.metallic, "roughness": m.roughness, "emissive": m.emissive, "transmission": m.transmission, "textured": m.texture.is_some(), "mime": m.texture_mime}));
        }
        let meta = json!({
            "editing": self.editing,
            "select_mode": match self.sel.mode { Mode::Vert => "vert", Mode::Edge => "edge", Mode::Face => "face" },
            "uv_view": self.uv_view,
            "active": self.active,
            "selected": self.selected,
            "objects": objects,
            "materials": textures,
            "selection": self.selection_meta(),
            "undo": self.undo.len(), "redo": self.redo.len(),
            "message": self.message,
            "notes": self.notes,
            "path": self.path,
            "modified": self.modified,
            "play": self.play,
        });
        frame::pack(&meta, &sections)
    }
}

impl Default for Editor {
    fn default() -> Self {
        Self::new()
    }
}

fn axis_quat(axis: V3, degrees: f32) -> [f32; 4] {
    let k = norm(axis);
    let h = degrees.to_radians() / 2.0;
    let s = h.sin();
    [k[0] * s, k[1] * s, k[2] * s, h.cos()]
}

fn smooth_vertices(mesh: &mut Mesh, sel: &Selection, iterations: usize, factor: f32) {
    let topo = Topology::build(mesh);
    let boundary: BTreeSet<u32> = topo
        .edges
        .iter()
        .enumerate()
        .filter(|(i, _)| topo.edge_faces[*i].len() < 2)
        .flat_map(|(_, e)| e.iter().copied())
        .collect();
    for _ in 0..iterations {
        let old = mesh.verts.clone();
        for v in 0..mesh.verts.len() as u32 {
            if (!sel.verts.is_empty() && !sel.verts.contains(&v))
                || boundary.contains(&v)
                || topo.vert_edges[v as usize].is_empty()
            {
                continue;
            }
            let ring: Vec<V3> = topo.vert_edges[v as usize]
                .iter()
                .map(|&e| {
                    let [a, b] = topo.edges[e as usize];
                    old[if a == v { b } else { a } as usize]
                })
                .collect();
            mesh.verts[v as usize] = lerp(old[v as usize], centroid(&ring), factor);
        }
    }
}

fn poke(mesh: &mut Mesh, sel: &mut Selection, offset: f32) -> Result<()> {
    ensure!(offset.is_finite(), "invalid offset");
    let faces: Vec<u32> =
        if sel.faces.is_empty() { (0..mesh.faces.len() as u32).collect() } else { sel.faces.iter().copied().collect() };
    ensure!(!faces.is_empty(), "there are no faces to poke");
    let mut remove = BTreeSet::new();
    let mut fresh = BTreeSet::new();
    let mut add_faces = Vec::new();
    for &f in &faces {
        let face = mesh.faces[f as usize].clone();
        let n = mesh.face_normal(f as usize);
        let c = add(mesh.face_center(f as usize), mul(n, offset));
        let apex = mesh.push_vert(c);
        let cuv = [
            face.uv.iter().map(|u| u[0]).sum::<f32>() / face.v.len() as f32,
            face.uv.iter().map(|u| u[1]).sum::<f32>() / face.v.len() as f32,
        ];
        for i in 0..face.v.len() {
            let j = (i + 1) % face.v.len();
            let mut piece = face.like(vec![face.v[i], face.v[j], apex]);
            piece.uv = vec![face.uv[i], face.uv[j], cuv];
            add_faces.push(piece);
        }
        remove.insert(f);
    }
    let old = std::mem::take(&mut mesh.faces);
    for (i, f) in old.into_iter().enumerate() {
        if !remove.contains(&(i as u32)) {
            mesh.faces.push(f);
        }
    }
    let base = mesh.faces.len();
    mesh.faces.extend(add_faces);
    fresh.extend((base..mesh.faces.len()).map(|f| f as u32));
    sel.clear();
    sel.mode = Mode::Face;
    sel.faces = fresh;
    Ok(())
}

fn spin(mesh: &mut Mesh, sel: &mut Selection, steps: usize, angle: f32, axis: V3, center: V3) -> Result<()> {
    ensure!((2..=256).contains(&steps), "steps must be between 2 and 256");
    ensure!(angle.is_finite() && angle.abs() <= 360.0 && angle.abs() > 0.0, "the angle must be between -360 and 360");
    ensure!(!sel.edges.is_empty() || !sel.verts.is_empty(), "select a profile of edges or vertices to spin");
    let full = (angle.abs() - 360.0).abs() < 1e-3;
    let edges: Vec<[u32; 2]> = if sel.edges.is_empty() { Vec::new() } else { sel.edges.iter().copied().collect() };
    let verts: Vec<u32> = sel.verts.iter().copied().collect();
    ensure!(!edges.is_empty(), "select edges to spin");
    let count = if full { steps } else { steps + 1 };
    let mut rings: Vec<BTreeMap<u32, u32>> = Vec::new();
    rings.push(verts.iter().map(|&v| (v, v)).collect());
    for s in 1..count {
        let a = angle * s as f32 / steps as f32;
        let mut map = BTreeMap::new();
        for &v in &verts {
            let p = mesh.verts[v as usize];
            map.insert(v, mesh.push_vert(add(center, rotate_axis(sub(p, center), axis, a.to_radians()))));
        }
        rings.push(map);
    }
    let mut fresh = BTreeSet::new();
    for s in 0..steps {
        let (r0, r1) = (&rings[s], &rings[(s + 1) % count]);
        if !full && s + 1 >= count {
            break;
        }
        for e in &edges {
            let (a, b) = (e[0], e[1]);
            let mut face = crate::mesh::Face::new(vec![r0[&a], r0[&b], r1[&b], r1[&a]]);
            face.uv = vec![
                [s as f32 / steps as f32, 0.0],
                [s as f32 / steps as f32, 1.0],
                [(s + 1) as f32 / steps as f32, 1.0],
                [(s + 1) as f32 / steps as f32, 0.0],
            ];
            mesh.faces.push(face);
            fresh.insert((mesh.faces.len() - 1) as u32);
        }
    }
    sel.clear();
    sel.mode = Mode::Face;
    sel.faces = fresh;
    Ok(())
}
