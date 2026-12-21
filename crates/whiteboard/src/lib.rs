//! Cascade Studio's whiteboard (after Freeform): an endless board with many backgrounds and tools (sticky notes,
//! text, shapes, pen strokes, pictures, frames, checklists, links and arrows between any two items), saved as one
//! JSON file (`.cboard`).
//!
//! Agents read and change boards too:
//! - `outline` describes a board as text: its frames with what lies inside each, in reading order, every arrow,
//!   checklists with what is done, and how much ink is on it.
//! - `plan` follows the arrows between items with text and returns the steps in order, so a flow drawn on the
//!   board is a plan an agent can carry out.
//! - `add_plan` and `add_kanban` lay out a plan (a row of connected notes in a frame) or a board of columns.
//! - `apply` takes a list of small edits (add, move, change text, connect, check, delete, background).

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::Path;

pub const EXTENSION: &str = "cboard";
const MAX_ITEMS: usize = 20_000;
const MAX_TEXT: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Background {
    #[default]
    Plain,
    Dots,
    Grid,
    Lines,
    Graph,
    Isometric,
    Hexagons,
    Music,
    Cornell,
    Blueprint,
    Chalkboard,
    Paper,
}

impl Background {
    pub const ALL: [Background; 12] = [
        Self::Plain,
        Self::Dots,
        Self::Grid,
        Self::Lines,
        Self::Graph,
        Self::Isometric,
        Self::Hexagons,
        Self::Music,
        Self::Cornell,
        Self::Blueprint,
        Self::Chalkboard,
        Self::Paper,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Self::Plain => "plain",
            Self::Dots => "dots",
            Self::Grid => "grid",
            Self::Lines => "ruled lines",
            Self::Graph => "graph paper",
            Self::Isometric => "isometric",
            Self::Hexagons => "hexagons",
            Self::Music => "music staves",
            Self::Cornell => "Cornell notes",
            Self::Blueprint => "blueprint",
            Self::Chalkboard => "chalkboard",
            Self::Paper => "paper",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum Shape {
    #[default]
    Rectangle,
    Rounded,
    Ellipse,
    Diamond,
    Triangle,
    Star,
    Hexagon,
    Cloud,
    Arrow,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Check {
    pub text: String,
    #[serde(default)]
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Content {
    Sticky {
        text: String,
    },
    Text {
        text: String,
        #[serde(default = "default_size")]
        size: f32,
    },
    Shape {
        shape: Shape,
        #[serde(default)]
        text: String,
    },
    /// A pen, marker or highlighter stroke, as points relative to the item's corner.
    Stroke {
        points: Vec<[f32; 2]>,
        #[serde(default = "default_width")]
        width: f32,
        #[serde(default)]
        tool: String,
    },
    Image {
        path: String,
        #[serde(default)]
        caption: String,
    },
    Frame {
        title: String,
    },
    Checklist {
        title: String,
        items: Vec<Check>,
    },
    Link {
        url: String,
        #[serde(default)]
        title: String,
    },
}

fn default_size() -> f32 {
    18.0
}
fn default_width() -> f32 {
    3.0
}

impl Content {
    /// The words an agent reads for this item.
    pub fn text(&self) -> String {
        match self {
            Content::Sticky { text } | Content::Text { text, .. } | Content::Shape { text, .. } => text.clone(),
            Content::Image { caption, path } => {
                if caption.is_empty() {
                    format!("picture {path}")
                } else {
                    caption.clone()
                }
            }
            Content::Frame { title } => title.clone(),
            Content::Checklist { title, .. } => title.clone(),
            Content::Link { url, title } => {
                if title.is_empty() {
                    url.clone()
                } else {
                    format!("{title} ({url})")
                }
            }
            Content::Stroke { .. } => String::new(),
        }
    }

    fn label(&self) -> &'static str {
        match self {
            Content::Sticky { .. } => "note",
            Content::Text { .. } => "text",
            Content::Shape { .. } => "shape",
            Content::Stroke { .. } => "stroke",
            Content::Image { .. } => "picture",
            Content::Frame { .. } => "frame",
            Content::Checklist { .. } => "checklist",
            Content::Link { .. } => "link",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub id: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    #[serde(default)]
    pub color: String,
    #[serde(default)]
    pub rotation: f32,
    #[serde(flatten)]
    pub content: Content,
}

impl Item {
    fn contains(&self, other: &Item) -> bool {
        let (cx, cy) = (other.x + other.w / 2.0, other.y + other.h / 2.0);
        cx >= self.x && cx <= self.x + self.w && cy >= self.y && cy <= self.y + self.h
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Arrow {
    pub id: String,
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub dashed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Board {
    #[serde(default = "version")]
    pub version: u32,
    pub title: String,
    #[serde(default)]
    pub background: Background,
    #[serde(default)]
    pub items: Vec<Item>,
    #[serde(default)]
    pub arrows: Vec<Arrow>,
    #[serde(default)]
    next: u64,
}

fn version() -> u32 {
    1
}

/// One edit, as agents and the app send them.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    Add {
        #[serde(flatten)]
        content: Content,
        #[serde(default)]
        x: Option<f32>,
        #[serde(default)]
        y: Option<f32>,
        #[serde(default)]
        w: Option<f32>,
        #[serde(default)]
        h: Option<f32>,
        #[serde(default)]
        color: Option<String>,
    },
    Move {
        id: String,
        x: f32,
        y: f32,
    },
    Resize {
        id: String,
        w: f32,
        h: f32,
    },
    Text {
        id: String,
        text: String,
    },
    Color {
        id: String,
        color: String,
    },
    Check {
        id: String,
        index: usize,
        done: bool,
    },
    Connect {
        from: String,
        to: String,
        #[serde(default)]
        label: String,
    },
    Delete {
        id: String,
    },
    Background {
        background: Background,
    },
    Plan {
        title: String,
        steps: Vec<String>,
    },
    Kanban {
        title: String,
        columns: Vec<String>,
    },
}

/// One step of a plan read from the board.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Step {
    pub id: String,
    pub text: String,
    /// Where the arrows into this step come from.
    pub after: Vec<String>,
    pub done: bool,
}

impl Board {
    pub fn new(title: &str) -> Self {
        Self {
            version: 1,
            title: title.into(),
            background: Background::Dots,
            items: Vec::new(),
            arrows: Vec::new(),
            next: 0,
        }
    }

    pub fn load(path: &Path) -> Result<Self> {
        let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
        let board: Board =
            serde_json::from_slice(&bytes).with_context(|| format!("{} is not a whiteboard", path.display()))?;
        board.check()?;
        Ok(board)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        self.check()?;
        let temporary = path.with_extension("cboard.part");
        std::fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(&temporary, path).with_context(|| format!("writing {}", path.display()))
    }

    fn check(&self) -> Result<()> {
        ensure!(self.items.len() <= MAX_ITEMS, "a board holds at most {MAX_ITEMS} items");
        ensure!(
            self.items.iter().all(|i| i.content.text().len() <= MAX_TEXT),
            "an item's text is longer than {MAX_TEXT} characters"
        );
        Ok(())
    }

    fn id(&mut self) -> String {
        self.next += 1;
        while self.items.iter().any(|i| i.id == format!("i{}", self.next))
            || self.arrows.iter().any(|a| a.id == format!("i{}", self.next))
        {
            self.next += 1;
        }
        format!("i{}", self.next)
    }

    pub fn item(&self, id: &str) -> Option<&Item> {
        self.items.iter().find(|i| i.id == id)
    }

    fn item_mut(&mut self, id: &str) -> Result<&mut Item> {
        self.items.iter_mut().find(|i| i.id == id).with_context(|| format!("no item {id} on the board"))
    }

    /// A free spot below everything on the board.
    fn free_spot(&self) -> (f32, f32) {
        let bottom = self.items.iter().map(|i| i.y + i.h).fold(0.0f32, f32::max);
        let left = self.items.iter().map(|i| i.x).fold(f32::INFINITY, f32::min);
        (if left.is_finite() { left } else { 0.0 }, if self.items.is_empty() { 0.0 } else { bottom + 80.0 })
    }

    pub fn add(&mut self, content: Content, x: f32, y: f32, w: f32, h: f32, color: &str) -> String {
        let id = self.id();
        self.items.push(Item { id: id.clone(), x, y, w, h, color: color.into(), rotation: 0.0, content });
        id
    }

    pub fn connect(&mut self, from: &str, to: &str, label: &str) -> Result<String> {
        ensure!(
            self.item(from).is_some() && self.item(to).is_some(),
            "both ends of an arrow must be items on the board"
        );
        ensure!(from != to, "an arrow needs two different items");
        let id = self.id();
        self.arrows.push(Arrow {
            id: id.clone(),
            from: from.into(),
            to: to.into(),
            label: label.into(),
            dashed: false,
        });
        Ok(id)
    }

    /// A frame holding a row of connected notes (wrapping every four), one per step; returns the frame's id.
    pub fn add_plan(&mut self, title: &str, steps: &[String]) -> Result<String> {
        ensure!(!steps.is_empty() && steps.len() <= 200, "a plan needs 1 to 200 steps");
        let (x0, y0) = self.free_spot();
        let (w, h, gap, per_row) = (220.0, 140.0, 60.0, 4usize);
        let rows = steps.len().div_ceil(per_row);
        let frame = self.add(
            Content::Frame { title: title.into() },
            x0,
            y0,
            per_row.min(steps.len()) as f32 * (w + gap) + gap,
            rows as f32 * (h + gap) + gap + 40.0,
            "",
        );
        let mut previous: Option<String> = None;
        for (index, step) in steps.iter().enumerate() {
            let (row, column) = (index / per_row, index % per_row);
            let note = self.add(
                Content::Sticky { text: step.trim().into() },
                x0 + gap + column as f32 * (w + gap),
                y0 + 40.0 + gap + row as f32 * (h + gap),
                w,
                h,
                "yellow",
            );
            if let Some(previous) = previous {
                self.connect(&previous, &note, "")?;
            }
            previous = Some(note);
        }
        Ok(frame)
    }

    /// Columns (frames) side by side, as a kanban board.
    pub fn add_kanban(&mut self, title: &str, columns: &[String]) -> Result<Vec<String>> {
        ensure!(!columns.is_empty() && columns.len() <= 12, "a kanban board needs 1 to 12 columns");
        let (x0, y0) = self.free_spot();
        self.add(Content::Text { text: title.into(), size: 28.0 }, x0, y0, 600.0, 40.0, "");
        Ok(columns
            .iter()
            .enumerate()
            .map(|(index, name)| {
                self.add(
                    Content::Frame { title: name.trim().into() },
                    x0 + index as f32 * 300.0,
                    y0 + 60.0,
                    280.0,
                    800.0,
                    "",
                )
            })
            .collect())
    }

    pub fn apply(&mut self, ops: &[Op]) -> Result<Vec<String>> {
        let mut created = Vec::new();
        for op in ops {
            match op {
                Op::Add { content, x, y, w, h, color } => {
                    let (fx, fy) = self.free_spot();
                    let (dw, dh) = match content {
                        Content::Sticky { .. } => (220.0, 140.0),
                        Content::Text { .. } => (320.0, 40.0),
                        Content::Frame { .. } => (900.0, 600.0),
                        Content::Checklist { items, .. } => (280.0, 60.0 + 30.0 * items.len() as f32),
                        _ => (200.0, 140.0),
                    };
                    ensure!(content.text().len() <= MAX_TEXT, "the text is longer than {MAX_TEXT} characters");
                    created.push(self.add(
                        content.clone(),
                        x.unwrap_or(fx),
                        y.unwrap_or(fy),
                        w.unwrap_or(dw),
                        h.unwrap_or(dh),
                        color.as_deref().unwrap_or(""),
                    ));
                }
                Op::Move { id, x, y } => {
                    let item = self.item_mut(id)?;
                    (item.x, item.y) = (*x, *y);
                }
                Op::Resize { id, w, h } => {
                    ensure!(*w > 0.0 && *h > 0.0, "sizes must be positive");
                    let item = self.item_mut(id)?;
                    (item.w, item.h) = (*w, *h);
                }
                Op::Text { id, text } => {
                    ensure!(text.len() <= MAX_TEXT, "the text is longer than {MAX_TEXT} characters");
                    match &mut self.item_mut(id)?.content {
                        Content::Sticky { text: t }
                        | Content::Text { text: t, .. }
                        | Content::Shape { text: t, .. } => *t = text.clone(),
                        Content::Frame { title } | Content::Checklist { title, .. } => *title = text.clone(),
                        Content::Image { caption, .. } => *caption = text.clone(),
                        Content::Link { title, .. } => *title = text.clone(),
                        Content::Stroke { .. } => bail!("strokes have no text"),
                    }
                }
                Op::Color { id, color } => self.item_mut(id)?.color = color.clone(),
                Op::Check { id, index, done } => match &mut self.item_mut(id)?.content {
                    Content::Checklist { items, .. } => {
                        items.get_mut(*index).with_context(|| format!("the checklist has no line {index}"))?.done =
                            *done
                    }
                    _ => bail!("{id} is not a checklist"),
                },
                Op::Connect { from, to, label } => created.push(self.connect(from, to, label)?),
                Op::Delete { id } => {
                    let before = self.items.len() + self.arrows.len();
                    self.items.retain(|i| i.id != *id);
                    self.arrows.retain(|a| a.id != *id && a.from != *id && a.to != *id);
                    ensure!(self.items.len() + self.arrows.len() < before, "no item or arrow {id} on the board");
                }
                Op::Background { background } => self.background = *background,
                Op::Plan { title, steps } => created.push(self.add_plan(title, steps)?),
                Op::Kanban { title, columns } => created.extend(self.add_kanban(title, columns)?),
            }
        }
        self.check()?;
        Ok(created)
    }

    /// Items in reading order: top to bottom in bands, left to right within a band.
    fn reading_order<'a>(&self, items: impl Iterator<Item = &'a Item>) -> Vec<&'a Item> {
        let mut list: Vec<&Item> = items.collect();
        list.sort_by(|a, b| {
            ((a.y / 80.0).floor(), a.x).partial_cmp(&((b.y / 80.0).floor(), b.x)).unwrap_or(std::cmp::Ordering::Equal)
        });
        list
    }

    /// The innermost frame around an item, if any.
    fn frame_of(&self, item: &Item) -> Option<&Item> {
        self.items
            .iter()
            .filter(|f| matches!(f.content, Content::Frame { .. }) && f.id != item.id && f.contains(item))
            .min_by(|a, b| (a.w * a.h).partial_cmp(&(b.w * b.h)).unwrap_or(std::cmp::Ordering::Equal))
    }

    fn describe(item: &Item) -> String {
        let text = item.content.text().replace('\n', " / ");
        let color = if item.color.is_empty() { String::new() } else { format!(", {}", item.color) };
        match &item.content {
            Content::Checklist { title, items } => {
                let lines: Vec<String> =
                    items.iter().map(|c| format!("    [{}] {}", if c.done { "x" } else { " " }, c.text)).collect();
                format!("- [{}] checklist \"{title}\"\n{}", item.id, lines.join("\n"))
            }
            Content::Shape { shape, .. } => format!("- [{}] {shape:?} shape{color}: {text}", item.id),
            _ => format!("- [{}] {}{color}: {text}", item.id, item.content.label()),
        }
    }

    /// The board as text for an agent.
    pub fn outline(&self) -> String {
        let mut out = format!(
            "# Whiteboard: {}\nBackground: {}. {} items, {} arrows.\n",
            self.title,
            self.background.name(),
            self.items.len(),
            self.arrows.len()
        );
        let strokes = self.items.iter().filter(|i| matches!(i.content, Content::Stroke { .. })).count();
        if strokes > 0 {
            out.push_str(&format!("{strokes} hand-drawn strokes (not described).\n"));
        }
        let mut groups: BTreeMap<String, Vec<&Item>> = BTreeMap::new();
        let mut loose = Vec::new();
        for item in self.items.iter().filter(|i| !matches!(i.content, Content::Stroke { .. } | Content::Frame { .. })) {
            match self.frame_of(item) {
                Some(frame) => groups.entry(frame.id.clone()).or_default().push(item),
                None => loose.push(item),
            }
        }
        for frame in self.reading_order(self.items.iter().filter(|i| matches!(i.content, Content::Frame { .. }))) {
            out.push_str(&format!("\n## Frame [{}] {}\n", frame.id, frame.content.text()));
            for item in self.reading_order(groups.get(&frame.id).into_iter().flatten().copied()) {
                out.push_str(&Self::describe(item));
                out.push('\n');
            }
        }
        if !loose.is_empty() {
            out.push_str("\n## Outside frames\n");
            for item in self.reading_order(loose.into_iter()) {
                out.push_str(&Self::describe(item));
                out.push('\n');
            }
        }
        if !self.arrows.is_empty() {
            out.push_str("\n## Arrows\n");
            for arrow in &self.arrows {
                let name = |id: &str| {
                    self.item(id)
                        .map(|i| format!("[{id}] {}", i.content.text().lines().next().unwrap_or("")))
                        .unwrap_or_else(|| id.into())
                };
                let label = if arrow.label.is_empty() { String::new() } else { format!(" ({})", arrow.label) };
                out.push_str(&format!("- {} -> {}{label}\n", name(&arrow.from), name(&arrow.to)));
            }
        }
        out
    }

    /// The steps of the flow drawn with arrows between items that have text, in order (Kahn's algorithm, ties in
    /// reading order). A step counts as done when its note is green or its checklist is all checked.
    pub fn plan(&self) -> Vec<Step> {
        let has_text = |id: &str| {
            self.item(id)
                .is_some_and(|i| !i.content.text().trim().is_empty() && !matches!(i.content, Content::Frame { .. }))
        };
        let arrows: Vec<&Arrow> = self.arrows.iter().filter(|a| has_text(&a.from) && has_text(&a.to)).collect();
        let mut nodes: Vec<&str> = Vec::new();
        for arrow in &arrows {
            for id in [arrow.from.as_str(), arrow.to.as_str()] {
                if !nodes.contains(&id) {
                    nodes.push(id);
                }
            }
        }
        let order: HashMap<&str, usize> = self
            .reading_order(nodes.iter().filter_map(|id| self.item(id)))
            .iter()
            .enumerate()
            .map(|(n, i)| (i.id.as_str(), n))
            .collect();
        let mut incoming: HashMap<&str, usize> = nodes.iter().map(|id| (*id, 0)).collect();
        for arrow in &arrows {
            *incoming.get_mut(arrow.to.as_str()).unwrap() += 1;
        }
        let mut ready: VecDeque<&str> = {
            let mut start: Vec<&str> = nodes.iter().copied().filter(|id| incoming[id] == 0).collect();
            start.sort_by_key(|id| order[id]);
            start.into()
        };
        let mut steps = Vec::new();
        let mut seen = std::collections::HashSet::new();
        while let Some(id) = ready.pop_front().or_else(|| {
            // A cycle: continue from its earliest unvisited item in reading order.
            nodes.iter().copied().filter(|id| !seen.contains(id)).min_by_key(|id| order[id])
        }) {
            if !seen.insert(id) {
                continue;
            }
            let item = self.item(id).unwrap();
            let done = match &item.content {
                Content::Checklist { items, .. } => !items.is_empty() && items.iter().all(|c| c.done),
                _ => item.color == "green",
            };
            steps.push(Step {
                id: id.into(),
                text: item.content.text(),
                after: arrows.iter().filter(|a| a.to == id).map(|a| a.from.clone()).collect(),
                done,
            });
            let mut next: Vec<&str> = arrows.iter().filter(|a| a.from == id).map(|a| a.to.as_str()).collect();
            next.sort_by_key(|id| order[id]);
            for to in next {
                let count = incoming.get_mut(to).unwrap();
                *count = count.saturating_sub(1);
                if *count == 0 && !seen.contains(to) {
                    ready.push_back(to);
                }
            }
        }
        steps
    }

    /// The plan as a numbered list, for agents.
    pub fn plan_text(&self) -> String {
        let steps = self.plan();
        if steps.is_empty() {
            return "No plan: there are no arrows between items with text.".into();
        }
        steps
            .iter()
            .enumerate()
            .map(|(n, s)| {
                format!(
                    "{}. [{}] {}{}",
                    n + 1,
                    if s.done { "x" } else { " " },
                    s.text.replace('\n', " / "),
                    format_args!(" ({})", s.id)
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_are_laid_out_and_read_back_in_order() {
        let mut board = Board::new("Launch");
        let steps: Vec<String> =
            ["Write the spec", "Build it", "Test it", "Ship it", "Tell people"].map(String::from).to_vec();
        board.add_plan("Release", &steps).unwrap();
        let plan = board.plan();
        assert_eq!(
            plan.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(),
            ["Write the spec", "Build it", "Test it", "Ship it", "Tell people"]
        );
        // The fifth note wraps to a second row and still follows the fourth.
        assert_eq!(plan[4].after, vec![plan[3].id.clone()]);
        let outline = board.outline();
        assert!(
            outline.contains("## Frame")
                && outline.contains("Release")
                && outline.contains("Write the spec")
                && outline.contains("->")
        );
    }

    #[test]
    fn branches_join_and_done_steps_are_marked() {
        let mut board = Board::new("b");
        let ops: Vec<Op> = serde_json::from_str(
            r#"[{"op":"add","kind":"sticky","text":"Start","x":0,"y":0},
                {"op":"add","kind":"sticky","text":"Left","x":0,"y":200,"color":"green"},
                {"op":"add","kind":"sticky","text":"Right","x":300,"y":200},
                {"op":"add","kind":"checklist","title":"Finish","items":[{"text":"a","done":true}],"x":0,"y":400}]"#,
        )
        .unwrap();
        let ids = board.apply(&ops).unwrap();
        let connect: Vec<Op> = vec![
            Op::Connect { from: ids[0].clone(), to: ids[1].clone(), label: String::new() },
            Op::Connect { from: ids[0].clone(), to: ids[2].clone(), label: "maybe".into() },
            Op::Connect { from: ids[1].clone(), to: ids[3].clone(), label: String::new() },
            Op::Connect { from: ids[2].clone(), to: ids[3].clone(), label: String::new() },
        ];
        board.apply(&connect).unwrap();
        let plan = board.plan();
        assert_eq!(plan.iter().map(|s| s.text.as_str()).collect::<Vec<_>>(), ["Start", "Left", "Right", "Finish"]);
        assert_eq!(plan.iter().map(|s| s.done).collect::<Vec<_>>(), [false, true, false, true]);
        assert!(board.plan_text().starts_with("1. [ ] Start"));
        board.apply(&[Op::Delete { id: ids[2].clone() }]).unwrap();
        assert_eq!(board.arrows.len(), 2);
        assert!(board.apply(&[Op::Text { id: "nope".into(), text: "x".into() }]).is_err());
    }

    #[test]
    fn boards_round_trip_through_their_file() {
        let dir = extras::tmp::tempdir().unwrap();
        let path = dir.path().join("b.cboard");
        let mut board = Board::new("Ideas");
        board
            .apply(&[
                Op::Background { background: Background::Blueprint },
                Op::Kanban { title: "Work".into(), columns: vec!["To do".into(), "Doing".into(), "Done".into()] },
            ])
            .unwrap();
        board.add(
            Content::Stroke { points: vec![[0.0, 0.0], [10.0, 5.0]], width: 2.0, tool: "pen".into() },
            5.0,
            5.0,
            10.0,
            5.0,
            "red",
        );
        board.save(&path).unwrap();
        let loaded = Board::load(&path).unwrap();
        assert_eq!(loaded, board);
        assert!(loaded.outline().contains("blueprint") && loaded.outline().contains("1 hand-drawn strokes"));
    }
}
