//! Still pictures of an editor scene by path tracing: a bounding-volume tree over its triangles, a sun with shadows,
//! a sky, glowing and metallic materials, PNG textures, every processor core.

use anyhow::{Context, Result, ensure};
use modeling::math::*;
use modeling::scene::Scene;
use nrl::pixmap::Pixmap;
use serde::Deserialize;
use std::sync::atomic::{AtomicU32, Ordering};

type Quat = [f32; 4];

fn rotate(q: Quat, v: V3) -> V3 {
    let u = [q[0], q[1], q[2]];
    let t = mul(cross(u, v), 2.0);
    add(add(v, mul(t, q[3])), cross(u, t))
}

fn scale3(a: V3, b: V3) -> V3 {
    [a[0] * b[0], a[1] * b[1], a[2] * b[2]]
}

/// A point light an object's game settings carry.
#[derive(Clone, Debug, Deserialize)]
#[serde(default)]
struct LightDef {
    color: [f32; 3],
    intensity: f32,
    range: f32,
}

impl Default for LightDef {
    fn default() -> Self {
        LightDef { color: [1.0; 3], intensity: 1.0, range: 10.0 }
    }
}

/// A picture as RGBA bytes, row by row from the top.
struct Texture {
    width: u32,
    height: u32,
    rgba: Vec<u8>,
}

impl Texture {
    fn from_png(bytes: &[u8]) -> Result<Texture> {
        let p = Pixmap::decode_png(bytes).context("the picture is not a readable PNG")?;
        ensure!(
            p.width > 0 && p.height > 0 && p.width <= 8192 && p.height <= 8192,
            "the picture must be 1 to 8192 pixels a side"
        );
        Ok(Texture { width: p.width, height: p.height, rgba: p.data })
    }
}

const BOUNCES: u32 = 5;

#[derive(Clone, Copy)]
pub struct Camera {
    pub eye: V3,
    pub forward: V3,
    pub right: V3,
    pub up: V3,
    /// Vertical, in degrees.
    pub fov: f32,
}

struct Surface {
    color: V3,
    glow: V3,
    metallic: f32,
    roughness: f32,
    transmission: f32,
    texture: Option<Texture>,
}

struct Triangle {
    a: V3,
    e1: V3,
    e2: V3,
    normals: [V3; 3],
    uv: [[f32; 2]; 3],
    surface: usize,
    /// Which object it belongs to.
    owner: usize,
}

struct Node {
    lo: V3,
    hi: V3,
    /// A leaf holds `count` triangles from `first`; otherwise the children are `first` and `first + 1`.
    first: usize,
    count: usize,
}

struct World {
    triangles: Vec<Triangle>,
    surfaces: Vec<Surface>,
    nodes: Vec<Node>,
    /// The point lights objects carry in their game settings, each with its owner.
    lights: Vec<(V3, LightDef, usize)>,
}

fn linear(c: [f32; 4]) -> V3 {
    [c[0], c[1], c[2]].map(|x| x.max(0.0).powf(2.2))
}

fn bounds(triangles: &[Triangle]) -> (V3, V3) {
    let (mut lo, mut hi) = ([f32::MAX; 3], [f32::MIN; 3]);
    for t in triangles {
        for p in [t.a, add(t.a, t.e1), add(t.a, t.e2)] {
            for i in 0..3 {
                lo[i] = lo[i].min(p[i]);
                hi[i] = hi[i].max(p[i]);
            }
        }
    }
    (lo, hi)
}

impl World {
    fn new(scene: &Scene) -> Result<World> {
        let mut surfaces: Vec<Surface> = scene
            .materials
            .iter()
            .map(|m| Surface {
                color: linear(m.color),
                glow: m.emissive,
                metallic: m.metallic,
                roughness: m.roughness,
                transmission: m.transmission,
                texture: m.texture.as_ref().and_then(|b| Texture::from_png(b).ok()),
            })
            .collect();
        let plain = surfaces.len();
        surfaces.push(Surface {
            color: [0.6; 3],
            glow: [0.0; 3],
            metallic: 0.0,
            roughness: 0.8,
            transmission: 0.0,
            texture: None,
        });
        let mut triangles = Vec::new();
        let mut lights = Vec::new();
        for (owner, o) in scene.objects.iter().enumerate().filter(|(_, o)| o.visible) {
            if let Some(light) = o.game.get("light") {
                lights.push((
                    o.location,
                    serde_json::from_value::<LightDef>(light.clone())
                        .with_context(|| format!("the light of {} is not valid", o.name))?,
                    owner,
                ));
            }
            let stack = o.stack();
            let evaluated = if stack.is_empty() { None } else { Some(modeling::modifiers::evaluate(&o.mesh, &stack)?) };
            let mesh = evaluated.as_ref().unwrap_or(&o.mesh);
            let turn = euler_quat(o.rotation);
            let place = |p: V3| add(o.location, rotate(turn, scale3(p, o.scale)));
            let smooth = mesh.vertex_normals();
            for (i, face) in mesh.faces.iter().enumerate() {
                for t in mesh.triangulate(i) {
                    let ids = t.map(|k| face.v[k] as usize);
                    let [a, b, c] = ids.map(|k| place(mesh.verts[k]));
                    let flat = norm(cross(sub(b, a), sub(c, a)));
                    // Normals scale by the inverse of the object's scale.
                    let normals = if face.smooth {
                        ids.map(|k| {
                            norm(rotate(
                                turn,
                                std::array::from_fn(|n| {
                                    smooth[k][n] / o.scale[n].abs().max(1e-6) * o.scale[n].signum()
                                }),
                            ))
                        })
                    } else {
                        [flat; 3]
                    };
                    triangles.push(Triangle {
                        a,
                        e1: sub(b, a),
                        e2: sub(c, a),
                        normals,
                        uv: t.map(|k| face.uv.get(k).copied().unwrap_or_default()),
                        surface: (face.material as usize).min(plain),
                        owner,
                    });
                }
            }
            ensure!(triangles.len() <= 2_000_000, "the scene has too many triangles to render");
        }
        ensure!(!triangles.is_empty(), "there is nothing to render");
        let mut nodes = vec![Node { lo: [0.0; 3], hi: [0.0; 3], first: 0, count: triangles.len() }];
        let mut work = vec![0];
        while let Some(at) = work.pop() {
            let (first, count) = (nodes[at].first, nodes[at].count);
            let slice = &mut triangles[first..first + count];
            (nodes[at].lo, nodes[at].hi) = bounds(slice);
            if count <= 4 {
                continue;
            }
            let size = sub(nodes[at].hi, nodes[at].lo);
            let axis = (0..3).max_by(|&i, &j| size[i].total_cmp(&size[j])).unwrap_or(0);
            let middle = |t: &Triangle| 3.0 * t.a[axis] + t.e1[axis] + t.e2[axis];
            slice.select_nth_unstable_by(count / 2, |x, y| middle(x).total_cmp(&middle(y)));
            let child = nodes.len();
            nodes.push(Node { lo: [0.0; 3], hi: [0.0; 3], first, count: count / 2 });
            nodes.push(Node { lo: [0.0; 3], hi: [0.0; 3], first: first + count / 2, count: count - count / 2 });
            nodes[at].first = child;
            nodes[at].count = 0;
            work.extend([child, child + 1]);
        }
        Ok(World { triangles, surfaces, nodes, lights })
    }

    /// The nearest hit as distance, triangle and barycentric weights of its second and third corners.
    fn cast(&self, from: V3, towards: V3) -> Option<(f32, &Triangle, f32, f32)> {
        let inverse = towards.map(|d| 1.0 / d);
        let mut best: Option<(f32, &Triangle, f32, f32)> = None;
        // The tree is balanced, so its depth stays well under this.
        let mut stack = [0usize; 64];
        let mut top = 1;
        while top > 0 {
            top -= 1;
            let node = &self.nodes[stack[top]];
            let (mut near, mut far) = (0.0f32, best.map_or(f32::MAX, |b| b.0));
            for i in 0..3 {
                let (a, b) = ((node.lo[i] - from[i]) * inverse[i], (node.hi[i] - from[i]) * inverse[i]);
                near = near.max(a.min(b));
                far = far.min(a.max(b));
            }
            if near > far {
                continue;
            }
            if node.count == 0 {
                stack[top] = node.first;
                stack[top + 1] = node.first + 1;
                top += 2;
                continue;
            }
            for t in &self.triangles[node.first..node.first + node.count] {
                let p = cross(towards, t.e2);
                let det = dot(t.e1, p);
                if det.abs() < 1e-12 {
                    continue;
                }
                let s = sub(from, t.a);
                let u = dot(s, p) / det;
                let q = cross(s, t.e1);
                let v = dot(towards, q) / det;
                let along = dot(t.e2, q) / det;
                if u >= 0.0 && v >= 0.0 && u + v <= 1.0 && along > 1e-4 && best.is_none_or(|b| along < b.0) {
                    best = Some((along, t, u, v));
                }
            }
        }
        best
    }

    /// Whether anything but the light's own object stands within `far`.
    fn shadowed(&self, mut from: V3, towards: V3, mut far: f32, owner: usize) -> bool {
        for _ in 0..8 {
            match self.cast(from, towards) {
                Some((along, t, ..)) if along < far => {
                    if t.owner != owner {
                        return true;
                    }
                    from = add(from, mul(towards, along + 2e-4));
                    far -= along + 2e-4;
                }
                _ => return false,
            }
        }
        true
    }

    /// The colour and facing of what a straight ray meets, which the denoiser keeps edges by; the sky has none.
    fn guide(&self, from: V3, towards: V3) -> (V3, V3) {
        match self.cast(from, towards) {
            Some((_, t, u, v)) => {
                let normal = norm(add(add(mul(t.normals[0], 1.0 - u - v), mul(t.normals[1], u)), mul(t.normals[2], v)));
                (self.surfaces[t.surface].color, normal)
            }
            None => ([1.0; 3], [0.0; 3]),
        }
    }

    fn light(&self, mut from: V3, mut towards: V3, sun: V3, random: &mut impl FnMut() -> f32) -> V3 {
        let mut gathered = [0.0f32; 3];
        let mut kept = [1.0f32; 3];
        for _ in 0..BOUNCES {
            let Some((along, t, u, v)) = self.cast(from, towards) else {
                let high = towards[1].max(0.0);
                let sky: V3 = std::array::from_fn(|i| [0.8, 0.85, 0.9][i] * (1.0 - high) + [0.25, 0.45, 0.8][i] * high);
                return add(gathered, scale3(kept, sky));
            };
            let surface = &self.surfaces[t.surface];
            let w = 1.0 - u - v;
            let mut color = surface.color;
            if let Some(image) = &surface.texture {
                let uv: [f32; 2] = std::array::from_fn(|i| w * t.uv[0][i] + u * t.uv[1][i] + v * t.uv[2][i]);
                let x = ((uv[0].rem_euclid(1.0) * image.width as f32) as usize).min(image.width as usize - 1);
                let y = (((1.0 - uv[1]).rem_euclid(1.0) * image.height as f32) as usize).min(image.height as usize - 1);
                let s = &image.rgba[(y * image.width as usize + x) * 4..][..4];
                color = linear([s[0] as f32 / 255.0, s[1] as f32 / 255.0, s[2] as f32 / 255.0, 1.0]);
            }
            gathered = add(gathered, scale3(kept, surface.glow));
            let mut flat = norm(cross(t.e1, t.e2));
            // Faces wound outwards, so meeting the back means leaving the solid.
            let entering = dot(flat, towards) < 0.0;
            let mut normal = norm(add(add(mul(t.normals[0], w), mul(t.normals[1], u)), mul(t.normals[2], v)));
            if dot(flat, towards) > 0.0 {
                flat = mul(flat, -1.0);
                normal = mul(normal, -1.0);
            }
            from = add(add(from, mul(towards, along)), mul(flat, 2e-4));
            let mut scatter = || loop {
                let p = [random() * 2.0 - 1.0, random() * 2.0 - 1.0, random() * 2.0 - 1.0];
                let l = dot(p, p);
                if l > 1e-6 && l <= 1.0 {
                    break mul(p, 1.0 / l.sqrt());
                }
            };
            let mirror = scatter();
            let rough = scatter();
            if random() < surface.transmission * (1.0 - surface.metallic) {
                let ratio: f32 = if entering { 1.0 / IOR } else { IOR };
                let facing = (-dot(towards, normal)).clamp(0.0, 1.0);
                let sine = ratio * ratio * (1.0 - facing * facing);
                // Schlick's share of light that bounces off.
                let base = ((1.0 - IOR) / (1.0 + IOR)).powi(2);
                let bounce = base + (1.0 - base) * (1.0 - facing).powi(5);
                if sine > 1.0 || random() < bounce {
                    towards = norm(add(
                        sub(towards, mul(normal, 2.0 * dot(towards, normal))),
                        mul(mirror, surface.roughness),
                    ));
                } else {
                    towards = norm(add(
                        add(mul(towards, ratio), mul(normal, ratio * facing - (1.0 - sine).sqrt())),
                        mul(mirror, surface.roughness),
                    ));
                    from = sub(from, mul(flat, 4e-4));
                    if entering {
                        kept = scale3(kept, color);
                    }
                }
            } else if random() < surface.metallic {
                let reflected = sub(towards, mul(normal, 2.0 * dot(towards, normal)));
                towards = norm(add(reflected, mul(mirror, surface.roughness)));
                if dot(towards, flat) <= 0.0 {
                    return gathered;
                }
                kept = scale3(kept, color);
            } else {
                kept = scale3(kept, color);
                let facing = dot(normal, sun);
                if facing > 0.0 && dot(flat, sun) > 0.0 && self.cast(from, sun).is_none() {
                    gathered = add(gathered, scale3(kept, mul([1.0, 0.95, 0.85], 2.5 * facing)));
                }
                for (at, def, owner) in &self.lights {
                    let to = sub(*at, from);
                    let (distance, aim) = (len(to), norm(to));
                    let fade = (1.0 - distance / def.range.max(1e-3)).max(0.0);
                    let facing = dot(normal, aim);
                    if fade > 0.0 && facing > 0.0 && dot(flat, aim) > 0.0 && !self.shadowed(from, aim, distance, *owner)
                    {
                        gathered = add(gathered, scale3(kept, mul(def.color, def.intensity * fade * fade * facing)));
                    }
                }
                // Cosine-weighted: a point on the unit sphere around the normal's tip.
                towards = norm(add(flat, mul(rough, 0.999)));
            }
        }
        gathered
    }
}

/// Index of refraction of window glass.
const IOR: f32 = 1.45;

/// Evens out noise between neighbouring pixels that face the same way and share a colour (an à-trous filter).
fn denoise(light: &mut Vec<V3>, guides: &[(V3, V3)], width: usize, height: usize) {
    for step in [1isize, 2, 4] {
        *light = (0..light.len())
            .map(|i| {
                let (x, y) = ((i % width) as isize, (i / width) as isize);
                let (color, normal) = guides[i];
                let bright = |c: V3| (c[0] + c[1] + c[2]) / 3.0;
                let (mut sum, mut total) = ([0.0f32; 3], 0.0f32);
                for dy in -1..=1isize {
                    for dx in -1..=1isize {
                        let (nx, ny) = (x + dx * step, y + dy * step);
                        if nx < 0 || ny < 0 || nx >= width as isize || ny >= height as isize {
                            continue;
                        }
                        let j = ny as usize * width + nx as usize;
                        let (other, facing) = guides[j];
                        let same = if dot(normal, normal) == 0.0 {
                            (dot(facing, facing) == 0.0) as u8 as f32
                        } else {
                            dot(normal, facing).max(0.0).powi(32)
                        };
                        let hue = (-len(sub(color, other)) * 12.0).exp();
                        // Large differences in light are likely real, such as a shadow's edge.
                        let level =
                            (-(bright(light[j]) - bright(light[i])).abs() * 2.0 / (bright(light[i]) + 0.25)).exp();
                        let weight =
                            same * hue * level * if dx == 0 { 2.0 } else { 1.0 } * if dy == 0 { 2.0 } else { 1.0 };
                        sum = add(sum, mul(light[j], weight));
                        total += weight;
                    }
                }
                if total > 0.0 { mul(sum, 1.0 / total) } else { light[i] }
            })
            .collect();
    }
}

pub fn render(scene: &Scene, camera: Camera, width: u32, height: u32, samples: u32) -> Result<Pixmap> {
    ensure!((16..=4096).contains(&width) && (16..=4096).contains(&height), "a picture is 16 to 4096 pixels a side");
    let samples = samples.clamp(1, 1024);
    ensure!(width as u64 * height as u64 * samples as u64 <= 600_000_000, "that picture needs too many samples");
    ensure!(
        [camera.eye, camera.forward, camera.right, camera.up].iter().flatten().all(|x| x.is_finite())
            && camera.fov.is_finite(),
        "the camera is not valid"
    );
    let world = World::new(scene)?;
    let sun = norm([0.4, 0.8, 0.5]);
    let half = (camera.fov.clamp(5.0, 170.0).to_radians() / 2.0).tan();
    let wide = half * width as f32 / height as f32;
    let seed = AtomicU32::new(1);
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
    let (w, h) = (width as usize, height as usize);
    let rows = h.div_ceil(cores * 4);
    // Each pixel: the light gathered, then the denoiser's guide.
    let mut gathered = vec![([0.0f32; 3], ([0.0f32; 3], [0.0f32; 3])); w * h];
    let work = std::sync::Mutex::new(gathered.chunks_mut(rows * w).enumerate());
    std::thread::scope(|scope| {
        for _ in 0..cores {
            scope.spawn(|| {
                loop {
                    let Some((band, pixels)) = work.lock().unwrap_or_else(|e| e.into_inner()).next() else { break };
                    let mut state = seed.fetch_add(1, Ordering::Relaxed).wrapping_mul(0x9e37_79b9) | 1;
                    let mut random = move || {
                        state ^= state << 13;
                        state ^= state >> 17;
                        state ^= state << 5;
                        (state >> 8) as f32 / (1u32 << 24) as f32
                    };
                    for (i, pixel) in pixels.iter_mut().enumerate() {
                        let (x, y) = ((i % w) as f32, (band * rows + i / w) as f32);
                        let aim = |x: f32, y: f32| {
                            let nx = x / width as f32 * 2.0 - 1.0;
                            let ny = 1.0 - y / height as f32 * 2.0;
                            norm(add(camera.forward, add(mul(camera.right, nx * wide), mul(camera.up, ny * half))))
                        };
                        let mut sum = [0.0f32; 3];
                        for _ in 0..samples {
                            let towards = aim(x + random(), y + random());
                            sum = add(sum, world.light(camera.eye, towards, sun, &mut random));
                        }
                        *pixel = (mul(sum, 1.0 / samples as f32), world.guide(camera.eye, aim(x + 0.5, y + 0.5)));
                    }
                }
            });
        }
    });
    let guides: Vec<(V3, V3)> = gathered.iter().map(|p| p.1).collect();
    let mut light: Vec<V3> = gathered.iter().map(|p| p.0).collect();
    denoise(&mut light, &guides, w, h);
    let mut picture = Pixmap::new(width, height);
    for (pixel, sum) in picture.data.as_chunks_mut::<4>().0.iter_mut().zip(light) {
        // Bright places roll off instead of clipping.
        let shown = sum.map(|c| ((c / (1.0 + c * 0.25)).min(1.0).powf(1.0 / 2.2) * 255.0) as u8);
        pixel.copy_from_slice(&[shown[0], shown[1], shown[2], 255]);
    }
    Ok(picture)
}
