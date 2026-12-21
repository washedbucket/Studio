//! Cascade Studio's own 3D project files (.sedit): the whole scene with objects, modifiers, materials and embedded
//! textures.

use anyhow::{Context, Result, ensure};
use extras::flate::Compression;
use extras::flate::read::ZlibDecoder;
use extras::flate::write::ZlibEncoder;
use modeling::math::V3;
use modeling::mesh::Mesh;
use modeling::modifiers::Modifier;
use modeling::scene::{Material, Object, Scene, Slot};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::sync::Arc;

const MAGIC: &[u8; 8] = b"SNEDIT01";
const MAX_BYTES: u64 = 1 << 30;

#[derive(Serialize, Deserialize)]
struct StoredObject {
    id: u32,
    name: String,
    mesh: Mesh,
    location: V3,
    rotation: V3,
    scale: V3,
    modifiers: Vec<Slot>,
    visible: bool,
    #[serde(default)]
    game: serde_json::Value,
}

#[derive(Serialize, Deserialize)]
struct Stored {
    objects: Vec<StoredObject>,
    materials: Vec<Material>,
    textures: Vec<Option<usize>>,
}

pub fn save(scene: &Scene) -> Result<Vec<u8>> {
    let mut blobs: Vec<&[u8]> = Vec::new();
    let mut textures = Vec::new();
    for m in &scene.materials {
        match &m.texture {
            Some(t) => {
                textures.push(Some(blobs.len()));
                blobs.push(t.as_slice());
            }
            None => textures.push(None),
        }
    }
    let stored = Stored {
        objects: scene
            .objects
            .iter()
            .map(|o| StoredObject {
                id: o.id,
                name: o.name.clone(),
                mesh: o.mesh.clone(),
                location: o.location,
                rotation: o.rotation,
                scale: o.scale,
                modifiers: o.modifiers.clone(),
                visible: o.visible,
                game: o.game.clone(),
            })
            .collect(),
        materials: scene.materials.clone(),
        textures,
    };
    let json = serde_json::to_vec(&stored)?;
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
    encoder.write_all(&(json.len() as u64).to_le_bytes())?;
    encoder.write_all(&json)?;
    encoder.write_all(&(blobs.len() as u32).to_le_bytes())?;
    for b in &blobs {
        encoder.write_all(&(b.len() as u64).to_le_bytes())?;
        encoder.write_all(b)?;
    }
    let body = encoder.finish()?;
    let mut out = MAGIC.to_vec();
    out.extend_from_slice(&body);
    Ok(out)
}

pub fn open(bytes: &[u8]) -> Result<Scene> {
    ensure!(bytes.len() > 8 && &bytes[..8] == MAGIC, "this is not a Cascade Studio project");
    let mut raw = Vec::new();
    ZlibDecoder::new(&bytes[8..]).take(MAX_BYTES).read_to_end(&mut raw).context("the project file is damaged")?;
    ensure!((raw.len() as u64) < MAX_BYTES, "the project file is too large");
    let mut at = 0usize;
    let mut take = |n: usize| -> Result<&[u8]> {
        let slice = raw.get(at..at.checked_add(n).context("bad length")?).context("the project file is truncated")?;
        at += n;
        Ok(slice)
    };
    let json_len = u64::from_le_bytes(take(8)?.try_into()?) as usize;
    let json = take(json_len)?.to_vec();
    let stored: Stored = serde_json::from_slice(&json).context("the project description is damaged")?;
    let count = u32::from_le_bytes(take(4)?.try_into()?) as usize;
    let mut blobs = Vec::new();
    for _ in 0..count {
        let n = u64::from_le_bytes(take(8)?.try_into()?) as usize;
        blobs.push(Arc::new(take(n)?.to_vec()));
    }
    let mut scene = Scene { materials: stored.materials, ..Scene::default() };
    for (m, t) in scene.materials.iter_mut().zip(stored.textures) {
        m.texture = t.and_then(|i| blobs.get(i).cloned());
    }
    for o in stored.objects {
        ensure!(o.mesh.valid(), "an object in the project is damaged");
        ensure!(
            o.scale.iter().all(|s| s.is_finite())
                && o.location.iter().all(|s| s.is_finite())
                && o.rotation.iter().all(|s| s.is_finite()),
            "an object transform is damaged"
        );
        scene.next = scene.next.max(o.id);
        scene.objects.push(Arc::new(Object {
            id: o.id,
            name: o.name,
            mesh: o.mesh,
            location: o.location,
            rotation: o.rotation,
            scale: o.scale,
            modifiers: o.modifiers,
            visible: o.visible,
            game: o.game,
            version: 0,
        }));
    }
    let _ = Modifier::name;
    ensure!(!scene.objects.is_empty(), "the project has no objects");
    Ok(scene)
}
