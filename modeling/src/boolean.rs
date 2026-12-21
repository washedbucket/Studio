//! Union, difference and intersection of closed meshes with binary space partition trees. The trees are walked with
//! explicit stacks, since a rounded mesh makes them as deep as it has faces.

use crate::math::*;
use crate::mesh::Mesh;
use anyhow::{Result, ensure};
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Operation {
    Union,
    Difference,
    Intersect,
}

const EPSILON: f32 = 1e-5;
const MAX_INPUT: usize = 6000;
const MAX_POLYGONS: usize = 200_000;

#[derive(Clone)]
struct Polygon {
    points: Vec<V3>,
    normal: V3,
    offset: f32,
    material: u32,
}

impl Polygon {
    fn flip(&mut self) {
        self.points.reverse();
        self.normal = mul(self.normal, -1.0);
        self.offset = -self.offset;
    }
}

#[derive(Default)]
struct Parts {
    coplanar_front: Vec<Polygon>,
    coplanar_back: Vec<Polygon>,
    front: Vec<Polygon>,
    back: Vec<Polygon>,
}

fn split(plane: (V3, f32), polygon: Polygon, out: &mut Parts) {
    let (normal, offset) = plane;
    let sides: Vec<f32> = polygon.points.iter().map(|&p| dot(normal, p) - offset).collect();
    let front = sides.iter().any(|&s| s > EPSILON);
    let back = sides.iter().any(|&s| s < -EPSILON);
    match (front, back) {
        (false, false) => {
            if dot(normal, polygon.normal) > 0.0 {
                out.coplanar_front.push(polygon)
            } else {
                out.coplanar_back.push(polygon)
            }
        }
        (true, false) => out.front.push(polygon),
        (false, true) => out.back.push(polygon),
        (true, true) => {
            let (mut ahead, mut behind) = (Vec::new(), Vec::new());
            let n = polygon.points.len();
            for i in 0..n {
                let j = (i + 1) % n;
                let (a, b, da, db) = (polygon.points[i], polygon.points[j], sides[i], sides[j]);
                if da >= -EPSILON {
                    ahead.push(a);
                }
                if da <= EPSILON {
                    behind.push(a);
                }
                if (da > EPSILON && db < -EPSILON) || (da < -EPSILON && db > EPSILON) {
                    let cut = add(a, mul(sub(b, a), da / (da - db)));
                    ahead.push(cut);
                    behind.push(cut);
                }
            }
            for (points, list) in [(ahead, &mut out.front), (behind, &mut out.back)] {
                if points.len() >= 3 {
                    list.push(Polygon { points, ..polygon.clone() });
                }
            }
        }
    }
}

#[derive(Default)]
struct Node {
    plane: Option<(V3, f32)>,
    front: Option<usize>,
    back: Option<usize>,
    polygons: Vec<Polygon>,
}

struct Tree {
    nodes: Vec<Node>,
    /// How many polygons splitting may still produce.
    room: usize,
}

impl Tree {
    fn new(polygons: Vec<Polygon>) -> Result<Tree> {
        let mut tree = Tree { nodes: vec![Node::default()], room: MAX_POLYGONS };
        tree.build(polygons)?;
        Ok(tree)
    }

    fn build(&mut self, polygons: Vec<Polygon>) -> Result<()> {
        let mut work = vec![(0, polygons)];
        while let Some((at, polygons)) = work.pop() {
            let Some(first) = polygons.first() else { continue };
            let plane = *self.nodes[at].plane.get_or_insert((first.normal, first.offset));
            let mut parts = Parts::default();
            for p in polygons {
                split(plane, p, &mut parts);
            }
            let kept = parts.coplanar_front.len() + parts.coplanar_back.len();
            self.room = self
                .room
                .checked_sub(kept)
                .ok_or_else(|| anyhow::anyhow!("the meshes cut each other into too many pieces"))?;
            self.nodes[at].polygons.append(&mut parts.coplanar_front);
            self.nodes[at].polygons.append(&mut parts.coplanar_back);
            for (list, ahead) in [(parts.front, true), (parts.back, false)] {
                if list.is_empty() {
                    continue;
                }
                ensure!(self.nodes.len() < MAX_POLYGONS, "the meshes cut each other into too many pieces");
                let child = match if ahead { self.nodes[at].front } else { self.nodes[at].back } {
                    Some(c) => c,
                    None => {
                        self.nodes.push(Node::default());
                        let c = self.nodes.len() - 1;
                        if ahead {
                            self.nodes[at].front = Some(c)
                        } else {
                            self.nodes[at].back = Some(c)
                        }
                        c
                    }
                };
                work.push((child, list));
            }
        }
        Ok(())
    }

    /// Turns solid into empty and back.
    fn invert(&mut self) {
        for node in &mut self.nodes {
            node.polygons.iter_mut().for_each(Polygon::flip);
            if let Some((n, w)) = node.plane {
                node.plane = Some((mul(n, -1.0), -w));
            }
            std::mem::swap(&mut node.front, &mut node.back);
        }
    }

    /// What of `polygons` lies outside this tree's solid.
    fn outside(&self, polygons: Vec<Polygon>) -> Vec<Polygon> {
        let mut out = Vec::new();
        let mut work = vec![(0, polygons)];
        while let Some((at, polygons)) = work.pop() {
            let node = &self.nodes[at];
            let Some(plane) = node.plane else {
                out.extend(polygons);
                continue;
            };
            let mut parts = Parts::default();
            for p in polygons {
                split(plane, p, &mut parts);
            }
            parts.front.append(&mut parts.coplanar_front);
            parts.back.append(&mut parts.coplanar_back);
            match node.front {
                Some(c) => work.push((c, parts.front)),
                None => out.extend(parts.front),
            }
            if let Some(c) = node.back {
                work.push((c, parts.back));
            }
        }
        out
    }

    fn clip_to(&mut self, other: &Tree) {
        for node in &mut self.nodes {
            node.polygons = other.outside(std::mem::take(&mut node.polygons));
        }
    }

    fn all(&self) -> Vec<Polygon> {
        self.nodes.iter().flat_map(|n| n.polygons.iter().cloned()).collect()
    }
}

fn polygons(mesh: &Mesh) -> Result<Vec<Polygon>> {
    let mut out = Vec::new();
    for (i, face) in mesh.faces.iter().enumerate() {
        for t in mesh.triangulate(i) {
            let points: Vec<V3> = t.iter().map(|&k| mesh.verts[face.v[k] as usize]).collect();
            let n = cross(sub(points[1], points[0]), sub(points[2], points[0]));
            if len(n) < 1e-12 {
                continue;
            }
            let normal = norm(n);
            out.push(Polygon { offset: dot(normal, points[0]), points, normal, material: face.material });
        }
    }
    ensure!(!out.is_empty(), "a mesh has no faces");
    ensure!(out.len() <= MAX_INPUT, "booleans take meshes of at most {MAX_INPUT} triangles");
    Ok(out)
}

/// Both meshes must be closed and in the same space.
pub fn combine(a: &Mesh, b: &Mesh, operation: Operation) -> Result<Mesh> {
    let mut a = Tree::new(polygons(a)?)?;
    let mut b = Tree::new(polygons(b)?)?;
    match operation {
        Operation::Union => {
            a.clip_to(&b);
            b.clip_to(&a);
            b.invert();
            b.clip_to(&a);
            b.invert();
            a.build(b.all())?;
        }
        Operation::Difference => {
            a.invert();
            a.clip_to(&b);
            b.clip_to(&a);
            b.invert();
            b.clip_to(&a);
            b.invert();
            a.build(b.all())?;
            a.invert();
        }
        Operation::Intersect => {
            a.invert();
            b.clip_to(&a);
            b.invert();
            a.clip_to(&b);
            b.clip_to(&a);
            a.build(b.all())?;
            a.invert();
        }
    }
    let mut mesh = Mesh::default();
    let mut welded: HashMap<[i64; 3], u32> = HashMap::new();
    for polygon in a.all() {
        let mut corners: Vec<u32> = polygon
            .points
            .iter()
            .map(|&p| *welded.entry(p.map(|x| (x as f64 * 1e4).round() as i64)).or_insert_with(|| mesh.push_vert(p)))
            .collect();
        corners.dedup();
        if corners.len() > 1 && corners.first() == corners.last() {
            corners.pop();
        }
        if corners.len() >= 3 {
            let at = mesh.push_face(corners);
            mesh.faces[at].material = polygon.material;
        }
    }
    ensure!(!mesh.faces.is_empty(), "nothing is left of the meshes");
    Ok(mesh)
}
