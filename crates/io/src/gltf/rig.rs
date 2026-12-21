//! A glTF skin and the animations that move it, as the skeleton in an object's game settings (see the engine's
//! `SkeletonDef`). Bones and clips are read; the file's vertex weights are not, the engine weighs by distance.

use super::{Container, decompose, node_matrix};
use anyhow::{Context, Result, ensure};
use modeling::math::*;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

const MAX_BONES: usize = 256;
const MAX_CLIPS: usize = 16;
const MAX_TIMES: usize = 120;

struct Channel {
    node: usize,
    path: &'static str,
    times: Vec<f32>,
    values: Vec<f32>,
    cubic: bool,
    step: bool,
}

impl Channel {
    fn at(&self, time: f32) -> [f32; 4] {
        let width = if self.path == "rotation" { 4 } else { 3 };
        // A cubic sample is tangent in, value, tangent out; only the values are used.
        let (stride, offset) = if self.cubic { (width * 3, width) } else { (width, 0) };
        let value = |i: usize| -> [f32; 4] {
            std::array::from_fn(|k| {
                if k < width { self.values.get(i * stride + offset + k).copied().unwrap_or(0.0) } else { 0.0 }
            })
        };
        let next = self.times.partition_point(|&t| t <= time);
        if next == 0 || next >= self.times.len() || self.step {
            return value(next.saturating_sub(1).min(self.times.len() - 1));
        }
        let (a, b) = (value(next - 1), value(next));
        let part = (time - self.times[next - 1]) / (self.times[next] - self.times[next - 1]).max(1e-6);
        let sign = if width == 4 && (0..4).map(|k| a[k] * b[k]).sum::<f32>() < 0.0 { -1.0 } else { 1.0 };
        let mut mixed: [f32; 4] = std::array::from_fn(|k| a[k] + (b[k] * sign - a[k]) * part);
        if width == 4 {
            let long = mixed.iter().map(|x| x * x).sum::<f32>().sqrt().max(1e-6);
            mixed = mixed.map(|x| x / long);
        }
        mixed
    }
}

/// A node's own transform with the animated parts swapped in.
fn local(node: &Value, index: usize, channels: &[Channel], time: f32) -> M4 {
    let own: Vec<&Channel> = channels.iter().filter(|c| c.node == index).collect();
    if own.is_empty() {
        return node_matrix(node);
    }
    let mut moved = node.clone();
    for channel in own {
        let v = channel.at(time);
        moved[channel.path] = json!(v[..if channel.path == "rotation" { 4 } else { 3 }]);
    }
    node_matrix(&moved)
}

fn channels(c: &Container, animation: &Value) -> Result<Vec<Channel>> {
    let mut out = Vec::new();
    for channel in animation["channels"].as_array().into_iter().flatten() {
        let path = match channel["target"]["path"].as_str() {
            Some("translation") => "translation",
            Some("rotation") => "rotation",
            Some("scale") => "scale",
            _ => continue,
        };
        let Some(node) = channel["target"]["node"].as_u64() else { continue };
        let sampler = &animation["samplers"][channel["sampler"].as_u64().context("a channel has no sampler")? as usize];
        let times = c.accessor(sampler["input"].as_u64().context("a sampler has no times")? as usize)?;
        let values = c.accessor(sampler["output"].as_u64().context("a sampler has no values")? as usize)?;
        ensure!(times.iter().chain(&values).all(|x| x.is_finite()), "an animation has an invalid number");
        if !times.is_empty() {
            let kind = sampler["interpolation"].as_str().unwrap_or("LINEAR");
            out.push(Channel {
                node: node as usize,
                path,
                times,
                values,
                cubic: kind == "CUBICSPLINE",
                step: kind == "STEP",
            });
        }
    }
    Ok(out)
}

pub(super) fn skeleton(c: &Container, skin: usize) -> Result<Value> {
    let nodes = c.doc["nodes"].as_array().context("there are no nodes")?;
    let skin = c.doc["skins"].get(skin).context("a skin is missing")?;
    let joints: Vec<usize> =
        skin["joints"].as_array().into_iter().flatten().filter_map(Value::as_u64).map(|j| j as usize).collect();
    ensure!(!joints.is_empty() && joints.len() <= MAX_BONES, "a skin needs 1 to {MAX_BONES} joints");
    ensure!(joints.iter().all(|&j| j < nodes.len()), "a joint is missing");

    let mut parent = vec![None; nodes.len()];
    for (i, node) in nodes.iter().enumerate() {
        for child in node["children"].as_array().into_iter().flatten().filter_map(Value::as_u64) {
            if let Some(slot) = parent.get_mut(child as usize) {
                *slot = Some(i);
            }
        }
    }
    // The nodes from a root down to `node`.
    let line = |node: usize| -> Result<Vec<usize>> {
        let mut out = vec![node];
        while let Some(up) = parent[*out.last().unwrap_or(&node)] {
            ensure!(out.len() < 64, "the node hierarchy is too deep or loops");
            out.push(up);
        }
        out.reverse();
        Ok(out)
    };
    let world = |node: usize, channels: &[Channel], time: f32| -> Result<M4> {
        Ok(line(node)?.into_iter().fold(I4, |m, n| mat_mul(&m, &local(&nodes[n], n, channels, time))))
    };

    let inverses = match skin["inverseBindMatrices"].as_u64() {
        Some(a) => {
            let flat = c.accessor(a as usize)?;
            ensure!(
                flat.len() >= joints.len() * 16 && flat.iter().all(|x| x.is_finite()),
                "the bind matrices are malformed"
            );
            flat.as_chunks::<16>().0.iter().map(|m| std::array::from_fn(|i| m[i])).collect::<Vec<M4>>()
        }
        None => joints.iter().map(|&j| Ok(invert(&world(j, &[], 0.0)?).unwrap_or(I4))).collect::<Result<_>>()?,
    };
    let heads: Vec<V3> =
        inverses.iter().take(joints.len()).map(|m| transform_point(&invert(m).unwrap_or(I4), [0.0; 3])).collect();

    // Each joint's nearest ancestor that is a joint too, and the bones ordered parents first.
    let slot: BTreeMap<usize, usize> = joints.iter().enumerate().map(|(i, &n)| (n, i)).collect();
    let mut above = Vec::new();
    let mut depth = Vec::new();
    for &node in &joints {
        let line = line(node)?;
        above.push(line[..line.len() - 1].iter().rev().find_map(|n| slot.get(n).copied()));
        depth.push(line.len());
    }
    let mut order: Vec<usize> = (0..joints.len()).collect();
    order.sort_by_key(|&i| depth[i]);
    let mut names: Vec<String> = Vec::new();
    let mut taken = BTreeSet::new();
    for (i, &node) in joints.iter().enumerate() {
        let base: String =
            nodes[node]["name"].as_str().unwrap_or("joint").chars().filter(|c| !c.is_control()).take(60).collect();
        let mut name = base.clone();
        let mut n = i;
        while !taken.insert(name.clone()) {
            n += 1;
            name = format!("{base} {n}");
        }
        names.push(name);
    }

    let bones: Vec<Value> = order
        .iter()
        .map(|&i| {
            let head = heads[i];
            // The tail reaches the first child, or goes on a little from the parent.
            let tail = (0..joints.len()).find(|&j| above[j] == Some(i)).map(|j| heads[j]).unwrap_or_else(|| {
                let from = above[i].map_or(sub(head, [0.0, 0.2, 0.0]), |p| heads[p]);
                add(head, mul(sub(head, from), 0.5))
            });
            json!({"name": names[i], "parent": above[i].map(|p| &names[p]), "head": head, "tail": tail})
        })
        .collect();

    let mut clips = Map::new();
    let mut first = None;
    for (n, animation) in c.doc["animations"].as_array().into_iter().flatten().take(MAX_CLIPS).enumerate() {
        let channels = channels(c, animation)?;
        let mut times: Vec<f32> = channels.iter().flat_map(|c| c.times.iter().copied()).collect();
        times.sort_by(f32::total_cmp);
        times.dedup_by(|a, b| (*a - *b).abs() < 1e-4);
        if times.is_empty() {
            continue;
        }
        if times.len() > MAX_TIMES {
            times = (0..MAX_TIMES).map(|i| times[i * (times.len() - 1) / (MAX_TIMES - 1)]).collect();
        }
        let mut keys: Vec<Vec<(f32, V3, V3, V3)>> = vec![Vec::new(); joints.len()];
        for &time in &times {
            // How far each joint has carried the bind pose.
            let carried: Vec<M4> = joints
                .iter()
                .zip(&inverses)
                .map(|(&j, inverse)| Ok(mat_mul(&world(j, &channels, time)?, inverse)))
                .collect::<Result<_>>()?;
            for i in 0..joints.len() {
                let own = match above[i] {
                    Some(p) => mat_mul(&invert(&carried[p]).unwrap_or(I4), &carried[i]),
                    None => carried[i],
                };
                let (_, mut turn, size) = decompose(&own);
                let shift = sub(transform_point(&own, heads[i]), heads[i]);
                // Keep angles next to the key before, so blending takes the short way.
                if let Some(before) = keys[i].last() {
                    turn = std::array::from_fn(|k| turn[k] - ((turn[k] - before.2[k]) / 360.0).round() * 360.0);
                }
                keys[i].push((time, shift, turn, size));
            }
        }
        let still = |k: &(f32, V3, V3, V3)| len(k.1) < 1e-4 && len(k.2) < 0.01 && len(sub(k.3, [1.0; 3])) < 1e-4;
        let moved: Map<String, Value> = keys
            .iter()
            .enumerate()
            .filter(|(_, keys)| !keys.iter().all(still))
            .map(|(i, keys)| {
                (
                    names[i].clone(),
                    keys.iter().map(|k| json!({"time": k.0, "position": k.1, "rotation": k.2, "scale": k.3})).collect(),
                )
            })
            .collect();
        let mut name = animation["name"]
            .as_str()
            .map_or_else(|| format!("clip{}", n + 1), |s| s.chars().filter(|c| !c.is_control()).take(60).collect());
        while clips.contains_key(&name) {
            name.push('+');
        }
        first.get_or_insert_with(|| name.clone());
        clips.insert(name, json!({ "bones": moved }));
    }
    Ok(json!({"bones": bones, "clips": clips, "play": first}))
}
