//! The whiteboard app's commands; the board model, the agent outline and plans are in cascade-studio-whiteboard.

use serde_json::{Value, json};
use whiteboard::{Board, Op};

fn text(e: anyhow::Error) -> String {
    format!("{e:#}")
}

fn path_of(path: &str) -> Result<std::path::PathBuf, String> {
    files::checked(path).map_err(text)
}

/// Opens a board, or starts a new one named after the file when it does not exist yet.
pub fn board_open(path: String) -> Result<Board, String> {
    let file = path_of(&path)?;
    if file.exists() {
        Board::load(&file).map_err(text)
    } else {
        Ok(Board::new(file.file_stem().and_then(|s| s.to_str()).unwrap_or("Whiteboard")))
    }
}

pub fn board_save(path: String, board: Board) -> Result<(), String> {
    board.save(&path_of(&path)?).map_err(text)
}

/// Applies edits (plans, kanban columns and the rest) to the board the app holds and returns it with the new ids.
pub fn board_apply(mut board: Board, ops: Vec<Op>) -> Result<Value, String> {
    let created = board.apply(&ops).map_err(text)?;
    Ok(json!({ "board": board, "created": created }))
}

/// What an agent reads: the outline and the plan the arrows draw.
pub fn board_outline(board: Board) -> Value {
    json!({ "outline": board.outline(), "plan": board.plan(), "plan_text": board.plan_text() })
}

/// This module's commands, by the names the frontend calls.
pub(crate) fn lwlaf_commands(builder: lwlaf::Builder) -> lwlaf::Builder {
    use lwlaf::host;
    let builder =
        builder.command("board_open", |args, _app| host::reply(board_open(host::arg::<String>(&args, "path")?)));
    let builder = builder.command("board_save", |args, _app| {
        host::reply(board_save(host::arg::<String>(&args, "path")?, host::arg::<Board>(&args, "board")?))
    });
    let builder = builder.command("board_apply", |args, _app| {
        host::reply(board_apply(host::arg::<Board>(&args, "board")?, host::arg::<Vec<Op>>(&args, "ops")?))
    });

    builder.command("board_outline", |args, _app| host::json(board_outline(host::arg::<Board>(&args, "board")?)))
}
