//! Cascade Library on its own.

#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

fn main() {
    cascade_studio_app::run_app("library", "Cascade Library");
}
