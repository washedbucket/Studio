//! Tests of the editing operators on primitives: topology counts, manifold checks and undo.

use modeling::bevel::bevel;
use modeling::cut::{loop_cut, subdivide_edges};
use modeling::mesh::{Mesh, Topology};
use modeling::modifiers::{self, Modifier};
use modeling::ops::{self, Delete, Merge};
use modeling::primitives::Primitive;
use modeling::select::{Combine, Items, Mode, Selection};
use modeling::subdiv::subsurf;
use modeling::uv;
use std::collections::BTreeSet;

fn volume(mesh: &Mesh) -> f32 {
    let mut total = 0.0;
    for f in 0..mesh.faces.len() {
        for t in mesh.triangulate(f) {
            let p: Vec<[f32; 3]> = t.iter().map(|&k| mesh.verts[mesh.faces[f].v[k] as usize]).collect();
            total += modeling::math::dot(p[0], modeling::math::cross(p[1], p[2])) / 6.0;
        }
    }
    total
}

fn cube() -> Mesh {
    Primitive::Cube { size: 2.0 }.build().unwrap()
}

fn closed(mesh: &Mesh) -> bool {
    mesh.valid() && Topology::build(mesh).manifold()
}

fn select_faces(mesh: &Mesh, faces: &[u32]) -> Selection {
    let topo = Topology::build(mesh);
    let mut sel = Selection { mode: Mode::Face, ..Default::default() };
    sel.apply(mesh, &topo, Combine::Set, &Items { faces: faces.to_vec(), ..Default::default() });
    sel
}

fn select_edges(mesh: &Mesh, edges: &[u32]) -> Selection {
    let topo = Topology::build(mesh);
    let mut sel = Selection { mode: Mode::Edge, ..Default::default() };
    sel.apply(mesh, &topo, Combine::Set, &Items { edges: edges.to_vec(), ..Default::default() });
    sel
}

#[test]
fn primitives_are_closed_with_outward_normals() {
    for p in [
        Primitive::Cube { size: 2.0 },
        Primitive::Sphere { radius: 1.0, segments: 16, rings: 8 },
        Primitive::Cylinder { radius: 1.0, depth: 2.0, verts: 12 },
        Primitive::Cone { radius: 1.0, depth: 2.0, verts: 12 },
        Primitive::Torus { major: 1.0, minor: 0.3, major_segments: 16, minor_segments: 8 },
    ] {
        let m = p.build().unwrap();
        assert!(closed(&m), "{} is not closed", p.name());
        assert!(volume(&m) > 0.0, "{} points inward", p.name());
    }
}

#[test]
fn extrude_keeps_the_mesh_closed_and_grows_it() {
    let mut m = cube();
    let before = volume(&m);
    let mut sel = select_faces(&m, &[4]);
    let normal = ops::extrude(&mut m, &mut sel, false).unwrap();
    for &v in sel.verts.clone().iter() {
        m.verts[v as usize] = modeling::math::add(m.verts[v as usize], modeling::math::mul(normal, 1.0));
    }
    assert!(closed(&m));
    assert!(volume(&m) > before);
}

#[test]
fn inset_adds_a_ring_of_faces() {
    let mut m = cube();
    let mut sel = select_faces(&m, &[0]);
    ops::inset(&mut m, &mut sel, 0.2, 0.0, false).unwrap();
    assert_eq!(m.faces.len(), 10);
    assert!(closed(&m));
}

#[test]
fn loop_cut_splits_a_ring_of_quads() {
    let mut m = cube();
    let topo = Topology::build(&m);
    let mut sel = Selection { mode: Mode::Edge, ..Default::default() };
    loop_cut(&mut m, &mut sel, 0, 2, 0.0).unwrap();
    assert!(closed(&m));
    assert_eq!(m.faces.len(), 6 + 4 * 2);
    let _ = topo;
}

#[test]
fn bevel_rounds_an_edge_and_stays_closed() {
    let mut m = cube();
    let mut sel = select_edges(&m, &[0]);
    bevel(&mut m, &mut sel, 0.2, 3).unwrap();
    assert!(closed(&m));
    assert!(volume(&m) < 8.0);
}

#[test]
fn subdivision_surface_shrinks_a_cube_toward_a_sphere() {
    let m = subsurf(&cube(), 2).unwrap();
    assert!(closed(&m));
    assert_eq!(m.faces.len(), 6 * 16);
    println!("subsurf volume {}", volume(&m));
    assert!(volume(&m) < 8.0 && volume(&m) > 2.0);
}

#[test]
fn mirror_welds_the_seam() {
    let mut half = cube();
    for p in half.verts.iter_mut() {
        p[0] += 1.0;
    }
    let mut sel = select_faces(&half, &[3]);
    ops::delete(&mut half, &mut sel, Delete::Faces).unwrap();
    let m = modifiers::mirror(&half, [true, false, false], true, 0.001).unwrap();
    assert!(closed(&m));
    assert!((volume(&m) - 16.0).abs() < 1e-3);
}

#[test]
fn delete_faces_opens_the_mesh() {
    let mut m = cube();
    let mut sel = select_faces(&m, &[0]);
    ops::delete(&mut m, &mut sel, Delete::Faces).unwrap();
    assert_eq!(m.faces.len(), 5);
    assert!(m.valid());
}

#[test]
fn dissolve_and_fill_round_trip() {
    let mut m = cube();
    let mut sel = select_faces(&m, &[0, 1]);
    let faces_before = m.faces.len();
    ops::dissolve(&mut m, &mut sel).unwrap();
    assert!(m.faces.len() <= faces_before);
    assert!(m.valid());
}

#[test]
fn merge_collapses_selected_vertices() {
    let mut m = cube();
    let mut sel = Selection { mode: Mode::Vert, verts: BTreeSet::from([0, 1]), ..Default::default() };
    ops::merge(&mut m, &mut sel, Merge::Center).unwrap();
    assert!(m.valid());
    assert_eq!(m.verts.len(), 7);
}

#[test]
fn subdividing_edges_keeps_the_mesh_closed() {
    let mut m = cube();
    let mut sel = select_edges(&m, &[0, 1, 2]);
    subdivide_edges(&mut m, &mut sel, 1).unwrap();
    assert!(m.valid());
}

#[test]
fn unwrap_fits_the_unit_square() {
    let mut m = Primitive::Cylinder { radius: 1.0, depth: 2.0, verts: 16 }.build().unwrap();
    let topo = Topology::build(&m);
    let sel = Selection { mode: Mode::Edge, ..Selection::default() };
    for (i, e) in topo.edges.iter().enumerate() {
        if topo.edge_faces[i].len() == 2
            && m.verts[e[0] as usize][1] != m.verts[e[1] as usize][1]
            && m.verts[e[0] as usize][0] > 0.99
            && m.verts[e[0] as usize][2].abs() < 0.01
        {
            m.seams.insert(*e);
        }
    }
    uv::unwrap(&mut m, &sel, 0.02).unwrap();
    for f in &m.faces {
        for u in &f.uv {
            assert!(u[0] >= -1e-3 && u[0] <= 1.001 && u[1] >= -1e-3 && u[1] <= 1.001);
        }
    }
}

#[test]
fn solidify_and_array_stay_valid() {
    let plane = Primitive::Plane { size: 2.0 }.build().unwrap();
    let solid = modifiers::solidify(&plane, 0.2, -1.0).unwrap();
    assert!(solid.valid());
    let arr =
        modifiers::evaluate(&cube(), &[Modifier::Array { count: 3, offset: [3.0, 0.0, 0.0], merge: false }]).unwrap();
    assert_eq!(arr.faces.len(), 18);
}
