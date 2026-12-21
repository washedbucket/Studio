//! The scene: objects with their mesh, transform, modifier stack and material slots.

use crate::math::*;
use crate::mesh::Mesh;
use crate::modifiers::Modifier;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Material {
    pub name: String,
    pub color: [f32; 4],
    pub metallic: f32,
    pub roughness: f32,
    pub emissive: [f32; 3],
    /// How much light passes through, as through glass; used by renders.
    #[serde(default)]
    pub transmission: f32,
    #[serde(skip)]
    pub texture: Option<Arc<Vec<u8>>>,
    #[serde(default)]
    pub texture_mime: String,
}

impl Material {
    pub fn new(name: &str) -> Self {
        Material {
            name: name.to_string(),
            color: [0.8, 0.8, 0.8, 1.0],
            metallic: 0.0,
            roughness: 0.5,
            emissive: [0.0; 3],
            transmission: 0.0,
            texture: None,
            texture_mime: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Slot {
    pub id: u32,
    pub enabled: bool,
    pub modifier: Modifier,
}

#[derive(Debug, Clone)]
pub struct Object {
    pub id: u32,
    pub name: String,
    pub mesh: Mesh,
    pub location: V3,
    pub rotation: V3,
    pub scale: V3,
    pub modifiers: Vec<Slot>,
    pub visible: bool,
    /// The game engine's settings for this object (body, collider, script, ...), `null` when there are none.
    pub game: serde_json::Value,
    pub version: u64,
}

impl Object {
    pub fn matrix(&self) -> M4 {
        trs(self.location, euler_quat(self.rotation), self.scale)
    }

    pub fn stack(&self) -> Vec<Modifier> {
        self.modifiers.iter().filter(|s| s.enabled).map(|s| s.modifier.clone()).collect()
    }
}

#[derive(Debug, Clone, Default)]
pub struct Scene {
    pub objects: Vec<Arc<Object>>,
    pub materials: Vec<Material>,
    pub next: u32,
}

impl Scene {
    pub fn find(&self, id: u32) -> Option<usize> {
        self.objects.iter().position(|o| o.id == id)
    }

    pub fn bytes(&self) -> usize {
        self.objects.iter().map(|o| o.mesh.bytes()).sum()
    }

    pub fn unique_name(&self, base: &str) -> String {
        if !self.objects.iter().any(|o| o.name == base) {
            return base.to_string();
        }
        for n in 1..10000 {
            let candidate = format!("{base}.{n:03}");
            if !self.objects.iter().any(|o| o.name == candidate) {
                return candidate;
            }
        }
        base.to_string()
    }
}
